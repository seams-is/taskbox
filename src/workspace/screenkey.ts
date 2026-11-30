// A workspace's screen on the box itself: a desktop session as its own pool account, by macOS
// Screen Sharing, over the guarded route the people's screens use (pf lets port 5900 in from the
// tailnet only; the tailnet policy lets it in from the owner's devices only). A pool account has no
// password. While an approver's grant stands and the workspace is ready or saving, the guard gives it
// one, fresh at each connect with a claim proof, and puts it on Screen Sharing's list; the password
// reaches the agent's controller once, through a file only the agent account reads. Once the grant
// ends, the guard's pass takes the password away and the account off the list, and the fence's close
// of the account ends the session with every one of its processes.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { SCREEN_SHARING_GROUP, screenSharingList, userKey } from "../accounts.ts";
import type { Sys } from "../sys.ts";
import { POOL_USER, screenOpen, type WsState } from "./model.ts";

// A password for one connect: 24 letters and digits, so Screen Sharing's 63-byte field holds it.
export const KEY_RE = /^[A-Za-z0-9]{24}$/;
export function newKey(): string {
  let out = "";
  while (out.length < 24) out += randomBytes(32).toString("base64").replace(/[^A-Za-z0-9]/g, "");
  return out.slice(0, 24);
}

// The pool accounts whose screen may be used now.
export const granted = (s: WsState | undefined): Set<string> => new Set((s?.workspaces ?? []).filter((w) => screenOpen(w) && w.user).map((w) => w.user!));

const dse = (sys: Sys, args: string[]) => sys.run("/usr/sbin/dseditgroup", args, { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));

// The grant: the account on Screen Sharing's list (when the box keeps one; with none, macOS lets every
// account share), then its password. The password goes to dscl on stdin, never on a command line
// another account could read in ps. Why it failed, or undefined.
export async function grantScreen(sys: Sys, user: string, key: string): Promise<string | undefined> {
  if (!POOL_USER.test(user) || !KEY_RE.test(key)) return "that isn't a pool account or a key taskbox makes";
  const list = await screenSharingList(sys);
  if (!list) return "Screen Sharing's list of users can't be read";
  if (list.exists && !list.members.includes(user) && (await dse(sys, ["-o", "edit", "-a", user, "-t", "user", SCREEN_SHARING_GROUP])).code !== 0) return `${user} couldn't be put on Screen Sharing's list`;
  const r = await sys.run("/usr/bin/dscl", ["."], { stdin: `passwd /Users/${user} ${key}\n`, timeoutMs: 10_000 }).catch(() => ({ code: 1 }));
  return r.code === 0 ? undefined : `${user}'s password for the screen couldn't be set`;
}

// The revoke: the password first, so nobody logs in while the list changes, then the list. Each step
// is read back. What it did, and what failed.
export async function revokeScreen(sys: Sys, user: string, list: { exists: boolean; members: string[] } | undefined): Promise<{ did: string[]; failed: string[] }> {
  const out = { did: [] as string[], failed: [] as string[] };
  if (!POOL_USER.test(user)) return out;
  const dscl = (args: string[]) => sys.run("/usr/bin/dscl", [".", ...args], { timeoutMs: 10_000 }).catch(() => ({ code: 1 }));
  let had = false;
  for (const k of ["AuthenticationAuthority", "ShadowHashData"]) {
    if ((await userKey(sys, user, k)) === undefined) continue;
    had = true;
    await dscl(["-delete", `/Users/${user}`, k]);
    if ((await userKey(sys, user, k)) !== undefined) out.failed.push(`${user}'s ${k} couldn't be deleted`);
  }
  if (had) {
    await dscl(["-create", `/Users/${user}`, "Password", "*"]);
    out.did.push(`took ${user}'s screen password away`);
  }
  if (list?.members.includes(user)) {
    if ((await dse(sys, ["-o", "edit", "-d", user, "-t", "user", SCREEN_SHARING_GROUP])).code === 0) out.did.push(`took ${user} off Screen Sharing's list`);
    else out.failed.push(`${user} couldn't be taken off Screen Sharing's list`);
  }
  return out;
}

// Every pool account without a grant made as it was: no password and off Screen Sharing's list.
export async function keepScreens(sys: Sys, s: WsState | undefined, pool: readonly string[]): Promise<{ did: string[]; failed: string[] }> {
  const out = { did: [] as string[], failed: [] as string[] };
  if (!pool.length) return out;
  const ok = granted(s);
  const list = await screenSharingList(sys);
  for (const user of pool) {
    if (ok.has(user)) continue;
    const r = await revokeScreen(sys, user, list);
    out.did.push(...r.did);
    out.failed.push(...r.failed);
  }
  return out;
}

// Root's folder of keys at 711, beside the outcomes: one file per connect request, named by its id,
// the agent account's alone at 400, so nobody else on the box reads it. Each goes after KEY_KEEP_MS.
export const KEY_KEEP_MS = 2 * 60_000;
const RQ_FILE = /^rq_[0-9A-HJKMNP-TV-Z]{26}\.key$/;
export const keysDir = (stateDir: string) => join(stateDir, "screen-keys");
export const keyFile = (dir: string, id: string) => {
  if (!RQ_FILE.test(`${id}.key`)) throw new Error("not a request's id");
  return join(dir, `${id}.key`);
};

export function writeKey(dir: string, id: string, key: string, o: { owner?: number; reader: number; chown?: (p: string, u: number, g: number) => void; now: number }): void {
  if (!KEY_RE.test(key)) throw new Error("not a key taskbox makes");
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== (o.owner ?? 0) || (st.mode & 0o7777) !== 0o711) throw new Error(`${dir} isn't root's at 711`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    mkdirSync(dir, { mode: 0o711 });
    o.chown?.(dir, o.owner ?? 0, 0);
    chmodSync(dir, 0o711);
  }
  sweepKeys(dir, o.now);
  const path = keyFile(dir, id);
  writeFileSync(path, `${key}\n`, { mode: 0o400, flag: "wx" });
  o.chown?.(path, o.reader, 0);
  chmodSync(path, 0o400);
}

export function sweepKeys(dir: string, now: number): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => RQ_FILE.test(n));
  } catch {}
  for (const n of names) {
    try {
      if (now - lstatSync(join(dir, n)).mtimeMs > KEY_KEEP_MS) unlinkSync(join(dir, n));
    } catch {}
  }
}

// The key the guard wrote for this request, read by the agent account: a plain file of its own.
export function readKey(dir: string, id: string, reader: number): string | undefined {
  try {
    const path = keyFile(dir, id);
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== reader || (st.mode & 0o077) !== 0 || st.size > 64) return undefined;
    const k = readFileSync(path, "utf8").trim();
    return KEY_RE.test(k) ? k : undefined;
  } catch {
    return undefined;
  }
}
