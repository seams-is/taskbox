// A release of the app, checked before anything in it is used: the statement's signature against the release
// key this engine carries (src/release.ts, the code every box verifies with), the pkg's and the revoke list's
// hashes in that statement, the pkg's and the app's signatures by the Developer ID team this engine pins, the
// app's own version, its root key (this engine's, never another), and the release keys the app pins: these, or
// a change the root key signed that isn't revoked and that this Mac first saw CHANGE_WAIT_MS ago.
// Then what the pkg would place outside the app is compared with what is installed: any difference is root's
// to place, so it needs an admin and the updater doesn't touch it.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { realClock } from "../clock.ts";
import { type Fetch, get } from "../fetch.ts";
import type { Runner } from "../run.ts";

import { bare, channelOf, compareVersions, MAX_MAJOR_JUMP, onChannel, parseStatement, parseVersion, pkgName, RELEASE_TAG, SIGNATURE, signerLines, signersProblem, SSH_KEYGEN, STATEMENT, type Statement, statementVersion, type VerifyDeps, verifySigned } from "../../release.ts";
import { listOf, REVOKES, REVOKES_MAX, type RevokeList } from "../../release/revokes.ts";
import { CHANGE_WAIT_MS, changeOf, parseTransition, ROOT, ROOT_KEY, rootKeyOf, rootOf, shaOf, TRANSITION, TRANSITION_SIG } from "../../release/signers.ts";
import { inVerifyFolder } from "../../release/verifyfolder.ts";
import { CODESIGN, PKGUTIL, pkgSignedBy, signatureProblem, versionIn } from "./app.ts";
import { BUG } from "../report.ts";

export { pkgName };
// Where the app sits inside the pkg's payload (pkgbuild --root with the app at Applications/Taskbox.app).
export const PAYLOAD_APP = "Applications/Taskbox.app";
export const PKG_MAX = 400_000_000;
export const RELEASES_REPO = "seams-is/taskbox";

export interface CheckDeps {
  run: Runner;
  pinned: string; // the release key this engine carries
  rootKey?: string; // the root key file this engine carries ("" or none: no root key, so no change of the release key)
  team: string; // the Developer ID team this engine pins ("" in a build that isn't a release)
  work: string; // a folder of the user's own, on the app's volume
  root?: string; // "/", or a test's folder standing in for it
  // How long a change of the release keys, by its SHA-256, still waits here: the first call starts its wait.
  // Without it every change waits.
  changeWait?(sha: string): number;
}

export type Checked =
  | { ok: true; version: string; contents: string; incoming: string; system: string[] }
  | { ok: false; why: string; waitMs?: number };

const keygen = (run: Runner): VerifyDeps => ({
  run: async (cmd, args, o) => {
    const r = await run([cmd, ...args], { limitMs: o?.timeoutMs ?? 20_000, maxBytes: 64_000, ...(o?.stdin !== undefined ? { stdin: typeof o.stdin === "string" ? new TextEncoder().encode(o.stdin) : o.stdin } : {}) });
    return { code: r.code ?? -1, stdout: r.stdout, stderr: r.stderr };
  },
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const small = (path: string, max: number): Uint8Array | undefined => {
  try {
    if (lstatSync(path).size > max) return undefined;
    return new Uint8Array(readFileSync(path));
  } catch {
    return undefined;
  }
};

// What the pkg places outside the app that isn't already on this Mac, as it would place it.
function systemChanges(payload: string, root: string): string[] {
  const changed: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      const rel = relative(payload, p);
      if (rel === PAYLOAD_APP) continue;
      const s = lstatSync(p);
      if (s.isDirectory()) {
        walk(p);
        continue;
      }
      const there = join(root, rel);
      let same = false;
      try {
        const t = lstatSync(there);
        if (s.isSymbolicLink()) same = t.isSymbolicLink() && readlinkSync(there) === readlinkSync(p);
        else same = t.isFile() && t.size === s.size && sha(readFileSync(there)) === sha(readFileSync(p));
      } catch {}
      if (!same) changed.push(`/${rel}`);
    }
  };
  if (existsSync(payload)) walk(payload);
  return changed;
}

// The signed pkg is a product archive holding taskbox.pkg; a bare component pkg has its Payload at the top.
function payloadOf(incoming: string): string {
  if (existsSync(join(incoming, "Payload"))) return join(incoming, "Payload");
  const inner = readdirSync(incoming).filter((n) => n.endsWith(".pkg")).map((n) => join(incoming, n, "Payload"));
  return inner.find((p) => existsSync(p)) ?? join(incoming, "Payload");
}

