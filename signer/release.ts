#!/usr/bin/env bun
// The release signer, for the maintainer only: bun signer/release.ts VERSION tags main's merge commit,
// waits for the release run, checks the draft against GitHub, signs statement.json with the Secure
// Enclave key and publishes. Each step looks at GitHub first, so running it again picks up where it
// stopped. It reuses the code boxes verify with (src/release.ts), so what it signs is what they accept.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readTar } from "../src/release/unpack.ts";
import { gitTreeSha } from "../src/release/tree.ts";
import { describeStatement, NAMESPACE, parseStatement, SIGNATURE, signerPrints, STATEMENT, tagOf, VERSION, type VerifyDeps, verifySigned } from "../src/release.ts";
import { listOf, REVOKES } from "../src/release/revokes.ts";

export const KEY = join(homedir(), ".ssh/taskbox-release/id_ecdsa_sk_rk_taskbox-release");
const KEYGEN = "/usr/bin/ssh-keygen";
const SK_PROVIDER = "/usr/lib/ssh-keychain.dylib";
const GH = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
const MAIN = "main";
const WORKFLOW = ".github/workflows/release.yml";
const SIGNERS = "signers/allowed_signers";

export type Run = { code: number; stdout: string; stderr: string };
export interface Deps {
  repo: string;
  key: string;
  work: string;
  gh(args: string[]): Promise<Run>;
  keygen(args: string[]): Promise<Run>; // /usr/bin/ssh-keygen with the Secure Enclave provider
  git(args: string[]): Promise<Run>; // /usr/bin/git in the clone the signer runs from
  verify: VerifyDeps;
  out(line: string): void;
  sleep(ms: number): Promise<void>;
}

class Stop extends Error {}
const clean = (t: unknown) => String(t ?? "").replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 200);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const done = (d: Deps, what: string) => d.out(`done     ${what}`);
const waiting = (what: string) => `waiting  ${what}`;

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

async function draftOf(d: Deps, tag: string): Promise<{ isDraft: boolean; url: string; assets: { name: string }[] } | undefined> {
  const r = await d.gh(["release", "view", tag, "--repo", d.repo, "--json", "isDraft,url,assets"]);
  if (r.code !== 0 && /release not found/i.test(r.stderr)) return undefined;
  if (r.code !== 0) throw new Stop(`GitHub didn't show the ${tag} release: ${clean(r.stderr)}. Run this again.`);
  return JSON.parse(r.stdout);
}

// Step 1: the tag, on main's latest commit when that is a PR's merge, which is all the release run takes.
// No root-owned copy guards the signer, so it runs only as the commit it releases: this clone's HEAD is
// that commit, which GitHub shows is on main, and nothing under signer/ or src/ differs from it.
async function cloneMatches(d: Deps, commit: string): Promise<void> {
  const head = (await d.git(["rev-parse", "HEAD"])).stdout.trim();
  if (head !== commit) throw new Stop(`this clone is at ${clean(head).slice(0, 7) || "no commit"}, and the release is ${commit.slice(0, 7)}. Run git switch main && git pull, then run this again.`);
  const st = await d.git(["status", "--porcelain", "--untracked-files=all", "--", "signer", "src"]);
  if (st.code !== 0 || st.stdout.trim()) throw new Stop(`this clone has changes under signer/ or src/ (git status shows them), so it isn't the code being released. Commit or remove them, then run this again.`);
}

