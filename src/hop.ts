// The hop to signed public releases. The release key is pinned in this tree, so nothing verified
// comes from the release being verified. A rollback watcher undoes a release whose guard never starts.
import { bootOutListed, jobLabel } from "./core/child.ts";
import { rootStateOf } from "./core/paths.ts";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, renameSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { CALL_LIMIT_MS, DOWNLOAD_LIMIT_MS } from "./ghfail.ts";
import { isTrial } from "./github.ts";
import { AGENT_LABEL, GUARD_LABEL, LABEL_PREFIX, LAUNCHCTL_MS, type Paths, readStateJson, TAILSCALED_LABEL } from "./config.ts";
import { SIGNATURE, STATEMENT, STATEMENT_MAX } from "./release.ts";
import { readBodyCapped, type Sys } from "./sys.ts";

export const SIGNERS_IN_TREE = "signers/allowed_signers";

// A larger asset is refused before it is downloaded, and its download stops once past its limit.
const LIMITS = { statement: STATEMENT_MAX, signature: STATEMENT_MAX, tarball: 256 * 1024 * 1024, asset: 128 * 1024 * 1024, unpacked: 1024 * 1024 * 1024 };
export const UNPACKED_LIMIT = LIMITS.unpacked;

// As the export computes it, so the tree that was signed is the tree that is installed.
export function gitTreeSha(dir: string): string {
  const sha1 = (type: string, body: Uint8Array) => createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest();
  const tree = (at: string): Buffer => {
    const entries: { name: string; key: string; mode: string; id: Buffer }[] = [];
    for (const name of readdirSync(at)) {
      const st = lstatSync(join(at, name));
      if (st.isDirectory()) entries.push({ name, key: `${name}/`, mode: "40000", id: tree(join(at, name)) });
      else if (st.isFile()) entries.push({ name, key: name, mode: st.mode & 0o111 ? "100755" : "100644", id: sha1("blob", new Uint8Array(readFileSync(join(at, name)))) });
      else throw new Error(`${name} is not a plain file`);
    }
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
    return sha1("tree", Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), e.id]))));
  };
  return tree(dir).toString("hex");
}

export interface PublicRelease {
  statement: Uint8Array;
  signature: Uint8Array;
  asset(name: string, limit?: number): Promise<Uint8Array>;
  assetToFile(name: string, limit: number, path: string): Promise<string>;
}

// Counted from the stream itself, never from a listing a name with spaces could skew.
export async function gunzippedSize(path: string, limit: number): Promise<number> {
  const { createReadStream } = await import("node:fs");
  const { createGunzip } = await import("node:zlib");
  return new Promise((done, fail) => {
    let total = 0;
    const src = createReadStream(path);
    const gz = createGunzip();
    gz.on("data", (b: Buffer) => {
      total += b.length;
      if (total > limit) {
        src.destroy();
        gz.destroy();
        done(limit + 1);
      }
    });
    gz.on("end", () => done(total));
    gz.on("error", fail);
    src.on("error", fail);
    src.pipe(gz);
  });
}

export function tarListProblem(listing: string, limit: number): string | undefined {
  let total = 0;
  let n = 0;
  for (const line of listing.split("\n")) {
    if (!line.trim()) continue;
    if (line[0] !== "-" && line[0] !== "d") return "it holds something other than plain files and folders";
    const m = /^([-dlhcbps])[-rwxsStT]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s(.+)$/.exec(line);
    if (!m) return "its listing has a line taskbox doesn't read";
    if (m[1] !== "-" && m[1] !== "d") return "it holds something other than plain files and folders";
    const name = m[3]!;
    if (name.startsWith("/") || name.split("/").includes("..") || / link to | -> /.test(name)) return "it holds a path outside its own folder";
    total += Number(m[2]);
    if (total > limit) return "its files are larger than taskbox takes";
    if (++n > 100_000) return "it holds more files than taskbox takes";
  }
  return n ? undefined : "it is empty";
}

// Root's tar would otherwise restore each entry's user and group, permissions beyond the mode, ACLs, extended
// attributes, file flags and Mac metadata. Without -P it refuses .. and links that leave the folder;
// tarListProblem refuses both before tar runs.
export const SAFE_UNTAR = ["--no-same-owner", "--no-same-permissions", "--no-xattrs", "--no-acls", "--no-fflags", "--no-mac-metadata"];

export type UnpackStop = { step: "size" } | { step: "list"; why?: string } | { step: "unpack" };
export async function unpackRelease(sys: Pick<Sys, "run">, tarball: string, dir: string): Promise<UnpackStop | undefined> {
  if ((await gunzippedSize(tarball, UNPACKED_LIMIT).catch(() => UNPACKED_LIMIT + 1)) > UNPACKED_LIMIT) return { step: "size" };
  const list = await sys.run("/usr/bin/tar", ["-tvzf", tarball], { timeoutMs: 300_000 });
  if (list.code !== 0) return { step: "list" };
  const why = tarListProblem(list.stdout, UNPACKED_LIMIT);
  if (why) return { step: "list", why };
  mkdirSync(dir, { mode: 0o755 });
  const x = await sys.run("/usr/bin/tar", ["-xzf", tarball, "-C", dir, "--strip-components", "1", ...SAFE_UNTAR], { timeoutMs: 300_000 });
  return x.code !== 0 ? { step: "unpack" } : undefined;
}

