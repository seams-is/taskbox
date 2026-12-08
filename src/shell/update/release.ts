// A release of the app, checked before anything in it is used: the statement's signature against the release
// key this engine carries (src/release.ts, the code every box verifies with), the pkg's and the revoke list's
// hashes in that statement, the pkg's and the app's signatures by the Developer ID team this engine pins, the
// app's own version, and the release keys the app pins: these, or a change these signed that isn't revoked.
// Then what the pkg would place outside the app is compared with what is installed: any difference is root's
// to place, so it needs an admin and the updater doesn't touch it.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { realClock } from "../clock.ts";
import { type Fetch, get } from "../fetch.ts";
import type { Runner } from "../run.ts";

import { bare, channelOf, compareVersions, MAX_MAJOR_JUMP, onChannel, parseStatement, parseVersion, pkgName, RELEASE_TAG, SIGNATURE, signerLines, signersProblem, STATEMENT, type Statement, statementVersion, type VerifyDeps, verifySigned } from "../../release.ts";
import { listOf, REVOKES, REVOKES_MAX, type RevokeList } from "../../release/revokes.ts";
import { changeOf, parseTransition, shaOf, TRANSITION, TRANSITION_SIG } from "../../release/signers.ts";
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
  team: string; // the Developer ID team this engine pins ("" in a build that isn't a release)
  work: string; // a folder of the user's own, on the app's volume
  root?: string; // "/", or a test's folder standing in for it
}

export type Checked =
  | { ok: true; version: string; contents: string; incoming: string; system: string[] }
  | { ok: false; why: string };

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

// Why the release keys the new app pins can't be taken: they must be this engine's, or a change this engine's
// keys signed that the release's revoke list doesn't name.
async function pinProblem(d: CheckDeps, app: string, version: string, list: RevokeList): Promise<string | undefined> {
  const at = join(app, "Contents", "Resources");
  const read = (f: string) => {
    const b = small(join(at, f), 16_384);
    return b && new TextDecoder().decode(b);
  };
  const carried = read(SIGNERS);
  if (!carried || signersProblem(carried)) return "doesn't carry release keys taskbox reads";
  if (same(carried, d.pinned)) return undefined;
  const text = read(TRANSITION);
  const sig = small(join(at, TRANSITION_SIG), 16_384);
  if (!text || !sig) return "changes taskbox's release keys without a change signed by the keys this version pins";
  const v = await verifySigned(keygen(d.run), { message: new TextEncoder().encode(text), signature: sig, pinned: d.pinned, workRoot: d.work });
  if (!v.ok) return `changes taskbox's release keys, and the change isn't signed by the keys this version pins (${v.why})`;
  if (list.transitions.includes(shaOf(text))) return "changes taskbox's release keys with a change that was revoked";
  const t = parseTransition(text);
  const c = t ? changeOf(d.pinned, t, version) : "it isn't one taskbox reads";
  if (typeof c === "string") return `changes taskbox's release keys with a change that can't apply here: ${c}`;
  return same(c.newText, carried) ? undefined : "pins release keys other than the ones its signed change names";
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
  if (pin) return fail(`the app in ${name} ${pin}, so nothing was installed. This is ${BUG}.`);
  const root = d.root ?? "/";
  const system: string[] = [];
  for (const p of systemChanges(payload, root)) if (!(await sameCode(d.run, join(payload, p), join(root, p)))) system.push(p);
  return { ok: true, version: s.version, contents: join(app, "Contents"), incoming, system };
}

// The newest published release on this Mac's channel (or the one named), downloaded to a new folder in work.
// Untrusted until checkRelease has read it.
// GitHub answering that it limits this network's requests (403 or 429 with no requests left, or a Retry-After)
// gives the time it may be asked again: no check runs before then (limited).
export async function download(o: { fetch: Fetch; work: string; installed: string; want?: string; repo?: string; now?: () => number }): Promise<{ ok: true; folder: string; version: string } | { ok: false; why: string; none?: true; limited?: number }> {
  const repo = o.repo ?? RELEASES_REPO;
  const channel = channelOf(o.installed);
  const now = o.now ?? realClock.now;
  let limited: number | undefined;
  const watched: Fetch = async (u, i) => {
    const r = await o.fetch(u, i);
    limited = rateLimited(r, now());
    return r;
  };
  const list = await get(watched, `https://api.github.com/repos/${repo}/releases?per_page=50`, 8_000_000, 30_000);
  if (limited) return { ok: false, limited, why: "GitHub is limiting requests from this network" };
  if (!list.ok) return { ok: false, why: `GitHub's list of releases couldn't be read (${list.why}): taskbox tries again in an hour` };
  let rels: Record<string, unknown>[];
  try {
    rels = JSON.parse(new TextDecoder().decode(list.value)) as Record<string, unknown>[];
  } catch {
    return { ok: false, why: "GitHub's list of releases isn't JSON: taskbox tries again in an hour" };
  }
  const fits = (r: Record<string, unknown>) =>
    typeof r?.tag_name === "string" && RELEASE_TAG.test(r.tag_name) && r.draft === false && r.prerelease === (channelOf(r.tag_name) === "beta") && onChannel(r.tag_name, channel) && (!o.want || bare(r.tag_name) === bare(o.want));
  const best = (Array.isArray(rels) ? rels : []).filter(fits).sort((a, b) => compareVersions(b.tag_name as string, a.tag_name as string))[0];
  if (!best) return { ok: false, none: true, why: o.want ? `there's no published v${bare(o.want)}` : "no release is published yet" };
  const version = bare(best.tag_name as string);
  if (!o.want && compareVersions(version, o.installed) <= 0) return { ok: false, none: true, why: `v${o.installed} is the newest` };
  const tag = `v${version}`;
  const names = [STATEMENT, SIGNATURE, REVOKES, pkgName(version)];
  const links = new Map<string, string>();
  for (const a of Array.isArray(best.assets) ? (best.assets as Record<string, unknown>[]) : []) {
    if (typeof a?.name === "string" && names.includes(a.name) && a.browser_download_url === `https://github.com/${repo}/releases/download/${tag}/${a.name}`) links.set(a.name, a.browser_download_url);
  }
  if (names.some((n) => !links.has(n))) return { ok: false, why: `v${version} on GitHub has no ${names.filter((n) => !links.has(n)).join(" or ")}: it isn't an app release` };
  const folder = join(o.work, `.download-${randomBytes(6).toString("hex")}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const n of names) {
    const g = await get(o.fetch, links.get(n)!, n.endsWith(".pkg") ? PKG_MAX : n === REVOKES ? REVOKES_MAX : 16_384, 600_000);
    if (!g.ok) {
      rmSync(folder, { recursive: true, force: true });
      return { ok: false, why: `${n} of v${version} couldn't be downloaded (${g.why}): taskbox tries again in an hour` };
    }
    writeFileSync(join(folder, n), g.value, { mode: 0o600 });
  }
  return { ok: true, folder, version };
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
