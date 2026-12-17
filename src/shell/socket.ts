// The local socket under the user's home: the CLI (and later the app) talks to the background process here.
// Only the same user gets in: the socket sits in a 0700 folder, and each connection's peer credentials
// (getpeereid) must show this process's own uid, or it is closed unanswered. A request only Taskbox.app sends
// (Gate) is taken only from Taskbox.app, by the code signature of the process that connected (its audit
// token, read as it connects: security.ts). One JSON line in, JSON lines out; an upload's bytes follow its line (take).
import type { Log } from "./diagnose.ts";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, createReadStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { say } from "../copy/copy.ts";

export const LINE_MAX = 512 * 1024;
// Answers waiting for the socket to take them. A watcher that stops reading past this is dropped.
export const OUTBOX_MAX = 64 * 1024 ** 2;
// The connection closed before a whole answer line came: taskbox answered, but not all of it.
export const CUT_OFF = say("socket.cut-off");

// Bun's write() takes only what the socket's buffer holds (8 KiB for a local socket on macOS) and returns
// how much: the rest waits here and goes on drain, and end() waits for it. Written once and closed at once,
// a long answer was cut off at 8 KiB.
interface Out {
  out: Buffer[];
  queued: number;
  ending?: boolean;
}
type Sock = { write(b: Uint8Array): number; end(): void };
function flush(s: Sock, o: Out): void {
  while (o.out.length) {
    const b = o.out[0]!;
    const n = Math.max(0, s.write(b));
    o.queued -= n;
    if (n < b.length) return void (o.out[0] = b.subarray(n));
    o.out.shift();
  }
  if (o.ending) s.end();
}
function queue(s: Sock, o: Out, text: string): void {
  if (o.ending) return;
  const b = Buffer.from(text);
  o.out.push(b);
  o.queued += b.length;
  if (o.queued > OUTBOX_MAX) {
    o.out = [];
    o.ending = true;
    return s.end();
  }
  if (o.out.length === 1) flush(s, o);
}
function finish(s: Sock, o: Out): void {
  o.ending = true;
  flush(s, o);
}

// Nothing listens on the socket: taskbox isn't running here. Anything else (an answer cut off) is a bug.
export function notAnswering(e: unknown): boolean {
  const code = (e as { code?: unknown } | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}
export const SUN_PATH_MAX = 103; // sockaddr_un's sun_path on macOS, less its NUL

type Libc = { symbols: { getpeereid: (fd: number, uid: unknown, gid: unknown) => number; getsockopt: (fd: number, level: number, name: number, value: unknown, len: unknown) => number } };
let libc: Libc | undefined;
const sys = () =>
  (libc ??= dlopen("/usr/lib/libSystem.B.dylib", {
    getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  }) as unknown as Libc);
// The uid at the other end of a connected Unix socket, or undefined if it can't be read.
export function peerUid(fd: number | undefined): number | undefined {
  if (typeof fd !== "number" || fd < 0) return undefined;
  const uid = new Uint32Array(1);
  const gid = new Uint32Array(1);
  return sys().symbols.getpeereid(fd, ptr(uid), ptr(gid)) === 0 ? uid[0] : undefined;
}

// The audit token of the process at the other end, as the kernel kept it when it connected (getsockopt SOL_LOCAL
// LOCAL_PEERTOKEN): 32 bytes, or undefined if it can't be read. It names that process as it was then: one that has
// since exec'd another program no longer matches it.
const SOL_LOCAL = 0;
const LOCAL_PEERTOKEN = 6;
export function peerToken(fd: number | undefined): Uint8Array | undefined {
  if (typeof fd !== "number" || fd < 0) return undefined;
  const token = new Uint8Array(32);
  const len = new Uint32Array([token.length]);
  return sys().symbols.getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, ptr(token), ptr(len)) === 0 && len[0] === token.length ? token : undefined;
}

