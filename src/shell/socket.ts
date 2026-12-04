// The local socket under the user's home: the CLI (and later the app) talks to the background process here.
// Only the same user gets in: the socket sits in a 0700 folder, and each connection's peer credentials
// (getpeereid) must show this process's own uid, or it is closed unanswered. One JSON line in, JSON lines out.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

export const LINE_MAX = 512 * 1024;
export const SUN_PATH_MAX = 103; // sockaddr_un's sun_path on macOS, less its NUL

type Libc = { symbols: { getpeereid: (fd: number, uid: unknown, gid: unknown) => number } };
let libc: Libc | undefined;
// The uid at the other end of a connected Unix socket, or undefined if it can't be read.
export function peerUid(fd: number | undefined): number | undefined {
  if (typeof fd !== "number" || fd < 0) return undefined;
  libc ??= dlopen("/usr/lib/libSystem.B.dylib", { getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } }) as unknown as Libc;
  const uid = new Uint32Array(1);
  const gid = new Uint32Array(1);
  return libc.symbols.getpeereid(fd, ptr(uid), ptr(gid)) === 0 ? uid[0] : undefined;
}

export type Write = (v: unknown) => void;
// Answers a request; returns a function to call when the connection closes, for a stream (watch).
export type Handler = (req: Record<string, unknown>, write: Write, end: () => void) => Promise<(() => void) | void>;

interface Conn {
  buf: string;
  done?: () => void;
  closed: boolean;
}

export function listen(path: string, uid: number, handle: Handler, log: (l: string) => void) {
  if (path.length > SUN_PATH_MAX) throw new Error(`the socket path is longer than macOS allows (${path.length} > ${SUN_PATH_MAX}): ${path}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  if (existsSync(path)) rmSync(path);
  const server = Bun.listen<Conn>({
    unix: path,
    socket: {
      open(s) {
        s.data = { buf: "", closed: false };
        const who = peerUid((s as unknown as { fd?: number }).fd);
        if (who !== uid) {
          log(`refused a local connection from uid ${who ?? "unknown"}: taskbox answers only its own user`);
          s.end();
        }
      },
      data(s, chunk) {
        const c = s.data;
        c.buf += chunk.toString();
        if (c.buf.length > LINE_MAX) return void s.end();
        const nl = c.buf.indexOf("\n");
        if (nl < 0 || c.done) return;
        const line = c.buf.slice(0, nl);
        c.buf = "";
        const write: Write = (v) => {
          if (!c.closed) s.write(`${JSON.stringify(v)}\n`);
        };
        let req: Record<string, unknown>;
        try {
          req = JSON.parse(line) as Record<string, unknown>;
        } catch {
          write({ ok: false, why: "not JSON" });
          return void s.end();
        }
        c.done = () => {};
        handle(req, write, () => s.end())
          .then((d) => {
            if (d) c.done = d;
          })
          .catch((e) => {
            write({ ok: false, why: `bug: ${(e as Error).message}` });
            s.end();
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
    Bun.connect({
      unix: path,
      socket: {
        open(s) {
          opened = true;
          s.write(`${JSON.stringify(req)}\n`);
        },
        data(s, chunk) {
          buf += chunk.toString();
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

// One request, its first answer.
export async function ask(path: string, req: unknown): Promise<Record<string, unknown>> {
  let got: Record<string, unknown> | undefined;
  await request(path, req, (v) => {
    got = v;
    return false;
  });
  if (!got) throw new Error("taskbox closed the connection without answering");
  return got;
}