// Two signed copies of the same program differ in their signatures' timestamps, never in their code
// directory hash: a re-signed Softnet at the same pin is no change, so it needs no admin.
async function sameCode(run: Runner, a: string, b: string): Promise<boolean> {
  const cd = async (f: string) => {
    if (!existsSync(f)) return undefined;
    const r = await run([CODESIGN, "-d", "-vvv", f], { limitMs: 20_000, maxBytes: 64_000 });
    return r.code === 0 ? /^CDHash=([0-9a-f]{40})$/m.exec(r.stderr)?.[1] : undefined;
  };
  const x = await cd(a);
  return x !== undefined && x === (await cd(b));
}

// Where app/build.sh puts the release keys the app pins, and a change of them, in its Resources.
export const SIGNERS = "signers/allowed_signers";
const same = (a: string, b: string) => signerLines(a).sort().join("\n") === signerLines(b).sort().join("\n");

// Whether the root key signed message: ssh-keygen with the root key as its only allowed signer, in its namespace.
async function rootSigned(d: CheckDeps, root: string, message: string, signature: string): Promise<boolean> {
  const r = await inVerifyFolder(d.work, { signers: `${root}\n`, signature }, (f) => d.run([SSH_KEYGEN, "-Y", "verify", "-f", f.signers, "-I", ROOT, "-n", ROOT, "-s", f.signature], { limitMs: 20_000, maxBytes: 64_000, stdin: new TextEncoder().encode(message) }));
  return r.code === 0;
}

// Why the keys the new app pins can't be taken. Its root key must be this engine's (the first one pinned is
// taken). Its release keys must be this engine's, or a change the root key signed that the release's revoke list
// doesn't name and whose wait here is over (waitMs). A release key's signature never changes a key.
async function pinProblem(d: CheckDeps, app: string, version: string, list: RevokeList): Promise<{ why: string; waitMs?: number } | undefined> {
  const at = join(app, "Contents", "Resources");
  const read = (f: string) => {
    const b = small(join(at, f), 16_384);
    return b && new TextDecoder().decode(b);
  };
  const root = rootOf(d.rootKey ?? "") ?? "";
  const carriedRoot = rootOf(read(ROOT_KEY) ?? "");
  if (carriedRoot === undefined) return { why: "doesn't carry a root key taskbox reads" };
  if (root && rootKeyOf(carriedRoot) !== rootKeyOf(root)) return { why: "pins another root key, and the root key never changes by an update" };
  const carried = read(SIGNERS);
  if (!carried || signersProblem(carried)) return { why: "doesn't carry release keys taskbox reads" };
  if (same(carried, d.pinned)) return undefined;
  const text = read(TRANSITION);
  const sig = read(TRANSITION_SIG);
  if (!root) return { why: "changes taskbox's release keys, and this version pins no root key to sign such a change" };
  if (!text || !sig) return { why: "changes taskbox's release keys without a change signed by the root key" };
  if (!(await rootSigned(d, root, text, sig))) return { why: "changes taskbox's release keys, and the change isn't signed by the root key this version pins" };
  if (list.transitions.includes(shaOf(text))) return { why: "changes taskbox's release keys with a change that was revoked" };
  const t = parseTransition(text);
  const c = t ? changeOf(d.pinned, t, version) : "it isn't one taskbox reads";
  if (typeof c === "string") return { why: `changes taskbox's release keys with a change that can't apply here: ${c}` };
  if (!same(c.newText, carried)) return { why: "pins release keys other than the ones its signed change names" };
  const waitMs = d.changeWait?.(shaOf(text)) ?? CHANGE_WAIT_MS;
  return waitMs > 0 ? { why: "", waitMs } : undefined;
}

