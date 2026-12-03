// Signs a draft over the exact bytes shown, only once the tag's commit and tree are the statement's, the
// tarball's files are that tree, and GitHub says the commit is the merge of the named PR on main and the
// release workflow made the draft from this tag. Runs from the root-owned install, with its own gh and OpenSSH.
import { release } from "../copy/index.ts";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunOptions, Runner } from "../controller/run.ts";
import { readTar, Refused } from "../controller/unpack.ts";
import { gitTreeSha } from "../hop.ts";
import { describeStatement, NAMESPACE, parseStatement, signerPrints, STATEMENT, type Statement, tagOf, verifySigned } from "../release.ts";
import { listOf, REVOKES, type RevokeList } from "./revokes.ts";
import { shaOf, TRANSITION } from "./signers.ts";

export const GH = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
export const SK_PROVIDER = "/usr/lib/ssh-keychain.dylib";
const KEYGEN = "/usr/bin/ssh-keygen";

export interface KeySigner {
  argv: string[];
  key: string;
  touch: string;
}
export const enclaveSigner = (key: string): KeySigner => ({ argv: ["/usr/bin/env", `SSH_SK_PROVIDER=${SK_PROVIDER}`, KEYGEN], key, touch: release.signTouchEnclave });
// The install's copy of OpenSSH: macOS's ssh-keygen takes no USB security key.
export const fidoSigner = (o: { keygen: string; helper: string; lib: string }, key: string): KeySigner => ({ argv: ["/usr/bin/env", `DYLD_LIBRARY_PATH=${o.lib}`, `SSH_SK_HELPER=${o.helper}`, o.keygen], key, touch: release.signTouchFido });

export interface SignDeps {
  run: Runner;
  gh: string;
  ghEnv?: RunOptions["env"];
  signer: KeySigner;
  repo: string;
  work: string;
  ask(prompt: string): Promise<string>;
  out(line: string): void;
  tty: boolean;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
class Stop extends Error {}
const clean = (t: string) => t.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 160);

// GitHub's download servers drop a connection now and then, so a read is tried three times.
const TRIES = 3;
const passing = (stderr: string) => /\b(Get|Head) "https:|connection reset|timeout|EOF|TLS handshake|502|503|504/i.test(stderr);