// The pid of the process at the other end, as the kernel kept it when it connected (getsockopt SOL_LOCAL
// LOCAL_PEERPID, sys/un.h), or undefined if it can't be read.
const LOCAL_PEERPID = 2;
export function peerPid(fd: number | undefined): number | undefined {
  if (typeof fd !== "number" || fd < 0) return undefined;
  const pid = new Int32Array(1);
  const len = new Uint32Array([4]);
  return sys().symbols.getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, ptr(pid), ptr(len)) === 0 && len[0] === 4 && pid[0]! > 0 ? pid[0] : undefined;
}

// The requests only Taskbox.app sends (needs), and who may send them: check says why the process that connected,
// by its audit token, isn't Taskbox.app, or undefined when it is (security.ts callerCheck).
export interface Gate {
  needs(req: Record<string, unknown>): boolean;
  check(token: Uint8Array | undefined): string | undefined;
}

export type Write = (v: unknown) => void;
// Answers a request; returns a function to call when the connection closes, for a stream (watch). take, called
// before the handler's first await, gets every byte after the request's line, as it comes: an upload.
// peer: the process that connected: its pid, and whether it is Taskbox.app (the Gate's check, run once a
// connection), and whether it has gone. None where nothing listens with a Gate (tests calling a handler directly).
export interface Peer {
  pid?: number;
  app(): boolean;
  closed?(): boolean; // the caller went away: a request that waits stops there
}
export type Handler = (req: Record<string, unknown>, write: Write, end: () => void, take: (sink: (b: Uint8Array) => void) => void, peer?: Peer) => Promise<(() => void) | void>;

interface Conn extends Out {
  token?: Uint8Array;
  pid?: number;
  caller?: string | null; // why the caller isn't Taskbox.app, once checked; null: it is
  buf?: Buffer;
  sink?: (b: Uint8Array) => void;
  done?: () => void;
  closed: boolean;
}

export function listen(path: string, uid: number, handle: Handler, log: Log, gate?: Gate) {
  if (path.length > SUN_PATH_MAX) throw new Error(say("socket.path-long", { length: path.length, max: SUN_PATH_MAX, path }));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  if (existsSync(path)) rmSync(path);
  const server = Bun.listen<Conn>({
    unix: path,
    socket: {
      open(s) {
        s.data = { closed: false, out: [], queued: 0 };
        const fd = (s as unknown as { fd?: number }).fd;
        const who = peerUid(fd);
        if (who !== uid) {
          log(say("socket.other-user", { uid: who ?? "unknown" }), "warn");
          return void s.end();
        }
        if (gate) (s.data.token = peerToken(fd)), (s.data.pid = peerPid(fd));
      },
      drain(s) {
        flush(s, s.data);
      },
      data(s, chunk) {
        const c = s.data;
        // The sink writes each chunk before the next is read, so a fast sender waits on the socket, not in memory.
        if (c.sink) return c.sink(chunk);
        if (c.done) return;
        c.buf = c.buf ? Buffer.concat([c.buf, chunk]) : Buffer.from(chunk);
        const nl = c.buf.indexOf(10);
        if (nl < 0) return void (c.buf.length > LINE_MAX && s.end());
        const line = c.buf.subarray(0, nl).toString("utf8");
        const rest = c.buf.subarray(nl + 1);
        c.buf = undefined;
        const write: Write = (v) => {
          if (!c.closed) queue(s, c, `${JSON.stringify(v)}\n`);
        };
        const end = () => finish(s, c);
        let req: Record<string, unknown>;
        try {
          req = JSON.parse(line) as Record<string, unknown>;
        } catch {
          write({ ok: false, why: say("socket.not-json") });
          return end();
        }
        c.done = () => {};
        // Checked once a connection; a check that fails to run refuses, as one that says no does.
        const caller = (): string | null => {
          if (c.caller === undefined) {
            try {
              c.caller = gate!.check(c.token) ?? null;
            } catch (e) {
              c.caller = (e as Error).message;
            }
          }
          return c.caller;
        };
        if (gate?.needs(req)) {
          const why = caller();
          if (why !== null) {
            log(say("socket.not-taskbox-log", { op: String(req.op), why }), "warn");
            write({ ok: false, why: say("socket.not-taskbox", { why }) });
            return end();
          }
        }
        const take = (sink: (b: Uint8Array) => void) => {
          c.sink = sink;
          if (rest.length) sink(rest);
        };
        const peer: Peer | undefined = gate ? { ...(c.pid ? { pid: c.pid } : {}), app: () => caller() === null, closed: () => c.closed } : undefined;
        handle(req, write, end, take, peer)
          .then((d) => {
            if (d) c.done = d;
          })
          .catch((e) => {
            write({ ok: false, why: say("log.bug-plain", { why: (e as Error).message }) });
            end();
          });
      },
      close(s) {
        s.data.closed = true;
        s.data.done?.();
      },
    },
  });
  chmodSync(path, 0o600);
  return server;
}