// Assets come only from GitHub's own download address for that repo and tag, never one the JSON names.
export async function publicRelease(sys: Sys, repo: string, tag: string): Promise<PublicRelease> {
  const res = await sys.fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, {
    redirect: "error",
    signal: sys.timeout(CALL_LIMIT_MS),
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "taskbox" },
  });
  if (res.status === 404) throw new HopStop(`There is no release ${tag} on ${repo}. Check the release in the update line you typed.`, true);
  if (!res.ok) throw new HopStop(`GitHub answered ${res.status} for release ${tag} on ${repo}.`);
  const r = (await res.json()) as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown };
  if (r.tag_name !== tag || r.draft !== false) throw new HopStop(`GitHub's release ${tag} on ${repo} isn't a published release of that tag.`);
  if (r.prerelease !== isTrial(tag)) throw new HopStop(`${tag} is ${isTrial(tag) ? "a trial" : "a release"}, but ${repo} doesn't publish it as one.`);
  const assets = new Map<string, number>();
  for (const a of Array.isArray(r.assets) ? (r.assets as { name?: unknown; size?: unknown }[]) : []) {
    if (typeof a.name === "string" && Number.isInteger(a.size)) assets.set(a.name, a.size as number);
  }
  const get = async (name: string, limit: number, chunk: (b: Uint8Array) => void): Promise<void> => {
    const size = assets.get(name);
    if (size === undefined) throw new HopStop(`release ${tag} on ${repo} has no ${name}.`);
    if (size > limit) throw new HopStop(`release ${tag}'s ${name} is larger than taskbox takes.`);
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
    const got = await sys.fetch(url, { redirect: "follow", signal: sys.timeout(DOWNLOAD_LIMIT_MS), headers: { "User-Agent": "taskbox" } });
    if (!got.ok) throw new HopStop(`could not download ${name} of ${tag} (${got.status}).`);
    await readBodyCapped(got, limit, chunk, () => new HopStop(`release ${tag}'s ${name} is larger than taskbox takes.`));
  };
  const asset = async (name: string, limit = LIMITS.asset): Promise<Uint8Array> => {
    const parts: Uint8Array[] = [];
    await get(name, limit, (b) => parts.push(b));
    return new Uint8Array(Buffer.concat(parts));
  };
  const assetToFile = async (name: string, limit: number, path: string): Promise<string> => {
    const h = createHash("sha256");
    const fd = openSync(path, "wx", 0o600);
    try {
      await get(name, limit, (b) => {
        h.update(b);
        writeSync(fd, b);
      });
    } finally {
      closeSync(fd);
    }
    return h.digest("hex");
  };
  return { statement: await asset(STATEMENT, LIMITS.statement), signature: await asset(SIGNATURE, LIMITS.signature), asset, assetToFile };
}

export const TARBALL_LIMIT = LIMITS.tarball;

// The flag marks a line that names a step the admin takes.
export class HopStop extends Error {
  constructor(message: string, readonly owner = false) {
    super(message);
  }
}

export const ROLLBACK_LABEL = `${LABEL_PREFIX}.rollback-watch`;
// The guard proves a release within 60 minutes (proveMinutes), so the watcher waits 10 more.
export const ROLLBACK_AFTER_MS = 70 * 60_000;

export interface RollbackWatch {
  v: 1;
  tag: string;
  to: string;
  back: string;
  placedAt: number;
  // The guard may move it later while proving, up to MAX_HOLD_MS after placedAt.
  deadline: number;
  proved?: boolean;
  failures?: number;
  lastError?: string;
  nextTry?: number;
  blocked?: string;
  blockedLogAt?: number;
  // The deadline is judged by these, so a wall clock step neither rolls back nor holds an update.
  placedMono?: number;
  boot?: string;
}

export const MAX_HOLD_MS = 3 * 60 * 60_000;
export function retryAfterMs(failures: number): number {
  return Math.min(60, 2 ** Math.max(0, failures - 1)) * 60_000;
}

export function writeRollbackWatch(p: Pick<Paths, "guardPlist" | "tailscaleState">, w: RollbackWatch): void {
  const { file } = rollbackWatchPaths(p);
  writeFileSync(`${file}.new`, JSON.stringify(w), { mode: 0o644 });
  chmodSync(`${file}.new`, 0o644);
  renameSyncSafe(`${file}.new`, file);
}

export function rollbackWatchPaths(p: Pick<Paths, "guardPlist" | "tailscaleState">): { file: string; plist: string } {
  return { file: join(dirname(p.tailscaleState), "taskbox-rollback-watch.json"), plist: join(dirname(p.guardPlist), `${ROLLBACK_LABEL}.plist`) };
}

