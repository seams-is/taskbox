#!/usr/bin/env bun
// The release signer, for the maintainer only: bun signer/release.ts VERSION first shows what the release
// holds (the commit, the PRs since the previous release, and the files that decide how taskbox is built, signed
// or trusted) and asks you to type the version. Only then does it tag main's merge commit, wait for the release run, checks the draft against GitHub, builds the release here (release/build.sh)
// and checks its engine is byte for byte the release run's, signs the app and the pkg with the keychain's
// Developer ID identities and notarizes the pkg (keychain profile taskbox-notary), adds the pkg to the
// statement, signs statement.json with the Secure Enclave key and publishes. Each step looks at GitHub
// first, so running it again picks up where it stopped. It reuses the code boxes verify with
// (src/release.ts), so what it signs is what they accept.
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readTar } from "../src/release/unpack.ts";
import { gitTreeSha } from "../src/release/tree.ts";
import { compareVersions, describeStatement, parseVersion, NAMESPACE, parseStatement, pkgName, SIGNATURE, signerPrints, STATEMENT, statementText, tagOf, VERSION, type VerifyDeps, verifySigned } from "../src/release.ts";
import { listOf, REVOKES } from "../src/release/revokes.ts";
import { parseSshsig } from "../src/shell/sshsig.ts";
import { TEAM } from "../src/shell/update/app.ts";

export const KEY = join(homedir(), ".ssh/taskbox-release/id_ecdsa_sk_rk_taskbox-release");
const KEYGEN = "/usr/bin/ssh-keygen";
const SK_PROVIDER = "/usr/lib/ssh-keychain.dylib";
const GH = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
const MAIN = "main";
const WORKFLOW = ".github/workflows/release.yml";
const SIGNERS = "signers/allowed_signers";
// The release run's artifact and release/build.sh's file: the engine, compiled and unsigned.
const ENGINE = "engine";
// What the release is built from: a change in any of these isn't the code being released.
const BUILT_FROM = ["signer", "src", "app", "release", "versions.json", "package.json", "bun.lock"];

export type Run = { code: number; stdout: string; stderr: string };
export interface Deps {
  repo: string;
  key: string;
  work: string;
  gh(args: string[]): Promise<Run>;
  keygen(args: string[]): Promise<Run>; // /usr/bin/ssh-keygen with the Secure Enclave provider
  git(args: string[]): Promise<Run>; // /usr/bin/git in the clone the signer runs from
  // release/build.sh OUT --notarize in that clone, signed with the keychain's Developer ID identities; its
  // output goes to the terminal. 0 when OUT holds the engine and the notarized, stapled pkg.
  build(out: string): Promise<number>;
  verify: VerifyDeps;
  out(line: string): void;
  // A line typed in the terminal, or undefined when there is no terminal to ask in.
  ask(question: string): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
}

class Stop extends Error {
  constructor(message: string, readonly word = "failed") {
    super(message);
  }
}
const clean = (t: unknown) => String(t ?? "").replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 200);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const done = (d: Deps, what: string) => d.out(`done     ${what}`);
const waiting = (what: string) => `waiting  ${what}`;
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

async function gh(d: Deps, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`GitHub didn't ${what}: ${clean(r.stderr) || `gh exit ${r.code}`}. Check your connection and gh's sign-in (gh auth status), then run this again.`);
  return r.stdout;
}
const api = async (d: Deps, path: string, what: string) => JSON.parse(await gh(d, ["api", path], what)) as Record<string, any>;

// undefined when the tag isn't there yet.
async function tagCommit(d: Deps, tag: string): Promise<string | undefined> {
  const r = await d.gh(["api", `repos/${d.repo}/git/ref/tags/${tag}`]);
  if (r.code !== 0 && /HTTP 404/.test(r.stderr)) return undefined;
  if (r.code !== 0) throw new Stop(`GitHub didn't say where ${tag} points: ${clean(r.stderr)}. Run this again.`);
  let o = JSON.parse(r.stdout).object as { type: string; sha: string };
  for (let i = 0; o.type === "tag" && i < 3; i++) o = (await api(d, `repos/${d.repo}/git/tags/${o.sha}`, "read the tag")).object;
  if (o.type !== "commit") throw new Stop(`${tag} doesn't point at a commit. Delete the tag in GitHub, then run this again.`);
  return o.sha;
}

