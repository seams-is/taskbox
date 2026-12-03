// The old home is renamed as root into /Users/.taskbox-cleared (root's, 700) and made again empty: one
// rename that follows no link, so only root reaches the old files. Root deletes them there, where
// nothing can plant a link; find -x stays on one volume. An op carries the delete across a restart.
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, type Stats, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sys } from "../sys.ts";
import { workspaces } from "../copy/index.ts";

// In /Users so the rename stays on one volume.
export const CLEARED = ".taskbox-cleared";
// Past it the process group is killed; the next pass tries again.
export const DELETE_MS = 30 * 60_000;

export interface HandoverDeps {
  sys: Sys;
  usersDir: string;
  rootUid?: number;
  chown(path: string, uid: number, gid: number): void;
  now(): number;
  lstat?: (path: string) => Stats;
}

export interface Account {
  user: string;
  uid: number;
  gid: number;
}

const isRoots = (d: HandoverDeps, path: string, mode: number) => {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink() && st.uid === (d.rootUid ?? 0) && (st.mode & 0o7777) === mode;
  } catch {
    return false;
  }
};

// /Users must be root's and closed to others' writes, so a rename in it is root's alone.
export function usersOk(d: HandoverDeps): boolean {
  try {
    const st = lstatSync(d.usersDir);
    return st.isDirectory() && !st.isSymbolicLink() && st.uid === (d.rootUid ?? 0) && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

export function clearedDir(d: HandoverDeps): string | undefined {
  const dir = join(d.usersDir, CLEARED);
  try {
    lstatSync(dir);
  } catch {
    try {
      mkdirSync(dir, { mode: 0o700 });
      d.chown(dir, d.rootUid ?? 0, 0);
      chmodSync(dir, 0o700);
    } catch {
      return undefined;
    }
  }
  return isRoots(d, dir, 0o700) ? dir : undefined;
}

// Root's and empty, so the account can't put a launch agent there: a second bar after the bootout at pause.
export function launchAgentsPlaceholder(d: HandoverDeps, a: Account, home: string): boolean {
  const look = d.lstat ?? lstatSync;
  const lib = join(home, "Library");
  const la = join(lib, "LaunchAgents");
  try {
    try {
      look(lib);
    } catch {
      mkdirSync(lib, { mode: 0o700 });
      d.chown(lib, a.uid, a.gid);
    }
    const l = look(lib);
    if (l.isSymbolicLink() || !l.isDirectory()) return false;
    try {
      look(la);
    } catch {
      writeFileSync(la, "", { mode: 0o444, flag: "wx" });
      d.chown(la, d.rootUid ?? 0, 0);
      chmodSync(la, 0o444);
    }
    const f = look(la);
    return f.isFile() && !f.isSymbolicLink() && f.uid === (d.rootUid ?? 0) && f.size === 0;
  } catch {
    return false;
  }
}

export function remakeHome(d: HandoverDeps, a: Account, home: string): boolean {
  const look = d.lstat ?? lstatSync;
  let st;
  try {
    st = look(home);
  } catch {
    try {
      mkdirSync(home, { mode: 0o700 });
      st = look(home);
    } catch {
      return false;
    }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  d.chown(home, a.uid, a.gid);
  chmodSync(home, 0o700);
  const back = look(home);
  return back.isDirectory() && back.uid === a.uid && (back.mode & 0o7777) === 0o700 && launchAgentsPlaceholder(d, a, home);
}

// The account must run nothing: the caller stopped it.
export function moveAside(d: HandoverDeps, a: Account): string | undefined {
  if (!usersOk(d)) return workspaces.handoverUsersNotRoots(d.usersDir);
  const dir = clearedDir(d);
  if (!dir) return workspaces.handoverClearedNotRoots(join(d.usersDir, CLEARED));
  const home = join(d.usersDir, a.user);
  let st;
  try {
    st = (d.lstat ?? lstatSync)(home);
  } catch {
    return remakeHome(d, a, home) ? undefined : workspaces.handoverHomeNotMade(a.user);
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== a.uid) return workspaces.handoverHomeNotOwn(a.user);
  let at = d.now();
  while (existsIn(dir, `${a.user}-${at}`)) at++;
  try {
    renameSync(home, join(dir, `${a.user}-${at}`));
  } catch {
    return workspaces.handoverHomeNotMoved(a.user);
  }
  return remakeHome(d, a, home) ? undefined : workspaces.handoverHomeNotAgain(a.user);
}

const existsIn = (dir: string, name: string) => {
  try {
    lstatSync(join(dir, name));
    return true;
  } catch {
    return false;
  }
};

export function movedFor(d: HandoverDeps, user: string): string[] {
  const dir = join(d.usersDir, CLEARED);
  if (!isRoots(d, dir, 0o700)) return [];
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith(`${user}-`) && /-[0-9]{1,16}$/.test(n))
      .sort()
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

// Flags that keep a file from deletion go first.
export async function deleteMoved(d: HandoverDeps, user: string): Promise<string[]> {
  const left: string[] = [];
  for (const dir of movedFor(d, user)) {
    await d.sys.run("/usr/bin/chflags", ["-R", "-P", "nouchg,nouappnd", dir], { timeoutMs: DELETE_MS, cwd: "/", group: true }).catch(() => undefined);
    await d.sys.run("/usr/bin/find", ["-x", dir, "-delete"], { timeoutMs: DELETE_MS, cwd: "/", group: true }).catch(() => undefined);
    if (existsIn(join(d.usersDir, CLEARED), dir.slice(dir.lastIndexOf("/") + 1))) left.push(dir);
  }
  return left;
}