async function tagMain(d: Deps, tag: string): Promise<string> {
  const had = await tagCommit(d, tag);
  if (had) return done(d, `${tag} is tagged at ${had.slice(0, 7)}`), had;
  const head = (await api(d, `repos/${d.repo}/commits/${MAIN}`, `read ${MAIN}`)).sha as string;
  await cloneMatches(d, head);
  const pulls = JSON.parse(await gh(d, ["api", `repos/${d.repo}/commits/${head}/pulls`], "list the commit's PRs")) as Record<string, any>[];
  const pr = pulls.find((p) => p.merged_at && p.base?.ref === MAIN && p.merge_commit_sha === head);
  if (!pr) throw new Stop(`${MAIN}'s latest commit ${head.slice(0, 7)} isn't a PR's merge, and the release run takes only that. Merge the release PR, then run this again.`);
  await gh(d, ["api", `repos/${d.repo}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${head}`], `make the tag ${tag}`);
  done(d, `tagged ${tag} at ${head.slice(0, 7)}, the merge of #${pr.number} "${clean(pr.title)}"`);
  return head;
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

// Steps 3 and 4: every file of the draft against its statement, and the statement against GitHub.
async function check(d: Deps, tag: string, dir: string, names: string[]) {
  await gh(d, ["release", "download", tag, "--repo", d.repo, "--dir", dir, "--clobber"], "download the draft");
  const file = (n: string) => new Uint8Array(readFileSync(join(dir, n)));
  const text = new TextDecoder().decode(file(STATEMENT));
  const s = parseStatement(text);
  if (!s || s.tag !== tag) throw new Stop(`the draft's statement.json isn't a ${tag} statement boxes read. Delete the draft and re-run the release run.`);
  const extra = names.filter((n) => n !== STATEMENT && n !== SIGNATURE && n !== s.tarball && s.assets[n] === undefined);
  if (extra.length) throw new Stop(`the draft holds ${clean(extra.join(", "))}, which the statement doesn't name, and boxes refuse that. Delete it from the draft, then run this again.`);
  const tgz = file(s.tarball);
  if (sha(tgz) !== s.sha256) throw new Stop(`the draft's tarball isn't the one its statement names. Delete the draft and re-run the release run.`);
  for (const [n, h] of Object.entries(s.assets)) if (sha(file(n)) !== h) throw new Stop(`the draft's ${clean(n)} isn't the one its statement names. Delete the draft and re-run the release run.`);
  const list = listOf(s, s.assets[REVOKES] === undefined ? undefined : file(REVOKES));
  if (typeof list === "string") throw new Stop(`the draft's revoke list: ${list}`);
  const latest = await d.gh(["api", `repos/${d.repo}/releases/latest`]);
  if (latest.code !== 0 && !/HTTP 404/.test(latest.stderr)) throw new Stop(`GitHub didn't show the latest release: ${clean(latest.stderr)}. Run this again.`);
  const prev = latest.code === 0 ? (JSON.parse(latest.stdout) as { tag_name: string; assets: { name: string }[] }) : undefined;
  if (prev?.assets.some((a) => a.name === REVOKES)) {
    const at = join(dir, "latest");
    mkdirSync(at);
    await gh(d, ["release", "download", prev.tag_name, "--repo", d.repo, "--dir", at, "--pattern", STATEMENT, "--pattern", REVOKES], "download the latest release's revoke list");
    const ps = parseStatement(readFileSync(join(at, STATEMENT), "utf8"));
    const had = ps ? listOf(ps, new Uint8Array(readFileSync(join(at, REVOKES)))) : "its statement doesn't read";
    if (typeof had === "string") throw new Stop(`the latest release ${clean(prev.tag_name)}'s revoke list: ${had}`);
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
  if (!(await runsOf(d, tag, s.commit)).some((r) => r.conclusion === "success")) throw new Stop(`no finished release run made this draft from ${tag}. Delete the draft and the tag, then run this again.`);
  await cloneMatches(d, s.commit);
  d.out(`         ${tag} on ${d.repo}, checked against GitHub:`);
  for (const l of describeStatement(s)) d.out(`       ${l}`);
  d.out(`         PR title: "${clean(pr.title)}" by ${clean(pr.user?.login)}`);
  d.out(`         Tree:    ${s.tree}, the tarball's files`);
  d.out(`         Revokes: ${list.transitions.length}, none dropped`);
  done(d, `the draft's files are the commit's and its statement's`);
  return { s, text, pinned: readFileSync(join(unpacked, SIGNERS), "utf8") };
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

// Steps 5 and 6. A signature already on the draft that verifies is kept, so a run again needs no second touch.
async function signAndPublish(d: Deps, tag: string, dir: string, c: Awaited<ReturnType<typeof check>>, hadSig: boolean): Promise<void> {
  const fp = await fingerprint(d);
  const pins = signerPrints(c.pinned);
  if (!pins.includes(fp)) throw new Stop(`the key at ${d.key} is ${fp}, and ${tag} pins ${pins.join(", ") || "none"}. Sign on the Mac whose key the release pins.`);
  const message = new TextEncoder().encode(c.text);
  let sig = hadSig ? new Uint8Array(readFileSync(join(dir, SIGNATURE))) : undefined;
  if (sig && (await verifySigned(d.verify, { message, signature: sig, pinned: c.pinned, workRoot: d.work })).ok) done(d, `statement.json is already signed on the draft`);
  else {
    const at = mkdtempSync(join(d.work, "sign-"));
    const file = join(at, STATEMENT);
    writeFileSync(file, c.text);
    d.out(waiting(`for Touch ID to sign the statement above with ${fp}. Cancel it to stop.`));
    const r = await d.keygen(["-Y", "sign", "-n", NAMESPACE, "-f", d.key, file]);
    if (r.code !== 0) throw new Stop(`ssh-keygen didn't sign: ${clean(r.stderr) || `exit ${r.code}`}. If you cancelled Touch ID, run this again when ready.`);
    sig = new Uint8Array(readFileSync(`${file}.sig`));
    const v = await verifySigned(d.verify, { message, signature: sig, pinned: c.pinned, workRoot: d.work });
    if (!v.ok) throw new Stop(`the new signature doesn't verify as boxes check it: ${v.why}. Nothing was uploaded. Report this as a bug.`);
    if ((await tagCommit(d, tag)) !== c.s.commit) throw new Stop(`${tag} moved while you read. Nothing was uploaded. Run this again to read it afresh.`);
    await gh(d, ["release", "upload", tag, "--repo", d.repo, file, `${file}.sig`, "--clobber"], "take the signature");
    done(d, `signed statement.json with ${fp}`);
  }
  if ((await tagCommit(d, tag)) !== c.s.commit) throw new Stop(`${tag} moved. Nothing was published. Delete the draft and the tag, then run this again.`);
  await gh(d, ["release", "edit", tag, "--repo", d.repo, "--draft=false", `--prerelease=${c.s.channel === "beta"}`, `--latest=${c.s.channel === "stable"}`], "publish the release");
  done(d, `published ${tag}${c.s.channel === "beta" ? " as a pre-release" : ""}: https://github.com/${d.repo}/releases/tag/${tag}`);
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
    if (!rel) {
      await waitRun(d, tag, await tagMain(d, tag));
      rel = await draftOf(d, tag);
      if (!rel) throw new Stop(`the release run finished but GitHub shows no ${tag} draft. Re-run the release run, then run this again.`);
    } else done(d, `${tag}'s draft is there`);
    const names = rel.assets.map((a) => a.name);
    await signAndPublish(d, tag, dir, await check(d, tag, dir, names), names.includes(SIGNATURE));
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    say("Usage: bun signer/release.ts VERSION     tag, wait, check, sign and publish VERSION");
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
  const code = await release({ repo, key: KEY, work, gh: (a) => spawn([ghPath, ...a], process.env), keygen, git: (a) => spawn(["/usr/bin/git", "-C", import.meta.dir, ...a], env), verify, out: say, sleep: (ms) => Bun.sleep(ms) }, arg);
  rmSync(work, { recursive: true, force: true });
  process.exit(code);
}
