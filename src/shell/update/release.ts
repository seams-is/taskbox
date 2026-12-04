// A release of the app, checked before anything in it is used: the statement's signature against the release
// key this engine carries (src/release.ts, the code every box verifies with), the pkg's hash in that
// statement, the pkg's and the app's signatures by the same Developer ID team as the installed app, and the
// app's own version. Then what the pkg would place outside the app is compared with what is installed: any
// difference is root's to place, so it needs an admin and the updater doesn't touch it.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Fetch } from "../../controller/releases.ts";
import { get } from "../../controller/releases.ts";
import type { Runner } from "../../controller/run.ts";
import { RELEASE_TAG } from "../../github.ts";
import { bare, channelOf, compareVersions, MAX_MAJOR_JUMP, onChannel, parseStatement, parseVersion, SIGNATURE, STATEMENT, type Statement, statementVersion, type VerifyDeps, verifySigned } from "../../release.ts";
import { CODESIGN, PKGUTIL, pkgSignedBy, signedBy, versionIn } from "./app.ts";

export const pkgName = (version: string) => `Taskbox-v${bare(version)}.pkg`;
// Where the app sits inside the pkg's payload (pkgbuild --root with the app at Applications/Taskbox.app).
export const PAYLOAD_APP = "Applications/Taskbox.app";
export const PKG_MAX = 400_000_000;
export const RELEASES_REPO = "seams-is/taskbox";

export interface CheckDeps {
  run: Runner;
  pinned: string; // the release key this engine carries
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

// A release folder: statement.json, its signature and Taskbox-vX.pkg. installed: the running version and its
// team ("" for a build that was never Developer ID signed: it takes only builds like itself).
export async function checkRelease(d: CheckDeps, folder: string, installed: { version: string; team: string }): Promise<Checked> {
  const no = (why: string): Checked => ({ ok: false, why });
  const message = small(join(folder, STATEMENT), 16_384);
  const signature = small(join(folder, SIGNATURE), 16_384);
  if (!message || !signature) return no(`${folder} holds no ${STATEMENT} and ${SIGNATURE}: it isn't a taskbox release`);
  mkdirSync(d.work, { recursive: true, mode: 0o700 });
  const sig = await verifySigned(keygen(d.run), { message, signature, pinned: d.pinned, workRoot: d.work });
  if (!sig.ok) return no(`the release isn't signed by taskbox's release key (${sig.why}), so nothing was installed. This is a bug to report.`);
  const text = new TextDecoder().decode(message);
  const sv = statementVersion(text);
  const s: Statement | undefined = parseStatement(text);
  if (!s) return no(sv !== undefined && sv !== 1 ? `the release's statement is a newer format: update in steps, through the release before it` : "the release's statement can't be read. This is a bug to report.");
  const c = compareVersions(s.version, installed.version);
  if (c <= 0) return no(c === 0 ? `v${s.version} is installed already` : `v${s.version} is older than v${installed.version}: use taskbox rollback to go back`);
  if (parseVersion(s.version)!.major - parseVersion(installed.version)!.major > MAX_MAJOR_JUMP) return no(`v${s.version} is more than one major version past v${installed.version}: update to the release between first`);
  if (compareVersions(s.minFrom, installed.version) > 0) return no(`v${s.version} needs v${s.minFrom} or later first: update to that release first`);
  const name = pkgName(s.version);
  const pkg = join(folder, name);
  if (!s.assets[name] || !existsSync(pkg)) return no(`the release has no ${name}`);
  if (lstatSync(pkg).size > PKG_MAX || sha(new Uint8Array(readFileSync(pkg))) !== s.assets[name]) return no(`${name} isn't the one the signed statement names, so nothing was installed. Download it again.`);
  const pkgTeam = await pkgSignedBy(d.run, pkg);
  if (pkgTeam !== installed.team) return no(`${name} is signed by ${pkgTeam ? `team ${pkgTeam}` : "no Developer ID"}, not by the installed app's ${installed.team ? `team ${installed.team}` : "build"}. This is a bug to report.`);
  const incoming = join(d.work, `.incoming-${randomBytes(6).toString("hex")}`);
  const r = await d.run([PKGUTIL, "--expand-full", pkg, incoming], { limitMs: 300_000, maxBytes: 256_000 });
  const fail = (why: string): Checked => (rmSync(incoming, { recursive: true, force: true }), no(why));
  if (r.code !== 0) return fail(`${name} couldn't be opened (pkgutil: ${r.stderr.trim().slice(0, 160)})`);
  const payload = payloadOf(incoming);
  const app = join(payload, PAYLOAD_APP);
  if ((await versionIn(d.run, join(app, "Contents"))) !== s.version) return fail(`${name} doesn't hold Taskbox.app v${s.version}. This is a bug to report.`);
  const team = await signedBy(d.run, app);
  if (team !== installed.team) return fail(`the app in ${name} ${team === undefined ? "has a broken signature" : `is signed by ${team ? `team ${team}` : "no Developer ID"}`}, not by the installed app's ${installed.team ? `team ${installed.team}` : "build"}. This is a bug to report.`);
  const root = d.root ?? "/";
  const system: string[] = [];
  for (const p of systemChanges(payload, root)) if (!(await sameCode(d.run, join(payload, p), join(root, p)))) system.push(p);
  return { ok: true, version: s.version, contents: join(app, "Contents"), incoming, system };
}

// The newest published release on this Mac's channel (or the one named), downloaded to a new folder in work.
// Untrusted until checkRelease has read it.
export async function download(o: { fetch: Fetch; work: string; installed: string; want?: string; repo?: string }): Promise<{ ok: true; folder: string; version: string } | { ok: false; why: string; none?: true }> {
  const repo = o.repo ?? RELEASES_REPO;
  const channel = channelOf(o.installed);
  const list = await get(o.fetch, `https://api.github.com/repos/${repo}/releases?per_page=50`, 8_000_000, 30_000);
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
  const names = [STATEMENT, SIGNATURE, pkgName(version)];
  const links = new Map<string, string>();
  for (const a of Array.isArray(best.assets) ? (best.assets as Record<string, unknown>[]) : []) {
    if (typeof a?.name === "string" && names.includes(a.name) && a.browser_download_url === `https://github.com/${repo}/releases/download/${tag}/${a.name}`) links.set(a.name, a.browser_download_url);
  }
  if (names.some((n) => !links.has(n))) return { ok: false, why: `v${version} on GitHub has no ${names.filter((n) => !links.has(n)).join(" or ")}: it isn't an app release` };
  const folder = join(o.work, `.download-${randomBytes(6).toString("hex")}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const n of names) {
    const g = await get(o.fetch, links.get(n)!, n.endsWith(".pkg") ? PKG_MAX : 16_384, 600_000);
    if (!g.ok) {
      rmSync(folder, { recursive: true, force: true });
      return { ok: false, why: `${n} of v${version} couldn't be downloaded (${g.why}): taskbox tries again in an hour` };
    }
    writeFileSync(join(folder, n), g.value, { mode: 0o600 });
  }
  return { ok: true, folder, version };
}
