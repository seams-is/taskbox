// Where installs live. /opt/taskbox is a root-owned link to one install folder, and /opt/taskbox.prev links to the one it replaced,
// for taskbox rollback. Moving either link is one rename, which macOS makes atomic, so /opt/taskbox is never missing.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Installed, type Paths, readJson } from "./config.ts";
import { keptInstalls } from "./update/records.ts";

// The last six characters come from mkdtemp, so an install never builds over the one running.
export const INSTALL_NAME = /^taskbox-(?:[0-9a-f]{7,40}|(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})(?:-rc\.[1-9]\d{0,3})?)-[A-Za-z0-9]{6}$/;
export const KEEP_INSTALLS = 3;

export function linkTarget(link: string): string | undefined {
  try {
    if (!lstatSync(link).isSymbolicLink()) return undefined;
    const to = readlinkSync(link);
    return INSTALL_NAME.test(to) ? join(dirname(link), to) : undefined;
  } catch {
    return undefined;
  }
}

export function relink(link: string, to: string): void {
  const tmp = join(dirname(link), `.${basename(link)}.link-new`);
  rmSync(tmp, { recursive: true, force: true });
  symlinkSync(to, tmp);
  try {
    if (lstatSync(link).isDirectory()) rmSync(link, { recursive: true, force: true });
  } catch {}
  renameSync(tmp, link);
}

export function updateUnfinished(p: Paths): boolean {
  try {
    return lstatSync(p.opt).isDirectory();
  } catch {
    return false;
  }
}

export function swapIn(p: Paths, dir: string): string | undefined {
  let st;
  try {
    st = lstatSync(p.opt);
  } catch {
    relink(p.opt, basename(dir));
    return undefined;
  }
  if (st.isSymbolicLink()) {
    const old = linkTarget(p.opt);
    if (!old) throw new Error(`${p.opt} links somewhere that isn't an install folder`);
    relink(p.opt, basename(dir));
    return old;
  }
  if (!st.isDirectory()) throw new Error(`${p.opt} is neither a folder nor taskbox's link`);
  let commit = "0000000";
  try {
    const c = readJson<Installed>(join(p.opt, "installed.json")).commit;
    if (/^[0-9a-f]{7,40}$/.test(c)) commit = c.slice(0, 12);
  } catch {}
  const moved = join(dirname(p.opt), `taskbox-${commit}-before`);
  rmSync(moved, { recursive: true, force: true });
  const tmp = join(dirname(p.opt), `.${basename(p.opt)}.link-new`);
  rmSync(tmp, { recursive: true, force: true });
  symlinkSync(basename(dir), tmp);
  renameSync(p.opt, moved);
  try {
    renameSync(tmp, p.opt);
  } catch (e) {
    renameSync(moved, p.opt);
    throw e;
  }
  return moved;
}

export function prune(p: Paths, keepN = KEEP_INSTALLS, rootUid = 0): string[] {
  const keep = new Set([linkTarget(p.opt), linkTarget(p.prev)].filter((d): d is string => !!d));
  for (const k of keptInstalls(dirname(p.opt), rootUid)) {
    if (keep.size >= keepN) break;
    keep.add(k.dir);
  }
  const parent = dirname(p.opt);
  const gone: string[] = [];
  for (const name of readdirSync(parent)) {
    const path = join(parent, name);
    const leftover = INSTALL_NAME.test(name) || name === `${basename(p.opt)}.new` || name === `${basename(p.opt)}.swap` || /^\.taskbox.*\.link-new$/.test(name);
    if (leftover && !keep.has(path)) {
      rmSync(path, { recursive: true, force: true });
      gone.push(name);
    }
  }
  return gone;
}

// /usr/local and /usr/local/bin must be real folders that only root can write, so nobody else can swap the link. With need, the link must
// also be there, root's, and point at /opt/taskbox/bin/taskbox; without it, a missing folder or link is fine, since the install makes them.
export function commandLinkProblem(p: Paths, rootUid = 0, need = true): string | undefined {
  const bin = dirname(p.commandLink);
  for (const dir of [dirname(bin), bin]) {
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      if (need) return `${dir} is missing`;
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return `${dir} isn't a folder`;
    if (st.uid !== rootUid || (st.mode & 0o022) !== 0) return `${dir} can be changed by someone other than root`;
  }
  let l;
  try {
    l = lstatSync(p.commandLink);
  } catch {
    return need ? `${p.commandLink} is missing` : undefined;
  }
  if (!l.isSymbolicLink()) return `${p.commandLink} is there, and it isn't taskbox's link`;
  if (!need) return undefined;
  if (l.uid !== rootUid) return `${p.commandLink} isn't root's`;
  if (readlinkSync(p.commandLink) !== join(p.bin, "taskbox")) return `${p.commandLink} doesn't point at ${join(p.bin, "taskbox")}`;
  return undefined;
}

export function commandLinkFix(why: string): string {
  const path = why.split(" ")[0];
  if (/can be changed/.test(why)) return `As your admin user, make ${path} root's, writable by root only (chown root:wheel, then chmod go-w).`;
  if (/isn't a folder/.test(why)) return `taskbox puts its command in ${path}, so it must be a real folder that only root can change. As your admin user, make it one.`;
  if (/isn't taskbox's link/.test(why)) return `If nothing on this Mac needs it, delete it as your admin user.`;
  return "";
}

export function placeCommandLink(p: Paths, chown: (path: string, uid: number, gid: number) => void): void {
  const bin = dirname(p.commandLink);
  for (const dir of [dirname(bin), bin]) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { mode: 0o755 });
      chown(dir, 0, 0);
    }
  }
  relink(p.commandLink, join(p.bin, "taskbox"));
  chown(p.commandLink, 0, 0);
}

// A lock whose process is gone is taken over by one process only: a takeover file made with O_EXCL.
export function updateLockPath(p: Pick<Paths, "guardState">): string {
  return join(dirname(p.guardState), "taskbox-update.lock");
}

export interface LockHolder {
  pid: number;
  since?: number;
}

function readLock(path: string): { text: string; holder: LockHolder } | undefined {
  try {
    const text = readFileSync(path, "utf8");
    const [pid, since] = text.trim().split(/\s+/).map(Number);
    return { text, holder: { pid: Number.isInteger(pid) ? pid! : 0, ...(Number.isFinite(since) ? { since } : {}) } };
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (k) {
    return (k as { code?: string }).code === "EPERM";
  }
}

export async function withUpdateLock<T>(p: Pick<Paths, "guardState">, now: () => number, busy: (h: LockHolder) => T, f: () => Promise<T>): Promise<T> {
  const path = updateLockPath(p);
  mkdirSync(dirname(path), { recursive: true });
  for (let tries = 0; ; tries++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, `${process.pid} ${now()}`);
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      const seen = readLock(path);
      if (!seen) continue;
      if (tries > 0 || alive(seen.holder.pid)) return busy(seen.holder);
      const takeover = `${path}.takeover`;
      let fd: number;
      try {
        fd = openSync(takeover, "wx", 0o600);
      } catch {
        try {
          if (now() - statSync(takeover).mtimeMs > 60_000) rmSync(takeover, { force: true });
        } catch {}
        return busy(seen.holder);
      }
      closeSync(fd);
      try {
        if (readLock(path)?.text !== seen.text) return busy(readLock(path)?.holder ?? seen.holder);
        rmSync(path, { force: true });
      } finally {
        rmSync(takeover, { force: true });
      }
    }
  }
  try {
    return await f();
  } finally {
    rmSync(path, { force: true });
  }
}