// A release folder: statement.json, its signature, the revoke list and Taskbox-vX.pkg. installed: the running version.
export async function checkRelease(d: CheckDeps, folder: string, installed: string): Promise<Checked> {
  const no = (why: string): Checked => ({ ok: false, why });
  const message = small(join(folder, STATEMENT), 16_384);
  const signature = small(join(folder, SIGNATURE), 16_384);
  if (!message || !signature) return no(`${folder} holds no ${STATEMENT} and ${SIGNATURE}: it isn't a taskbox release`);
  mkdirSync(d.work, { recursive: true, mode: 0o700 });
  const sig = await verifySigned(keygen(d.run), { message, signature, pinned: d.pinned, workRoot: d.work });
  if (!sig.ok) return no(`the release isn't signed by taskbox's release key (${sig.why}), so nothing was installed. This is ${BUG}.`);
  const text = new TextDecoder().decode(message);
  const sv = statementVersion(text);
  const s: Statement | undefined = parseStatement(text);
  if (!s) return no(sv !== undefined && sv !== 1 ? `the release's statement is a newer format: update in steps, through the release before it` : `the release's statement can't be read. This is ${BUG}.`);
  const c = compareVersions(s.version, installed);
  if (c <= 0) return no(c === 0 ? `v${s.version} is installed already` : `v${s.version} is older than v${installed}: use taskbox rollback to go back`);
  if (parseVersion(s.version)!.major - parseVersion(installed)!.major > MAX_MAJOR_JUMP) return no(`v${s.version} is more than one major version past v${installed}: update to the release between first`);
  if (compareVersions(s.minFrom, installed) > 0) return no(`v${s.version} needs v${s.minFrom} or later first: update to that release first`);
  const name = pkgName(s.version);
  const pkg = join(folder, name);
  if (!s.assets[name] || !existsSync(pkg)) return no(`the release has no ${name}`);
  if (lstatSync(pkg).size > PKG_MAX || sha(new Uint8Array(readFileSync(pkg))) !== s.assets[name]) return no(`${name} isn't the one the signed statement names, so nothing was installed. Download it again.`);
  // Every release names its revoke list, so one that is gone, or another, is seen.
  const list = listOf(s, small(join(folder, REVOKES), REVOKES_MAX));
  if (typeof list === "string") return no(`${list}, so nothing was installed. Download it again; if it stays, this is ${BUG}.`);
  const pkgTeam = await pkgSignedBy(d.run, pkg);
  if (pkgTeam !== d.team) return no(`${name} is signed by ${pkgTeam ? `team ${pkgTeam}` : "no Developer ID"}, not by ${d.team ? `taskbox's team ${d.team}` : "no one, as a build that isn't a release is"}, so nothing was installed. This is ${BUG}.`);
  const incoming = join(d.work, `.incoming-${randomBytes(6).toString("hex")}`);
  const r = await d.run([PKGUTIL, "--expand-full", pkg, incoming], { limitMs: 300_000, maxBytes: 256_000 });
  const fail = (why: string): Checked => (rmSync(incoming, { recursive: true, force: true }), no(why));
  if (r.code !== 0) return fail(`${name} couldn't be opened (pkgutil: ${r.stderr.trim().slice(0, 160)})`);
  const payload = payloadOf(incoming);
  const app = join(payload, PAYLOAD_APP);
  if ((await versionIn(d.run, join(app, "Contents"))) !== s.version) return fail(`${name} doesn't hold Taskbox.app v${s.version}. This is ${BUG}.`);
  const bad = await signatureProblem(d.run, app, d.team);
  if (bad) return fail(`the app in ${name} isn't taskbox's: ${bad}. Nothing was installed. This is ${BUG}.`);
  const pin = await pinProblem(d, app, s.version, list);
  if (pin?.waitMs) {
    const days = Math.ceil(pin.waitMs / 86_400_000);
    rmSync(incoming, { recursive: true, force: true });
    return { ok: false, why: `v${s.version} changes taskbox's release keys, signed by the root key. Each Mac takes such a change ${CHANGE_WAIT_MS / 86_400_000} days after it first sees it, so one made in secret can be revoked in time: ${days === 1 ? "1 day" : `${days} days`} to go here.`, waitMs: pin.waitMs };
  }
  if (pin) return fail(`the app in ${name} ${pin.why}, so nothing was installed. This is ${BUG}.`);
  const root = d.root ?? "/";
  const system: string[] = [];
  for (const p of systemChanges(payload, root)) if (!(await sameCode(d.run, join(payload, p), join(root, p)))) system.push(p);
  return { ok: true, version: s.version, contents: join(app, "Contents"), incoming, system };
}

// A release on GitHub newer than the one installed, on this Mac's channel (or the one named), with its files' links.
export interface Listed {
  version: string;
  links: Map<string, string>;
}
type Missed = { ok: false; why: string; none?: true; limited?: number };

// The newer published releases on this Mac's channel (or the one named), newest first. Untrusted until
// checkRelease has read one. GitHub answering that it limits this network's requests (403 or 429 with no
// requests left, or a Retry-After) gives the time it may be asked again: no check runs before then (limited).
export async function releases(o: { fetch: Fetch; installed: string; want?: string; repo?: string; now?: () => number }): Promise<{ ok: true; list: Listed[] } | Missed> {
  const repo = o.repo ?? RELEASES_REPO;
  const channel = channelOf(o.installed);
  const now = o.now ?? realClock.now;
  let limited: number | undefined;
  const watched: Fetch = async (u, i) => {
    const r = await o.fetch(u, i);
    limited = rateLimited(r, now());
    return r;
  };
  const got = await get(watched, `https://api.github.com/repos/${repo}/releases?per_page=50`, 8_000_000, 30_000);
  if (limited) return { ok: false, limited, why: "GitHub is limiting requests from this network" };
  if (!got.ok) return { ok: false, why: `GitHub's list of releases couldn't be read (${got.why}): taskbox tries again in an hour` };
  let rels: Record<string, unknown>[];
  try {
    rels = JSON.parse(new TextDecoder().decode(got.value)) as Record<string, unknown>[];
  } catch {
    return { ok: false, why: "GitHub's list of releases isn't JSON: taskbox tries again in an hour" };
  }
  const fits = (r: Record<string, unknown>) =>
    typeof r?.tag_name === "string" && RELEASE_TAG.test(r.tag_name) && r.draft === false && r.prerelease === (channelOf(r.tag_name) === "beta") && onChannel(r.tag_name, channel) && (!o.want || bare(r.tag_name) === bare(o.want));
  const all = (Array.isArray(rels) ? rels : []).filter(fits).sort((a, b) => compareVersions(b.tag_name as string, a.tag_name as string));
  if (!all.length) return { ok: false, none: true, why: o.want ? `there's no published v${bare(o.want)}` : "no release is published yet" };
  const newer = o.want ? all.slice(0, 1) : all.filter((r) => compareVersions(r.tag_name as string, o.installed) > 0);
  if (!newer.length) return { ok: false, none: true, why: `v${o.installed} is the newest` };
  return {
    ok: true,
    list: newer.map((r) => {
      const version = bare(r.tag_name as string);
      const links = new Map<string, string>();
      for (const a of Array.isArray(r.assets) ? (r.assets as Record<string, unknown>[]) : []) {
        const url = `https://github.com/${repo}/releases/download/v${version}/${a?.name}`;
        if (typeof a?.name === "string" && filesOf(version).includes(a.name) && a.browser_download_url === url) links.set(a.name, url);
      }
      return { version, links };
    }),
  };
}

const filesOf = (version: string) => [STATEMENT, SIGNATURE, REVOKES, pkgName(version)];

// A listed release's files, downloaded to a new folder in work. The statement and its signature come first:
// vet reads them, and a release it refuses costs no pkg download.
export async function fetchRelease(o: { fetch: Fetch; work: string; vet?: (folder: string) => Promise<string | undefined> }, r: Listed): Promise<{ ok: true; folder: string; version: string } | { ok: false; why: string }> {
  const names = filesOf(r.version);
  const missing = names.filter((n) => !r.links.has(n));
  if (missing.length) return { ok: false, why: `v${r.version} on GitHub has no ${missing.join(" or ")}: it isn't an app release` };
  const folder = join(o.work, `.download-${randomBytes(6).toString("hex")}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const no = (why: string) => (rmSync(folder, { recursive: true, force: true }), { ok: false as const, why });
  for (const n of names) {
    const g = await get(o.fetch, r.links.get(n)!, n.endsWith(".pkg") ? PKG_MAX : n === REVOKES ? REVOKES_MAX : 16_384, 600_000);
    if (!g.ok) return no(`${n} of v${r.version} couldn't be downloaded (${g.why}): taskbox tries again in an hour`);
    writeFileSync(join(folder, n), g.value, { mode: 0o600 });
    const why = n === SIGNATURE && o.vet ? await o.vet(folder) : undefined;
    if (why) return no(why);
  }
  return { ok: true, folder, version: r.version };
}

// The newest newer release on this Mac's channel (or the one named), downloaded, as the upgrade self-test takes it.
export async function download(o: { fetch: Fetch; work: string; installed: string; want?: string; repo?: string; now?: () => number }): Promise<{ ok: true; folder: string; version: string } | Missed> {
  const l = await releases(o);
  return l.ok ? fetchRelease(o, l.list[0]!) : l;
}

// Whether a downloaded release's statement is signed by a key this engine pins: checked before its pkg is fetched.
export async function signedHere(d: Pick<CheckDeps, "run" | "pinned" | "work">, folder: string, version: string): Promise<string | undefined> {
  const message = small(join(folder, STATEMENT), 16_384);
  const signature = small(join(folder, SIGNATURE), 16_384);
  if (!message || !signature) return `v${version} on GitHub has no readable ${STATEMENT} and ${SIGNATURE}: it isn't a taskbox release`;
  mkdirSync(d.work, { recursive: true, mode: 0o700 });
  const v = await verifySigned(keygen(d.run), { message, signature, pinned: d.pinned, workRoot: d.work });
  return v.ok ? undefined : `v${version} on GitHub isn't signed by taskbox's release key (${v.why}), so it was skipped`;
}

// When GitHub's answer says it limits requests, the time it may be asked again; otherwise undefined.
export function rateLimited(r: Response, now: number): number | undefined {
  if (r.status !== 403 && r.status !== 429) return undefined;
  const after = Number(r.headers.get("retry-after"));
  if (r.headers.has("retry-after") && Number.isFinite(after) && after >= 0) return now + Math.max(after, 1) * 1000;
  const reset = Number(r.headers.get("x-ratelimit-reset"));
  if (r.headers.get("x-ratelimit-remaining") === "0") return Number.isFinite(reset) && reset * 1000 > now ? reset * 1000 : now + 60 * 60_000;
  return r.status === 429 ? now + 60_000 : undefined;
}
