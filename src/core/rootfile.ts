// A read follows no link, waits on no FIFO, and takes only a plain file owned by the expected user
// that nobody else can write. A write goes to a new O_EXCL name, is flushed and renamed into place,
// so a power cut leaves the old file or the new one, never a torn one.
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { guard as guardText } from "../copy/index.ts";

export type FileText = { kind: "missing" } | { kind: "ok"; text: string } | { kind: "bad"; why: string };

export interface ReadRules {
  owner: number;
  max: number;
  oneName?: boolean; // no second name made from elsewhere
  closed?: number; // the mode bits that must be off; 0o022 (nobody else writes it) when absent
  lossy?: boolean; // bytes that aren't UTF-8 are read as U+FFFD, not refused
}

// A link, a FIFO, a folder, another user's file, a mode others can write, or too many bytes is "bad", never "missing".
export function readOwnedText(path: string, r: ReadRules): FileText {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "bad", why: guardText.fileNotOpened };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: "bad", why: guardText.fileNotPlain };
    if (r.oneName && st.nlink !== 1) return { kind: "bad", why: guardText.fileManyNames };
    if (st.uid !== r.owner) return { kind: "bad", why: guardText.fileNotWriters };
    if ((st.mode & (r.closed ?? 0o022)) !== 0) return { kind: "bad", why: guardText.fileOthersWrite };
    if (st.size > r.max) return { kind: "bad", why: guardText.fileTooBig };
    const bytes = readUpTo(fd, r.max + 1);
    if (bytes.length > r.max) return { kind: "bad", why: guardText.fileTooBig };
    try {
      return { kind: "ok", text: new TextDecoder("utf-8", { fatal: !r.lossy }).decode(bytes) };
    } catch {
      return { kind: "bad", why: guardText.fileNotUtf8 };
    }
  } catch {
    return { kind: "bad", why: guardText.fileUnreadable };
  } finally {
    closeSync(fd);
  }
}

export function readUpTo(fd: number, n: number): Uint8Array {
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const k = readSync(fd, buf, got, n - got, got);
    if (k <= 0) break;
    got += k;
  }
  return buf.subarray(0, got);
}

export interface WriteRules {
  mode: number;
  owner?: number;
  chown?: (path: string, uid: number, gid: number) => void; // absent in tests, where files are the tester's
}

export const tempName = (path: string) => `${path}.new.${process.pid}.${randomBytes(8).toString("hex")}`;

// A link at either name is replaced, never followed.
export function writeOwnedText(path: string, text: string, w: WriteRules): void {
  const tmp = tempName(path);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, w.mode);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    w.chown?.(tmp, w.owner ?? 0, 0);
    chmodSync(tmp, w.mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  syncFolder(dirname(path));
}

// A key that could reach an object's prototype anywhere in the text refuses the whole text.
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export function safeParse(text: string): unknown {
  return JSON.parse(text, function (k, v) {
    if (BAD_KEYS.has(k)) throw new Error(guardText.lockKeyNotTaken(k));
    return v;
  });
}
export const badKey = (k: string) => BAD_KEYS.has(k);

// The guard's passes run beside each other, so each read, change and write of one file holds its lock.
// The key is the real folder and name, so every spelling of one file shares it. A change that asks for
// a lock while it holds one throws, so no change can wait for itself and no two can wait for each other.
const locks = new Map<string, Promise<unknown>>();
const held = new AsyncLocalStorage<{ key: string; released: boolean }>();
const lockKey = (path: string) => {
  const abs = resolve(path);
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
};
export async function withLock<T>(path: string, f: () => Promise<T> | T): Promise<T> {
  const key = lockKey(path);
  const mine = held.getStore();
  if (mine && !mine.released) throw new Error(guardText.lockOneAtATime(mine.key, key));
  const before = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const chain = before.then(() => gate);
  locks.set(key, chain);
  const token = { key, released: false };
  try {
    await before.catch(() => undefined);
    return await held.run(token, async () => await f());
  } finally {
    token.released = true;
    release();
    if (locks.get(key) === chain) locks.delete(key);
  }
}

// A temporary name left by a process that died mid-write, <file>.new.<pid>.<16 hex>, goes once that pid isn't live.
const TEMP = /\.new\.(\d+)\.[0-9a-f]{16}$/;
export function sweepTemps(dir: string, alive: (pid: number) => boolean): string[] {
  const gone: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return gone;
  }
  for (const n of names) {
    const m = TEMP.exec(n);
    if (!m || alive(Number(m[1]))) continue;
    try {
      const st = lstatSync(join(dir, n));
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      unlinkSync(join(dir, n));
      gone.push(n);
    } catch {}
  }
  return gone.sort();
}

// A file that is bad is never changed.
export async function updateOwnedJson<T, O>(path: string, r: ReadRules, parse: (v: unknown) => T | string, empty: () => T, change: (s: T) => Promise<{ state: T; out: O }> | { state: T; out: O }, w: WriteRules): Promise<O> {
  return withLock(path, async () => {
    const got = readOwnedJson(path, r, parse);
    if (got.kind === "bad") throw new Error(guardText.fileCantRead(path, got.why));
    const before = got.kind === "ok" ? got.value : empty();
    const { state, out } = await change(before);
    if (state !== before) writeOwnedText(path, `${JSON.stringify(state)}\n`, w);
    return out;
  });
}

export function syncFolder(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export type Read<T> = { kind: "missing" } | { kind: "ok"; value: T } | { kind: "bad"; why: string };
export function readOwnedJson<T>(path: string, r: ReadRules, parse: (v: unknown) => T | string): Read<T> {
  const f = readOwnedText(path, r);
  if (f.kind !== "ok") return f;
  let v: unknown;
  try {
    v = safeParse(f.text);
  } catch {
    return { kind: "bad", why: guardText.fileNotParsed };
  }
  const out = parse(v);
  return typeof out === "string" ? { kind: "bad", why: out } : { kind: "ok", value: out };
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const plain = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && /^[\x20-\x7e]*$/.test(v);
export const time = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
