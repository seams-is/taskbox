// tailscaled's socket, out of every account's reach but root's and the service account's. tailscaled makes it mode 666 on each start, so its mode can't be the control: its folder is,
// root's, mode 700, with one access entry for the service account; the socket gets 600 and one entry as a second wall. The guard puts both back on every pass (tailscaled may make
// the folder again at 755) and reads entries again only when an inode or change time moves: only root can change them.
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isObj, readOwnedJson, writeOwnedText, type WriteRules } from "./core/rootfile.ts";
import type { Paths } from "./config.ts";
import type { Sys } from "./sys.ts";

export const DIR_ENTRY = (service: string) => `user:${service} allow search`;
export const SOCKET_ENTRY = (service: string) => `user:${service} allow read,write`;
const NAME = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;

export function aclEntries(ls: string): string[] {
  return ls
    .split("\n")
    .map((l) => /^\s*\d+: (.+?)\s*$/.exec(l)?.[1])
    .filter((x): x is string => !!x);
}

async function entriesOf(sys: Sys, path: string, dir: boolean): Promise<string[] | undefined> {
  const r = await sys.run("/bin/ls", [dir ? "-led" : "-le", path], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  return r.code === 0 ? aclEntries(r.stdout) : undefined;
}

async function setOne(sys: Sys, path: string, mode: number, entry: string | undefined): Promise<boolean> {
  chmodSync(path, mode);
  const n = await sys.run("/bin/chmod", ["-N", path], { timeoutMs: 5_000 }).catch(() => ({ code: 1 }));
  if (entry === undefined) return n.code === 0;
  const a = await sys.run("/bin/chmod", ["+a", entry, path], { timeoutMs: 5_000 }).catch(() => ({ code: 1 }));
  return n.code === 0 && a.code === 0;
}

// While tailscaled holds a sign-in link, the service account (what a job that escaped its VM runs as) must not read it from tailscaled's status.
// The guard keeps its entries off the folder and socket while the lock is live. A clock step only makes it last longer.
export const LOCK_MAX_MS = 50 * 60_000;
export const lockPath = (stateDir: string) => join(stateDir, "tailscale-lock.json");
export interface SocketLock {
  op: string;
  until: number;
}
export function readLock(path: string, rootUid: number, now: number, any = false): SocketLock | undefined {
  const r = readOwnedJson(path, { owner: rootUid, max: 1024 }, (v) => (isObj(v) && v.v === 1 && typeof v.op === "string" && /^op_[0-9A-HJKMNP-TV-Z]{26}$/.test(v.op) && Number.isSafeInteger(v.until) ? { op: v.op, until: v.until as number } : "not a socket lock"));
  return r.kind === "ok" && (any || r.value.until > now) ? r.value : undefined;
}
export function writeLock(path: string, lock: SocketLock, o: { rootUid?: number; chown?: WriteRules["chown"] }): void {
  writeOwnedText(path, `${JSON.stringify({ v: 1, ...lock })}\n`, { mode: 0o644, owner: o.rootUid ?? 0, ...(o.chown ? { chown: o.chown } : {}) });
}
export const dropLock = (path: string) => rmSync(path, { force: true });

export async function lockSocket(sys: Sys, p: Pick<Paths, "tailscaleSocket" | "tailscaleSocketDir">, rootUid = 0): Promise<string | undefined> {
  const dir = p.tailscaleSocketDir;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== rootUid) return `${dir} isn't a folder of root's`;
  } catch {
    return `${dir} is missing`;
  }
  if (!(await setOne(sys, dir, 0o700, undefined))) return `${dir}'s access couldn't be taken away`;
  let sock = false;
  try {
    const s = lstatSync(p.tailscaleSocket);
    if (s.isSymbolicLink() || s.uid !== rootUid) return `${p.tailscaleSocket} isn't root's socket`;
    sock = true;
  } catch {}
  if (sock && !(await setOne(sys, p.tailscaleSocket, 0o600, undefined))) return `${p.tailscaleSocket}'s access couldn't be taken away`;
  if ((lstatSync(dir).mode & 0o7777) !== 0o700 || JSON.stringify(await entriesOf(sys, dir, true)) !== "[]") return `${dir} doesn't read back as root's alone`;
  if (sock && JSON.stringify(await entriesOf(sys, p.tailscaleSocket, false)) !== "[]") return `${p.tailscaleSocket} doesn't read back as root's alone`;
  return undefined;
}