async function gh(d: SignDeps, args: string[], o: { maxBytes?: number; limitMs?: number } = {}): Promise<string> {
  let r = await d.run([d.gh, ...args, "--repo", d.repo], { limitMs: o.limitMs ?? 120_000, maxBytes: o.maxBytes ?? 4_000_000, ...(d.ghEnv ? { env: d.ghEnv } : {}) });
  for (let i = 1; i < TRIES && r.code !== 0 && args[0] === "release" && args[1] !== "upload" && args[1] !== "edit" && passing(r.stderr); i++) {
    r = await d.run([d.gh, ...args, "--repo", d.repo], { limitMs: o.limitMs ?? 120_000, maxBytes: o.maxBytes ?? 4_000_000, ...(d.ghEnv ? { env: d.ghEnv } : {}) });
  }
  if (r.code !== 0) throw new Stop(release.signGhFailed(`${args[0]} ${args[1] ?? ""}`, clean(r.stderr) || release.exitCode(r.code)));
  return r.stdout;
}
async function api(d: SignDeps, path: string): Promise<Record<string, unknown>> {
  const r = await d.run([d.gh, "api", path], { limitMs: 60_000, maxBytes: 4_000_000, ...(d.ghEnv ? { env: d.ghEnv } : {}) });
  if (r.code !== 0) throw new Stop(release.signGitHubUnreadable(path.split("/").slice(-2).join("/"), clean(r.stderr)));
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

async function tagCommit(d: SignDeps, tag: string): Promise<string> {
  let o = (await api(d, `repos/${d.repo}/git/ref/tags/${tag}`)).object as { type: string; sha: string };
  for (let i = 0; o.type === "tag" && i < 3; i++) o = (await api(d, `repos/${d.repo}/git/tags/${o.sha}`)).object as { type: string; sha: string };
  if (o.type !== "commit") throw new Stop(release.signTagNotCommit(tag));
  return o.sha;
}

// The title and author shown come from GitHub here, not from the statement.
export const MAIN = "main";
export const WORKFLOW = ".github/workflows/release.yml";
async function provenance(d: SignDeps, s: Statement): Promise<{ title: string; author: string }> {
  const pr = await api(d, `repos/${d.repo}/pulls/${s.pr}`);
  if (pr.merged !== true) throw new Stop(release.signPrNotMerged(s.pr));
  if ((pr.base as { ref?: unknown } | undefined)?.ref !== MAIN) throw new Stop(release.signPrNotIntoMain(s.pr, MAIN));
  if (pr.merge_commit_sha !== s.commit) throw new Stop(release.signCommitNotMerge(s.commit.slice(0, 7), s.pr));
  const cmp = await api(d, `repos/${d.repo}/compare/${MAIN}...${s.commit}`);
  if (cmp.status !== "identical" && cmp.status !== "behind") throw new Stop(release.signCommitNotOnMain(s.commit.slice(0, 7), MAIN));
  const runs = await api(d, `repos/${d.repo}/actions/workflows/release.yml/runs?head_sha=${s.commit}&event=push&per_page=20`);
  const list = Array.isArray(runs.workflow_runs) ? (runs.workflow_runs as Record<string, unknown>[]) : [];
  if (!list.some((r) => r.head_branch === s.tag && r.head_sha === s.commit && r.path === WORKFLOW && r.event === "push" && r.conclusion === "success")) throw new Stop(release.signNoReleaseRun(s.tag, s.commit.slice(0, 7)));
  const author = (pr.user as { login?: unknown } | undefined)?.login;
  return { title: clean(typeof pr.title === "string" ? pr.title : ""), author: clean(typeof author === "string" ? author : "") };
}

// The draft's list must hold every revoke the latest release's holds, so none is dropped between releases.
async function keptRevokes(d: SignDeps, list: RevokeList, dir: string): Promise<void> {
  const r = await d.run([d.gh, "api", `repos/${d.repo}/releases/latest`], { limitMs: 60_000, maxBytes: 4_000_000, ...(d.ghEnv ? { env: d.ghEnv } : {}) });
  if (r.code !== 0) {
    if (/HTTP 404/.test(r.stderr)) return; // none published yet
    throw new Stop(release.signLatestUnreadable(clean(r.stderr)));
  }
  const latest = JSON.parse(r.stdout) as { tag_name?: unknown; assets?: { name?: unknown }[] };
  if (typeof latest.tag_name !== "string" || !(latest.assets ?? []).some((a) => a.name === REVOKES)) return;
  const at = join(dir, "latest");
  mkdirSync(at);
  const prev = parseStatement(new TextDecoder().decode(await download(d, latest.tag_name, STATEMENT, at)));
  const had = prev ? listOf(prev, await download(d, latest.tag_name, REVOKES, at)) : release.statementUnreadable;
  if (typeof had === "string") throw new Stop(release.signLatestProblem(clean(latest.tag_name), had));
  const lost = had.transitions.filter((t) => !list.transitions.includes(t));
  if (lost.length) throw new Stop(release.signRevokesDropped(lost.length, lost.length === 1 ? "" : "s"));
}

function treeOf(tgz: Uint8Array, dir: string): string {
  for (const e of readTar(tgz)) {
    const p = join(dir, e.path);
    if (e.dir) mkdirSync(p, { recursive: true });
    else {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, e.data, { mode: e.mode & 0o111 ? 0o755 : 0o644 });
    }
  }
  return gitTreeSha(dir);
}

async function download(d: SignDeps, tag: string, name: string, dir: string): Promise<Uint8Array> {
  await gh(d, ["release", "download", tag, "--pattern", name, "--dir", dir, "--clobber"], { limitMs: 600_000 });
  return new Uint8Array(readFileSync(join(dir, name)));
}

export async function signFile(d: { run: Runner; signer: KeySigner; out(line: string): void }, file: string): Promise<Uint8Array> {
  rmSync(`${file}.sig`, { force: true });
  d.out(d.signer.touch);
  const r = await d.run([...d.signer.argv, "-Y", "sign", "-n", NAMESPACE, "-f", d.signer.key, file], { limitMs: 120_000, maxBytes: 64_000 });
  if (r.code !== 0) throw new Stop(release.signKeygenFailed(clean(r.stderr) || release.exitCode(r.code)));
  return new Uint8Array(readFileSync(`${file}.sig`));
}