// gone: the guard removed it, so the watch is over. unreadable: the watcher keeps watching and says so.
export type WatchState = { kind: "gone" } | { kind: "unreadable" } | { kind: "read"; w: RollbackWatch };
export function rollbackWatchState(p: Pick<Paths, "guardPlist" | "tailscaleState">): WatchState {
  try {
    lstatSync(rollbackWatchPaths(p).file);
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return { kind: "gone" };
    return { kind: "unreadable" };
  }
  const w = readRollbackWatch(p);
  return w ? { kind: "read", w } : { kind: "unreadable" };
}

export function readRollbackWatch(p: Pick<Paths, "guardPlist" | "tailscaleState">): RollbackWatch | undefined {
  const w = readStateJson<RollbackWatch>(rollbackWatchPaths(p).file);
  if (!w || w.v !== 1 || typeof w.tag !== "string" || typeof w.to !== "string" || typeof w.back !== "string" || !Number.isFinite(w.deadline) || !Number.isFinite(w.placedAt)) return undefined;
  return w;
}

function renameSyncSafe(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    rmSync(from, { force: true });
    throw e;
  }
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function rollbackPlist(back: string): string {
  const args = [join(back, "bin/bun"), "--no-install", "--no-env-file", "--cwd=/", `--config=${join(back, "app/bunfig.run.toml")}`, join(back, "app/src/cli.ts"), "rollback-watch"];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ROLLBACK_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
`;
}

// Throws when launchd won't take it, with both files gone, so nothing is swapped without a watcher.
export async function placeRollbackWatch(sys: Sys, p: Pick<Paths, "guardPlist" | "tailscaleState">, w: RollbackWatch, chown: (path: string, uid: number, gid: number) => void): Promise<void> {
  const { file, plist } = rollbackWatchPaths(p);
  await sys.run("/bin/launchctl", ["bootout", `system/${ROLLBACK_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
  // Read by anyone, so taskbox check can show it: it holds no secret.
  writeFileSync(file, JSON.stringify(w), { mode: 0o644 });
  chmodSync(file, 0o644);
  chown(file, 0, 0);
  writeFileSync(plist, rollbackPlist(w.back), { mode: 0o644 });
  chown(plist, 0, 0);
  const r = await sys.run("/bin/launchctl", ["bootstrap", "system", plist], { timeoutMs: LAUNCHCTL_MS });
  if (r.code !== 0) {
    rmSync(plist, { force: true });
    rmSync(file, { force: true });
    throw new HopStop(`the rollback watcher didn't load (${r.stderr.trim().slice(0, 120) || `launchctl exit ${r.code}`}), so nothing was swapped.`);
  }
}

// The launchd job goes last, since it may be this process.
export async function removeRollbackWatch(sys: Sys, p: Pick<Paths, "guardPlist" | "tailscaleState">): Promise<void> {
  const { file, plist } = rollbackWatchPaths(p);
  rmSync(file, { force: true });
  rmSync(`${file}.unreadable`, { force: true });
  rmSync(`${file}.clock`, { force: true });
  rmSync(plist, { force: true });
  await sys.run("/bin/launchctl", ["bootout", `system/${ROLLBACK_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
}

// Undo boots out every other local.taskbox.* daemon and agent: a later release's own, which the
// install gone back to doesn't know.
export const KNOWN_DAEMONS = [GUARD_LABEL, TAILSCALED_LABEL, `${LABEL_PREFIX}.tailscaled-reload`, ROLLBACK_LABEL];
export const KNOWN_AGENTS = [AGENT_LABEL];

// A missing or unreadable tag keeps guardwatch, so the guard is never left unwatched.
export function laterDaemons(tag: unknown): string[] {
  const major = typeof tag === "string" ? Number(/^v(\d{1,3})\./.exec(tag)?.[1]) : NaN;
  return major < 3 ? [] : [`${LABEL_PREFIX}.guardwatch`];
}

// Op jobs have their plists in root's ops folder, outside these folders, so every op job launchd
// lists is booted out too, but selfOp's, whose child runs this.
export async function bootOutUnknown(sys: Sys, p: Pick<Paths, "guardPlist" | "agentPlist"> & Partial<Pick<Paths, "installId">>, keep: string[] = KNOWN_DAEMONS, agentsUid?: number, missed: string[] = [], selfOp?: string): Promise<string[]> {
  const gone: string[] = [];
  if (p.installId && existsSync(rootStateOf({ installId: p.installId }).ops)) missed.push(...(await bootOutListed(sys, selfOp ? new Set([jobLabel(selfOp)]) : undefined).catch(() => ["launchd's list of jobs couldn't be read"])));
  for (const [dir, known, domain] of [
    [dirname(p.guardPlist), keep, "system"],
    [dirname(p.agentPlist), KNOWN_AGENTS, agentsUid === undefined ? undefined : `gui/${agentsUid}`],
  ] as const) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^(local\.taskbox\.[A-Za-z0-9.-]{1,60})\.plist$/.exec(name);
      if (!m || known.includes(m[1]!)) continue;
      if (domain) await sys.run("/bin/launchctl", ["bootout", `${domain}/${m[1]}`], { timeoutMs: LAUNCHCTL_MS });
      if (existsSync(join(dir, name))) rmSync(join(dir, name), { force: true });
      gone.push(m[1]!);
    }
  }
  return gone;
}