export interface SocketMemory {
  seen: string | undefined;
}
export const newSocketMemory = (): SocketMemory => ({ seen: undefined });

export async function keepSocket(sys: Sys, p: Pick<Paths, "tailscaleSocket" | "tailscaleSocketDir" | "service">, mem: SocketMemory, rootUid = 0, locked = false): Promise<string | undefined> {
  if (!NAME.test(p.service)) return "the service account's name isn't one taskbox reads";
  const dir = p.tailscaleSocketDir;
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o755 });
    mkdirSync(dir, { mode: 0o700 });
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== rootUid) return `${dir} isn't a folder of root's`;
  let sock;
  try {
    sock = lstatSync(p.tailscaleSocket);
  } catch {}
  if (sock && (sock.isSymbolicLink() || sock.uid !== rootUid)) return `${p.tailscaleSocket} isn't root's socket`;
  const key = `${locked ? "locked" : "open"}|${st.ino}:${st.ctimeMs}:${st.mode}|${sock ? `${sock.ino}:${sock.ctimeMs}:${sock.mode}` : "none"}`;
  if (mem.seen === key) return undefined;
  const dirWant = locked ? undefined : DIR_ENTRY(p.service);
  const sockWant = locked ? undefined : SOCKET_ENTRY(p.service);
  const list = (e: string | undefined) => JSON.stringify(e === undefined ? [] : [e]);
  const dirOk = (st.mode & 0o7777) === 0o700 && JSON.stringify(await entriesOf(sys, dir, true)) === list(dirWant);
  if (!dirOk && !(await setOne(sys, dir, 0o700, dirWant))) return `${dir}'s access couldn't be set`;
  if (sock) {
    const sockOk = (sock.mode & 0o777) === 0o600 && JSON.stringify(await entriesOf(sys, p.tailscaleSocket, false)) === list(sockWant);
    if (!sockOk && !(await setOne(sys, p.tailscaleSocket, 0o600, sockWant))) return `${p.tailscaleSocket}'s access couldn't be set`;
  }
  const after = lstatSync(dir);
  const sockAfter = sock ? lstatSync(p.tailscaleSocket) : undefined;
  if ((after.mode & 0o7777) !== 0o700 || JSON.stringify(await entriesOf(sys, dir, true)) !== list(dirWant)) return `${dir} doesn't read back as root's at 700 with ${locked ? "no entry, while a rotation holds it" : `one entry for ${p.service}`}`;
  mem.seen = `${locked ? "locked" : "open"}|${after.ino}:${after.ctimeMs}:${after.mode}|${sockAfter ? `${sockAfter.ino}:${sockAfter.ctimeMs}:${sockAfter.mode}` : "none"}`;
  return undefined;
}

export async function socketDirProblem(sys: Sys, p: Pick<Paths, "tailscaleSocketDir" | "service">, rootUid = 0): Promise<string | undefined> {
  let st;
  try {
    st = lstatSync(p.tailscaleSocketDir);
  } catch {
    return `${p.tailscaleSocketDir} is missing`;
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== rootUid || (st.mode & 0o7777) !== 0o700) return `${p.tailscaleSocketDir} isn't root's folder at mode 700`;
  const e = await entriesOf(sys, p.tailscaleSocketDir, true);
  if (!e) return `${p.tailscaleSocketDir}'s access can't be read`;
  if (JSON.stringify(e) !== JSON.stringify([DIR_ENTRY(p.service)])) return `${p.tailscaleSocketDir} lets in others than ${p.service}`;
  return undefined;
}