// The highest published release below this version, pre-releases too (GitHub's releases/latest skips them), or
// undefined when there is none. Ordered by version, not by date. A listing that fails stops the release: the
// revoke check must not be skipped for want of an answer.
async function previousRelease(d: Deps, version: string): Promise<{ tag_name: string; assets: { name: string }[] } | undefined> {
  const pages = JSON.parse(await gh(d, ["api", `repos/${d.repo}/releases?per_page=100`, "--paginate", "--slurp"], "list the releases")) as unknown;
  if (!Array.isArray(pages)) throw new Stop("GitHub's list of releases isn't one this signer reads. Run this again, or report this as a bug.");
  let best: { tag_name: string; assets: { name: string }[] } | undefined;
  for (const r of pages.flat() as { tag_name?: string; draft?: boolean; assets?: { name: string }[] }[]) {
    if (r.draft || !r.tag_name || !parseVersion(r.tag_name) || compareVersions(r.tag_name, version) >= 0) continue;
    if (!best || compareVersions(r.tag_name, best.tag_name) > 0) best = { tag_name: r.tag_name, assets: r.assets ?? [] };
  }
  return best;
}

async function draftOf(d: Deps, tag: string): Promise<{ isDraft: boolean; url: string; assets: { name: string }[] } | undefined> {
  const r = await d.gh(["release", "view", tag, "--repo", d.repo, "--json", "isDraft,url,assets"]);
  if (r.code !== 0 && /release not found/i.test(r.stderr)) return undefined;
  if (r.code !== 0) throw new Stop(`GitHub didn't show the ${tag} release: ${clean(r.stderr)}. Run this again.`);
  return JSON.parse(r.stdout);
}

// No root-owned copy guards the signer, so it runs only as the commit it releases: this clone's HEAD is
// that commit, and nothing the release is built from differs from it. It never moves the clone itself: new code
// runs only after you have seen what it holds.
async function cloneMatches(d: Deps, commit: string): Promise<void> {
  const head = (await d.git(["rev-parse", "HEAD"])).stdout.trim();
  const at = clean(head).slice(0, 7) || "no commit";
  if (head !== commit) throw new Stop(`this clone is at ${at}, and the release is ${commit.slice(0, 7)}. The signer runs only from the commit it releases, so nothing was tagged, built or signed. If the release above is what you want, bring this clone to exactly that commit (git fetch origin, then git merge --ff-only ${commit.slice(0, 7)}), then run this again.`);
  const st = await d.git(["status", "--porcelain", "--untracked-files=all", "--", ...BUILT_FROM]);
  if (st.code !== 0 || st.stdout.trim()) throw new Stop(`this clone has changes in what the release is built from (${BUILT_FROM.join(", ")}; git status shows them), so it isn't the code being released. Commit or remove them, then run this again.`);
}

const prOf = async (d: Deps, commit: string) =>
  (JSON.parse(await gh(d, ["api", `repos/${d.repo}/commits/${commit}/pulls`], "list a commit's PRs")) as Record<string, any>[]).find((p) => p.merged_at && p.base?.ref === MAIN && p.merge_commit_sha === commit);

// Step 1: the commit to release. The tag's when it's there; otherwise main's latest commit, when that is a PR's
// merge, which is all the release run takes.
async function releaseCommit(d: Deps, tag: string, hasDraft: boolean): Promise<{ commit: string; tagged: boolean }> {
  const had = await tagCommit(d, tag);
  if (had) return { commit: had, tagged: true };
  if (hasDraft) throw new Stop(`GitHub has a ${tag} draft but no ${tag} tag. Delete the draft in GitHub, then run this again.`);
  const head = (await api(d, `repos/${d.repo}/commits/${MAIN}`, `read ${MAIN}`)).sha as string;
  if (!(await prOf(d, head))) throw new Stop(`${MAIN}'s latest commit ${clean(head).slice(0, 7)} isn't a PR's merge, and the release run takes only that. Merge the release PR, then run this again.`);
  return { commit: head, tagged: false };
}

async function makeTag(d: Deps, tag: string, commit: string): Promise<void> {
  await gh(d, ["api", `repos/${d.repo}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${commit}`], `make the tag ${tag}`);
  done(d, `tagged ${tag} at ${commit.slice(0, 7)}`);
}