export async function sign(d: SignDeps, version: string): Promise<number> {
  const tag = tagOf(version);
  const dir = mkdtempSync(join(d.work, "sign-"));
  try {
    if (!d.tty) throw new Stop(release.signNotTerminal);
    const rel = JSON.parse(await gh(d, ["release", "view", tag, "--json", "tagName,isDraft,isPrerelease,assets"])) as { tagName?: string; isDraft?: boolean; assets?: { name?: string }[] };
    if (rel.tagName !== tag || rel.isDraft !== true) throw new Stop(release.signNotDraft(tag, d.repo));
    const text = new TextDecoder().decode(await download(d, tag, STATEMENT, dir));
    const s = parseStatement(text);
    if (!s || s.tag !== tag) throw new Stop(release.signDraftStatementUnreadable);
    const tgz = await download(d, tag, s.tarball, dir);
    if (sha(tgz) !== s.sha256) throw new Stop(release.signTarballNotNamed);
    for (const [name, h] of Object.entries(s.assets)) if (sha(await download(d, tag, name, dir)) !== h) throw new Stop(release.signAssetNotNamed(name));
    const list = listOf(s, s.assets[REVOKES] === undefined ? undefined : new Uint8Array(readFileSync(join(dir, REVOKES))));
    if (typeof list === "string") throw new Stop(list.replace(`${s.version}'s`, release.signDraftsOwn));
    await keptRevokes(d, list, dir);
    const commit = await tagCommit(d, tag);
    if (commit !== s.commit) throw new Stop(release.signTagNames(tag, commit.slice(0, 7), s.commit.slice(0, 7)));
    const tree = ((await api(d, `repos/${d.repo}/git/commits/${commit}`)).tree as { sha?: string })?.sha;
    if (tree !== s.tree) throw new Stop(release.signTreeNotNamed);
    let built: string;
    try {
      built = treeOf(tgz, join(dir, "tree"));
    } catch (e) {
      throw new Stop(e instanceof Refused ? release.signTarballRefused(e.message) : release.signTarballUnreadable);
    }
    if (built !== s.tree) throw new Stop(release.signTarballNotTree);
    const from = await provenance(d, s);
    d.out(release.signShows(s.version, d.repo));
    for (const l of describeStatement(s)) d.out(l);
    d.out(release.signRowTitle(from.title));
    d.out(release.signRowAuthor(from.author));
    d.out(release.signRowOnMain(MAIN, s.pr, tag));
    d.out(release.signRowTree(s.tree));
    d.out(release.signRowRevokes(list.transitions.length, list.transitions.length === 1 ? "" : "s"));
    if ((await d.ask(release.signAskYes)).trim().toLowerCase() !== "yes") throw new Stop(release.signNotSignedNoYes);
    const file = join(dir, STATEMENT);
    writeFileSync(file, text);
    const sig = await signFile(d, file);
    const pinned = readFileSync(join(dir, "tree", "signers", "allowed_signers"), "utf8");
    const v = await verifySigned({ run: (cmd, args, o) => d.run([cmd, ...args], { limitMs: o?.timeoutMs ?? 20_000, maxBytes: 64_000, ...(o?.stdin !== undefined ? { stdin: typeof o.stdin === "string" ? new TextEncoder().encode(o.stdin) : o.stdin } : {}) }).then((r) => ({ code: r.code ?? -1, stdout: r.stdout, stderr: r.stderr })) }, { message: new TextEncoder().encode(text), signature: sig, pinned, workRoot: dir });
    if (!v.ok) throw new Stop(release.signSignatureBad(tag, v.why));
    // A tag moved while they read is refused before anything is uploaded.
    if ((await tagCommit(d, tag)) !== s.commit) throw new Stop(release.signTagMoved(tag));
    await gh(d, ["release", "upload", tag, file, `${file}.sig`, "--clobber"]);
    await gh(d, ["release", "edit", tag, "--draft=false", `--prerelease=${s.channel === "beta"}`, `--latest=${s.channel === "stable"}`]);
    d.out(release.signDone(v.signer ?? release.signSignerFallback, tag, s.channel === "beta" ? release.signAsPrerelease : ""));
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(e.message.endsWith(".") ? e.message : release.signNotPublished(e.message));
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function revokeTransition(d: SignDeps, version: string): Promise<number> {
  const tag = tagOf(version);
  const dir = mkdtempSync(join(d.work, "revoke-"));
  try {
    if (!d.tty) throw new Stop(release.revokeNotTerminal);
    const s = parseStatement(new TextDecoder().decode(await download(d, tag, STATEMENT, dir)));
    if (!s) throw new Stop(release.statementUnreadable);
    const files = readTar(await download(d, tag, s.tarball, dir));
    const t = files.find((f) => f.path === TRANSITION);
    if (!t) throw new Stop(release.revokeNoTransition(tag));
    const body = `${JSON.stringify({ v: 1, type: "revoke", transition: shaOf(new TextDecoder().decode(t.data)) })}\n`;
    d.out(release.revokeShows(tag));
    d.out(`  ${clean(new TextDecoder().decode(t.data))}`);
    if ((await d.ask(release.revokeAsk)).trim().toLowerCase() !== "yes") throw new Stop(release.revokeNoYes);
    const file = join(dir, "signers-revoke.json");
    writeFileSync(file, body);
    await signFile(d, file);
    await gh(d, ["release", "upload", tag, file, `${file}.sig`, "--clobber"]);
    d.out(release.revokeDone(tag));
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(e.message.endsWith(".") ? e.message : release.revokeNotRevoked(e.message));
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const fingerprints = (signersText: string): string[] => signerPrints(signersText).map((f) => release.signReleaseKeyRow(f));
export type { Statement };