// One request; every answer line goes to onLine until the agent ends the connection or onLine says stop.
export function request(path: string, req: unknown, onLine: (v: Record<string, unknown>) => boolean | void): Promise<void> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let opened = false;
    const text = new StringDecoder("utf8");
    const o: Out = { out: [], queued: 0 };
    Bun.connect({
      unix: path,
      socket: {
        open(s) {
          opened = true;
          queue(s, o, `${JSON.stringify(req)}\n`);
        },
        drain(s) {
          flush(s, o);
        },
        data(s, chunk) {
          buf += text.write(chunk);
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (onLine(JSON.parse(line) as Record<string, unknown>) === false) return void s.end();
          }
        },
        close: () => resolve(),
        error: (_s, e) => reject(e),
        connectError: (_s, e) => reject(e),
      },
    }).catch((e) => (opened ? resolve() : reject(e)));
  });
}

// One request with a file's bytes after it, read as a stream; the first answer. The answer can come before the
// last byte goes (a refused upload: too big, a wrong hash), and the agent may close then: Bun's socket takes
// the writes that come after as zero bytes, where node:net would throw EPIPE out of the file's stream.
export function send(path: string, req: unknown, file: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let done = false;
    let closed = false;
    let drained: (() => void) | undefined;
    const text = new StringDecoder("utf8");
    const pump = async (s: { write(b: Uint8Array): number }) => {
      // Waits on drain for what the socket didn't take; false once it has closed.
      const put = async (b: Uint8Array) => {
        while (b.length && !closed) {
          b = b.subarray(Math.max(0, s.write(b)));
          if (b.length) await new Promise<void>((r) => (drained = r));
        }
        return !closed;
      };
      if (!(await put(Buffer.from(`${JSON.stringify(req)}\n`)))) return;
      for await (const b of createReadStream(file) as AsyncIterable<Buffer>) if (!(await put(b))) return;
    };
    Bun.connect({
      unix: path,
      socket: {
        open(s) {
          pump(s).catch((e) => {
            done = true;
            s.end();
            reject(e);
          });
        },
        drain() {
          drained?.();
        },
        data(s, chunk) {
          buf += text.write(chunk);
          const nl = buf.indexOf("\n");
          if (nl < 0 || done) return;
          done = true;
          s.end();
          resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        },
        close() {
          closed = true;
          drained?.();
          if (!done) reject(new Error(CUT_OFF));
        },
        error: (_s, e) => void (!done && reject(e)),
        connectError: (_s, e) => reject(e),
      },
    }).catch(reject);
  });
}

// One request, its first answer.
export async function ask(path: string, req: unknown): Promise<Record<string, unknown>> {
  let got: Record<string, unknown> | undefined;
  await request(path, req, (v) => {
    got = v;
    return false;
  });
  if (!got) throw new Error(CUT_OFF);
  return got;
}