// What a release can change that decides how taskbox is built, signed or trusted: shown first, to read closely.
const CLOSER: [RegExp, string][] = [
  [/^signers\//, "the release keys every Mac trusts"],
  [/^signer\//, "this signer, the code that is running now"],
  [/^release\//, "the build, which runs with your Developer ID"],
  [/^\.github\//, "GitHub workflows, which make the release"],
  [/(^|\/)(pre|post)install$/, "runs as root when taskbox installs"],
  [/^src\/release(\.ts$|\/)|^src\/shell\/update\//, "how Macs check and take updates"],
  [/^versions\.json$/, "the pinned tools and their hashes"],
  [/^(package\.json|bun\.lock)$/, "the build's dependencies"],
];
export const readCloser = (file: string) => CLOSER.find(([re]) => re.test(file))?.[1];

type Commit = { sha: string; parents?: { sha: string }[]; commit?: { message?: string; author?: { name?: string } }; author?: { login?: string } | null };

// Step 1, shown: the release's commit, the PRs merged since the previous release, and what to read closely. It
// reads only GitHub; nothing is tagged, built or signed yet.
async function review(d: Deps, v: string, tag: string, commit: string, tagged: boolean): Promise<void> {
  const prev = await previousRelease(d, v);
  const closer: string[] = [];
  d.out("");
  d.out(`         ${tag} of ${d.repo}${tagged ? "" : ", not tagged yet"}`);
  d.out(`         Commit   ${clean(commit)}`);
  if (!prev) {
    d.out(`         Since    no earlier release`);
    closer.push(`GitHub shows no earlier release, so there is nothing to compare with. Read the commit in GitHub.`);
  } else {
    const pages = JSON.parse(await gh(d, ["api", `repos/${d.repo}/compare/${prev.tag_name}...${commit}?per_page=100`, "--paginate", "--slurp"], `compare ${tag} with ${prev.tag_name}`)) as unknown;
    if (!Array.isArray(pages) || !pages.length) throw new Stop("GitHub's comparison isn't one this signer reads. Run this again, or report this as a bug.");
    const all = new Map<string, Commit>();
    for (const p of pages) for (const c of (p?.commits ?? []) as Commit[]) all.set(c.sha, c);
    // main's own history: each step a PR's merge, or a commit pushed straight to main.
    const line: Commit[] = [];
    for (let at = all.get(commit); at && line.length < all.size; at = all.get(at.parents?.[0]?.sha ?? "")) line.push(at);
    const prs: (Record<string, any> | undefined)[] = [];
    for (let i = 0; i < line.length; i += 8) prs.push(...(await Promise.all(line.slice(i, i + 8).map((c) => prOf(d, c.sha)))));
    const changed = (pages[0]?.files ?? []) as { filename: string; previous_filename?: string }[];
    const files = changed.flatMap((f) => [f.filename, f.previous_filename ?? ""]).filter(Boolean);
    const total = Number(pages[0]?.total_commits ?? all.size);
    d.out(`         Since    ${prev.tag_name}: ${count(prs.filter(Boolean).length, "PR")}, ${count(total, "commit")}, ${count(changed.length, "file")}`);
    line.forEach((c, i) => {
      const pr = prs[i];
      if (pr) return d.out(`           #${pr.number}  ${clean(pr.title)}, by ${clean(pr.user?.login) || "unknown"}`);
      const who = clean(c.author?.login) || clean(c.commit?.author?.name) || "unknown";
      d.out(`           ${c.sha.slice(0, 7)}  ${clean(c.commit?.message?.split("\n")[0])}, by ${who}, not from a PR`);
      closer.push(`${c.sha.slice(0, 7)} was pushed straight to ${MAIN}, not merged from a PR`);
    });
    if (total === 0) closer.push(`${clean(commit).slice(0, 7)} holds nothing new since ${prev.tag_name}`);
    if (all.size < total) closer.push(`GitHub listed ${all.size} of ${total} commits; see the rest in GitHub`);
    if (changed.length >= 300) closer.push(`GitHub lists at most 300 changed files; see the rest in GitHub`);
    const width = Math.min(40, Math.max(0, ...files.map((f) => f.length)));
    for (const f of new Set(files)) {
      const why = readCloser(f);
      if (why) closer.push(`${clean(f).padEnd(width)}  ${why}`);
    }
    d.out(`         All changes: https://github.com/${d.repo}/compare/${prev.tag_name}...${clean(commit).slice(0, 7)}`);
  }
  if (closer.length) {
    d.out(`         Read these closely:`);
    for (const l of closer) d.out(`           ${l}`);
  } else d.out(`         Nothing changes the signer, the build, the release keys, the workflows, install scripts, the updater or pinned tools.`);
  d.out("");
}

// Step 1, asked: you type the version, or nothing is tagged, built or signed.
async function confirm(d: Deps, v: string, tag: string, tagged: boolean): Promise<void> {
  const said = await d.ask(`Type ${v} and press Return to ${tagged ? "" : "tag, "}build, sign and publish it. Anything else stops: `);
  if (said === undefined) throw new Stop(`the signer asks you to type the version before it builds or signs, and there's no terminal here to ask in. Nothing was tagged, built or signed. Run it in the Terminal app: bun signer/release.ts ${v}`);
  if (said.trim().replace(/^v/, "") !== v) throw new Stop(`nothing was tagged, built or signed${said.trim() ? `: you typed "${clean(said)}", not ${v}` : ""}. Run this again when you want to release ${tag}.`, "stopped");
}

const runsOf = async (d: Deps, tag: string, commit: string) =>
  ((await api(d, `repos/${d.repo}/actions/workflows/release.yml/runs?head_sha=${commit}&event=push&per_page=20`, "list the release runs")).workflow_runs as Record<string, any>[]).filter((r) => r.head_branch === tag && r.path === WORKFLOW);

// Step 2: the release run; its approval stays a click in GitHub.
async function waitRun(d: Deps, tag: string, commit: string): Promise<void> {
  let said = "";
  for (;;) {
    const r = (await runsOf(d, tag, commit))[0];
    if (r?.status === "completed") {
      if (r.conclusion === "success") return done(d, `the release run made the draft: ${clean(r.html_url)}`);
      throw new Stop(`the release run ended "${clean(r.conclusion)}": ${clean(r.html_url)}. Its log says why. Re-run it from that page, then run this again.`);
    }
    const line = !r
      ? waiting(`for GitHub to start the release run for ${tag}: https://github.com/${d.repo}/actions/workflows/release.yml`)
      : r.status === "waiting"
        ? waiting(`for your approval of the release run. Open ${clean(r.html_url)} and approve "release".`)
        : waiting(`for the release run to build (${clean(r.status)}): ${clean(r.html_url)}`);
    if (line !== said) d.out((said = line));
    await d.sleep(10_000);
  }
}

// Steps 3 and 4: every file of the draft against its statement, and the statement against GitHub. The pkg
// is the signer's own (step 5), so a pkg already on the draft is only kept if its signed statement verifies.
async function check(d: Deps, tag: string, dir: string, names: string[]) {
  await gh(d, ["release", "download", tag, "--repo", d.repo, "--dir", dir, "--clobber"], "download the draft");
  const file = (n: string) => new Uint8Array(readFileSync(join(dir, n)));
  const text = new TextDecoder().decode(file(STATEMENT));
  const s = parseStatement(text);
  if (!s || s.tag !== tag) throw new Stop(`the draft's statement.json isn't a ${tag} statement boxes read. Delete the draft and re-run the release run.`);
  const pkg = pkgName(s.version);
  const extra = names.filter((n) => n !== STATEMENT && n !== SIGNATURE && n !== pkg && n !== s.tarball && s.assets[n] === undefined);
  if (extra.length) throw new Stop(`the draft holds ${clean(extra.join(", "))}, which the statement doesn't name, and boxes refuse that. Delete it from the draft, then run this again.`);
  // The revoke list among them: the updater takes no release without it.
  const missing = Object.keys(s.assets).filter((n) => n !== pkg && !names.includes(n));
  if (missing.length) throw new Stop(`the draft has no ${clean(missing.join(", "))}, which its statement names, and the updater refuses a release without it. Delete the draft and re-run the release run.`);
  const tgz = file(s.tarball);
  if (sha(tgz) !== s.sha256) throw new Stop(`the draft's tarball isn't the one its statement names. Delete the draft and re-run the release run.`);
  for (const [n, h] of Object.entries(s.assets)) if (n !== pkg && sha(file(n)) !== h) throw new Stop(`the draft's ${clean(n)} isn't the one its statement names. Delete the draft and re-run the release run.`);
  const list = listOf(s, s.assets[REVOKES] === undefined ? undefined : file(REVOKES));
  if (typeof list === "string") throw new Stop(`the draft's revoke list: ${list}`);
  const prev = await previousRelease(d, s.version);
  if (prev?.assets.some((a) => a.name === REVOKES)) {
    const at = join(dir, "latest");
    mkdirSync(at);
    await gh(d, ["release", "download", prev.tag_name, "--repo", d.repo, "--dir", at, "--pattern", STATEMENT, "--pattern", REVOKES], "download the previous release's revoke list");
    const ps = parseStatement(readFileSync(join(at, STATEMENT), "utf8"));
    const had = ps ? listOf(ps, new Uint8Array(readFileSync(join(at, REVOKES)))) : "its statement doesn't read";
    if (typeof had === "string") throw new Stop(`the previous release ${clean(prev.tag_name)}'s revoke list: ${had}`);
    if (had.transitions.some((t) => !list.transitions.includes(t))) throw new Stop(`the draft's revoke list drops a revoke ${clean(prev.tag_name)} holds. Delete the draft and re-run the release run.`);
  }
  if ((await tagCommit(d, tag)) !== s.commit) throw new Stop(`${tag} doesn't point at the statement's commit ${s.commit.slice(0, 7)}. Delete the draft and the tag, then run this again.`);
  if ((await api(d, `repos/${d.repo}/git/commits/${s.commit}`, "read the commit")).tree?.sha !== s.tree) throw new Stop(`the statement's tree isn't its commit's. Delete the draft and re-run the release run.`);
  const unpacked = join(dir, "tree");
  for (const e of readTar(tgz)) {
    mkdirSync(join(unpacked, e.path, e.dir ? "" : ".."), { recursive: true });
    if (!e.dir) writeFileSync(join(unpacked, e.path), e.data, { mode: e.mode & 0o111 ? 0o755 : 0o644 });
  }
  if (gitTreeSha(unpacked) !== s.tree) throw new Stop(`the draft's tarball isn't the commit's files. Delete the draft and re-run the release run.`);
  const pr = await api(d, `repos/${d.repo}/pulls/${s.pr}`, `read PR #${s.pr}`);
  if (pr.merged !== true || pr.base?.ref !== MAIN || pr.merge_commit_sha !== s.commit) throw new Stop(`${s.commit.slice(0, 7)} isn't PR #${s.pr}'s merge into ${MAIN}. Delete the draft and the tag.`);
  const cmp = await api(d, `repos/${d.repo}/compare/${MAIN}...${s.commit}`, `compare with ${MAIN}`);
  if (cmp.status !== "identical" && cmp.status !== "behind") throw new Stop(`${s.commit.slice(0, 7)} isn't on ${MAIN}. Delete the draft and the tag.`);
  const run = (await runsOf(d, tag, s.commit)).find((r) => r.conclusion === "success");
  if (!run) throw new Stop(`no finished release run made this draft from ${tag}. Delete the draft and the tag, then run this again.`);
  await cloneMatches(d, s.commit);
  d.out(`         ${tag} on ${d.repo}, checked against GitHub:`);
  for (const l of describeStatement(s)) d.out(`       ${l}`);
  d.out(`         PR title: "${clean(pr.title)}" by ${clean(pr.user?.login)}`);
  d.out(`         Tree:    ${s.tree}, the tarball's files`);
  d.out(`         Revokes: ${list.transitions.length}, none dropped`);
  done(d, `the draft's files are the commit's and its statement's`);
  const signedPkg = names.includes(pkg) && s.assets[pkg] !== undefined && sha(file(pkg)) === s.assets[pkg];
  return { s, text, pkg, signedPkg, runId: String(run.id), pinned: readFileSync(join(unpacked, SIGNERS), "utf8") };
}

export async function fingerprint(d: Pick<Deps, "keygen" | "key">): Promise<string> {
  const r = await d.keygen(["-l", "-f", d.key]);
  const fp = /SHA256:[A-Za-z0-9+/]{43}/.exec(r.stdout)?.[0];
  if (r.code !== 0 || !fp) throw new Stop(`there's no release key at ${d.key}: ${clean(r.stderr)}. Sign on the Mac that holds it.`);
  // A key file with a passphrase would have ssh-keygen ask for it in the terminal.
  let cipher = "";
  try {
    const body = Buffer.from(readFileSync(d.key, "utf8").replace(/-----[^-]+-----|\s/g, ""), "base64");
    cipher = body.subarray(19, 19 + body.readUInt32BE(15)).toString();
  } catch {}
  if (cipher !== "none") throw new Stop(`the key at ${d.key} has a passphrase, and this signer reads no passwords. Sign with the Secure Enclave key, which has none.`);
  return fp;
}

// Step 5: the release built here, its engine byte for byte the release run's, the app and the pkg signed with
// Developer ID and the pkg notarized and stapled. Returns the statement with the pkg added.
async function buildPkg(d: Deps, c: Awaited<ReturnType<typeof check>>): Promise<{ text: string; pkg: string }> {
  const out = mkdtempSync(join(d.work, "build-"));
  d.out(waiting(`for the build: Taskbox.app and ${c.pkg}, signed with Developer ID and notarized by Apple. This takes some minutes.`));
  if ((await d.build(out)) !== 0) throw new Stop(`the build stopped (its output is above). Nothing was uploaded. Fix what it says, then run this again.`);
  const theirs = join(out, "release-run");
  await gh(d, ["run", "download", c.runId, "--repo", d.repo, "--name", ENGINE, "--dir", theirs], "give the release run's engine");
  const mine = sha(new Uint8Array(readFileSync(join(out, ENGINE))));
  if (mine !== sha(new Uint8Array(readFileSync(join(theirs, ENGINE))))) throw new Stop(`the engine built here isn't byte for byte the one the release run built from ${c.s.tag}, so this Mac's build differs (bun, or files outside git). Nothing was uploaded. Report this as a bug.`);
  done(d, `the engine built here is byte for byte the release run's (${mine})`);
  const pkg = join(out, c.pkg);
  const assets = Object.fromEntries(Object.entries(c.s.assets).filter(([n]) => n !== c.pkg));
  const text = statementText({ ...c.s, assets: { ...assets, [c.pkg]: sha(new Uint8Array(readFileSync(pkg))) } });
  if (!parseStatement(text)) throw new Stop(`the statement with ${c.pkg} added doesn't read as boxes read it. Nothing was uploaded. Report this as a bug.`);
  d.out(`         The statement to sign:`);
  for (const l of describeStatement(parseStatement(text)!)) d.out(`       ${l}`);
  done(d, `built, signed and notarized ${c.pkg}`);
  return { text, pkg };
}

// Steps 6 and 7. A signed statement already on the draft that names the pkg there and verifies is kept, so a
// run again needs no second build or touch.
async function signAndPublish(d: Deps, tag: string, dir: string, c: Awaited<ReturnType<typeof check>>, hadSig: boolean): Promise<void> {
  const fp = await fingerprint(d);
  const pins = signerPrints(c.pinned);
  if (!pins.includes(fp)) throw new Stop(`the key at ${d.key} is ${fp}, and ${tag} pins ${pins.join(", ") || "none"}. Sign on the Mac whose key the release pins.`);
  const had = hadSig && c.signedPkg ? new Uint8Array(readFileSync(join(dir, SIGNATURE))) : undefined;
  if (had && (await verifySigned(d.verify, { message: new TextEncoder().encode(c.text), signature: had, pinned: c.pinned, workRoot: d.work })).ok) done(d, `${c.pkg} and the signed statement are already on the draft`);
  else {
    const b = await buildPkg(d, c);
    const message = new TextEncoder().encode(b.text);
    const at = mkdtempSync(join(d.work, "sign-"));
    const file = join(at, STATEMENT);
    writeFileSync(file, b.text);
    d.out(waiting(`for Touch ID to sign the statement above with ${fp}. Cancel it to stop.`));
    const r = await d.keygen(["-Y", "sign", "-n", NAMESPACE, "-f", d.key, file]);
    if (r.code !== 0) throw new Stop(`ssh-keygen didn't sign: ${clean(r.stderr) || `exit ${r.code}`}. If you cancelled Touch ID, run this again when ready.`);
    const signature = existsSync(`${file}.sig`) ? new Uint8Array(readFileSync(`${file}.sig`)) : new Uint8Array();
    const v = await verifySigned(d.verify, { message, signature, pinned: c.pinned, workRoot: d.work });
    if (!v.ok) {
      // Kept outside the work folder, which goes when the signer stops, so the next one can be looked at.
      const kept = mkdtempSync(join(tmpdir(), "taskbox-signature-"));
      writeFileSync(join(kept, STATEMENT), b.text);
      writeFileSync(join(kept, SIGNATURE), signature);
      const said = clean(`${v.detail ?? ""} ${r.stderr}`);
      throw new Stop(`${notSigned(signature, c.pinned, v)} Nothing was uploaded. The statement and the signature are kept in ${kept}${said ? `; ssh-keygen said: ${said}` : ""}.`);
    }
    if ((await tagCommit(d, tag)) !== c.s.commit) throw new Stop(`${tag} moved while you read. Nothing was uploaded. Run this again to read it afresh.`);
    await gh(d, ["release", "upload", tag, "--repo", d.repo, b.pkg, file, `${file}.sig`, "--clobber"], `take ${c.pkg} and the signed statement`);
    done(d, `signed statement.json with ${fp}, and put it on the draft with ${c.pkg}`);
  }
  if ((await tagCommit(d, tag)) !== c.s.commit) throw new Stop(`${tag} moved. Nothing was published. Delete the draft and the tag, then run this again.`);
  await gh(d, ["release", "edit", tag, "--repo", d.repo, "--draft=false", `--prerelease=${c.s.channel === "beta"}`, `--latest=${c.s.channel === "stable"}`], "publish the release");
  done(d, `published ${tag}${c.s.channel === "beta" ? " as a pre-release" : ""}: https://github.com/${d.repo}/releases/tag/${tag}`);
}

// What a signature ssh-keygen -Y sign just wrote says about why it doesn't verify. ssh-keygen signs with
// whatever the Secure Enclave gives it, and a Touch ID prompt dismissed or timed out can still leave a file.
export function notSigned(signature: Uint8Array, pinned: string, v: { why: string; detail?: string }): string {
  const again = "Run this again and confirm Touch ID when it asks.";
  const sig = parseSshsig(signature);
  if (!sig) return `Touch ID wasn't confirmed: ssh-keygen wrote no signature taskbox reads. ${again}`;
  const fp = `SHA256:${createHash("sha256").update(sig.blob).digest("base64").replace(/=+$/, "")}`;
  const flags = `flags 0x${sig.flags.toString(16).padStart(2, "0")}`;
  const pins = signerPrints(pinned);
  if (!pins.includes(fp)) return `the new signature is by ${fp}, and the release pins ${pins.join(", ") || "none"}, so the Secure Enclave answered with another key. Check the key at ${KEY} is the pinned one (bun signer/release.ts fingerprint), then run this again.`;
  if ((sig.flags & 0x01) === 0) return `Touch ID wasn't confirmed: the new signature by ${fp} doesn't show you were present (${flags}). ${again}`;
  if (v.detail !== undefined) return `Touch ID most likely wasn't confirmed: the new signature names the pinned key ${fp} (${flags}) but doesn't verify over the statement, as when the prompt is dismissed or times out. ${again} If it fails the same way with Touch ID confirmed, report it as a bug with the files below.`;
  return `the new signature by ${fp} (${flags}) doesn't pass as boxes check it: ${v.why}. ${again}`;
}

export async function release(d: Deps, version: string): Promise<number> {
  const dir = mkdtempSync(join(d.work, "release-"));
  try {
    const v = version.replace(/^v/, "");
    if (!VERSION.test(v)) throw new Stop(`${clean(version)} isn't a release version, such as 3.0.0 or 3.0.0-rc.11.`);
    const tag = tagOf(v);
    await fingerprint(d);
    let rel = await draftOf(d, tag);
    if (rel && !rel.isDraft) return done(d, `${tag} is already published: ${clean(rel.url)}`), 0;
    const { commit, tagged } = await releaseCommit(d, tag, !!rel);
    await review(d, v, tag, commit, tagged);
    await cloneMatches(d, commit);
    await confirm(d, v, tag, tagged);
    if (!tagged) await makeTag(d, tag, commit);
    if (!rel) {
      await waitRun(d, tag, commit);
      rel = await draftOf(d, tag);
      if (!rel) throw new Stop(`the release run finished but GitHub shows no ${tag} draft. Re-run the release run, then run this again.`);
    } else done(d, `${tag}'s draft is there`);
    const names = rel.assets.map((a) => a.name);
    const c = await check(d, tag, dir, names);
    if (c.s.commit !== commit) throw new Stop(`the draft is for ${c.s.commit.slice(0, 7)}, and you said yes to ${commit.slice(0, 7)}. Nothing was built or signed. Delete the draft and the tag, then run this again.`);
    await signAndPublish(d, tag, dir, c, names.includes(SIGNATURE));
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`${e.word.padEnd(9)}${e.message}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The keychain's Developer ID identities to sign with: of the team the app pins (TEAM), the one that expires last
// of each kind. found: security find-identity -v's lines; certs: security find-certificate -a -Z -p's output.
export function pickIdentities(found: string, certs: string, team: string): { app: string; installer: string } | string {
  if (!team) return `taskbox pins no Developer ID team, so its app would take updates signed ad hoc. Set TEAM in src/shell/update/app.ts to your team's ID in a PR, merge it, then release that.`;
  const expires = new Map<string, number>();
  for (const m of certs.matchAll(/SHA-1 hash: ([0-9A-F]{40})\s+(-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----)/g)) {
    try {
      expires.set(m[1]!, Date.parse(new X509Certificate(m[2]!).validTo));
    } catch {}
  }
  const ids = [...found.matchAll(/^\s*\d+\) ([0-9A-F]{40}) "Developer ID (Application|Installer): [^"]*\(([A-Z0-9]{10})\)"$/gm)].map((m) => ({ sha1: m[1]!, kind: m[2]!, team: m[3]!, until: expires.get(m[1]!) ?? 0 }));
  const teams = [...new Set(ids.map((i) => i.team))];
  if (teams.length > 1) return `the keychain holds Developer ID identities of more than one team (${teams.join(", ")}), and a release is signed by one. Remove the others from this Mac's keychain.`;
  if (teams.length && teams[0] !== team) return `the keychain's Developer ID identities are team ${teams[0]}, and taskbox pins team ${team} (TEAM in src/shell/update/app.ts), so the updater would refuse the release. Sign on the Mac with team ${team}'s identities.`;
  const last = (kind: string) => ids.filter((i) => i.kind === kind).sort((a, b) => b.until - a.until)[0]?.sha1;
  const app = last("Application");
  const installer = last("Installer");
  if (!app || !installer) return `the keychain has no "Developer ID ${app ? "Installer" : "Application"}" identity. Sign on the Mac that holds the Developer ID certificates.`;
  return { app, installer };
}

async function spawn(argv: string[], env: Record<string, string | undefined>, stdin?: string | Uint8Array): Promise<Run> {
  const p = Bun.spawn(argv, { env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
}

if (import.meta.main) {
  const say = (l: string) => console.log(l);
  const arg = process.argv[2] ?? "";
  // Apple's tools get an empty environment, as on a box; gh gets the user's, for its sign-in.
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb" };
  const keygen = (args: string[]) => spawn([KEYGEN, ...args], { ...env, SSH_SK_PROVIDER: SK_PROVIDER });
  if (arg === "fingerprint") {
    try {
      say(`Release key ${await fingerprint({ keygen, key: KEY })} at ${KEY}`);
    } catch (e) {
      say(`failed   ${(e as Error).message}`);
    }
    for (const p of signerPrints(readFileSync(join(import.meta.dir, "..", SIGNERS), "utf8"))) say(`Pinned   ${p} in ${SIGNERS}`);
    process.exit(0);
  }
  if (!arg || arg.startsWith("-")) {
    say("Usage: bun signer/release.ts VERSION     show what VERSION holds; once you type it, tag, wait, check, build, sign, notarize and publish it");
    say("       bun signer/release.ts fingerprint the release key's fingerprint, and the pinned ones");
    process.exit(2);
  }
  const ghPath = [...GH, Bun.which("gh")].find((p): p is string => !!p && existsSync(p));
  if (!ghPath) {
    say("failed   gh, GitHub's command line tool, isn't on this Mac, and the signer talks to GitHub through it.");
    process.exit(1);
  }
  const origin = (await spawn(["/usr/bin/git", "-C", import.meta.dir, "remote", "get-url", "origin"], env)).stdout.trim();
  const repo = /github\.com[:/]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(\.git)?$/.exec(origin)?.[1];
  if (!repo) {
    say(`failed   this checkout's origin (${clean(origin)}) isn't a GitHub repo. Run the signer from a clone of taskbox.`);
    process.exit(1);
  }
  const work = mkdtempSync(join(tmpdir(), "taskbox-signer-"));
  const verify: VerifyDeps = { run: (c, a, o) => spawn([c, ...a], env, o?.stdin) };
  // The build runs Apple's tools with the user's home, for the keychain, the notary profile and the build cache.
  const build = async (out: string) => {
    const security = (a: string[]) => spawn(["/usr/bin/security", ...a], { ...env, HOME: homedir() });
    const ids = pickIdentities((await security(["find-identity", "-v"])).stdout, (await security(["find-certificate", "-a", "-Z", "-p", "-c", "Developer ID"])).stdout, TEAM);
    if (typeof ids === "string") return say(`failed   ${ids}`), 1;
    const p = Bun.spawn(["/bin/sh", join(import.meta.dir, "..", "release", "build.sh"), out, "--notarize"], { env: { ...env, HOME: homedir(), IDENTITY: ids.app, INSTALLER: ids.installer }, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    return await p.exited;
  };
  const code = await release({ repo, key: KEY, work, gh: (a) => spawn([ghPath, ...a], process.env), keygen, git: (a) => spawn(["/usr/bin/git", "-C", import.meta.dir, ...a], env), build, verify, out: say, ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined), sleep: (ms) => Bun.sleep(ms) }, arg);
  rmSync(work, { recursive: true, force: true });
  process.exit(code);
}
