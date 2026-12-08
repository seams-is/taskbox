// The one seam between the work executors and the machine: start a process, wait for it, read its lines.
// Tests give a fake; nothing here inherits the agent's environment, so each child gets only what it is given.
import { closeSync, openSync } from "node:fs";
import { type Clock, realClock } from "../clock.ts";

export type Exit = { code: number } | { signal: string };
export const exitText = (e: Exit) => ("code" in e ? `exit ${e.code}` : `signal ${e.signal}`);

export interface Child {
  pid: number;
  exited: Promise<Exit>;
  // TERM asks; KILL ends it. With group, the whole process group gets the signal.
  kill(signal?: "TERM" | "KILL"): void;
}

export interface StartOpts {
  argv: string[];
  env: Record<string, string>;
  cwd?: string;
  // A string goes in as is; a file is streamed in. Either way stdin then closes.
  stdin?: string | { file: string };
  // Bytes, not lines: stdout goes straight to this file (an archive of outputs).
  stdout?: { file: string };
  // Each line as it comes, and which stream it came on.
  onLine?: (line: string, from: "out" | "err") => void;
  // Its own process group, so everything it starts can be ended with it.
  group?: boolean;
}

export interface RunOut {
  exit: Exit;
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface Procs extends Clock {
  start(o: StartOpts): Child;
  run(o: StartOpts & { timeoutMs?: number }): Promise<RunOut>;
}

const LINE_MAX = 64 * 1024;

// A stream's lines, a bare CR ending one too (Tart rewrites its progress line with one: pull.ts).
export async function lines(s: ReadableStream<Uint8Array>, onLine: (l: string) => void, keep?: string[]): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of s) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r(?!\n)/g, "\n");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, Math.min(i, LINE_MAX));
      onLine(l);
      keep?.push(l);
      buf = buf.slice(i + 1);
    }
    if (buf.length > LINE_MAX) buf = buf.slice(0, LINE_MAX);
  }
  if (buf) {
    onLine(buf);
    keep?.push(buf);
  }
}

export function realProcs(clock: Clock = realClock): Procs {
  const start = (o: StartOpts, keep?: { out: string[]; err: string[] }): Child => {
    if (process.env.TASKBOX_TEST === "1" && process.env.TASKBOX_REAL_TART !== "1") throw new Error("real processes were started inside a unit test");
    // Files go in and out by descriptor, closed here once the child has them.
    const inFd = typeof o.stdin === "object" ? openSync(o.stdin.file, "r") : undefined;
    const outFd = o.stdout ? openSync(o.stdout.file, "w", 0o600) : undefined;
    let p;
    try {
      p = Bun.spawn(o.argv, {
        env: o.env,
        ...(o.cwd ? { cwd: o.cwd } : {}),
        stdin: o.stdin === undefined ? "ignore" : typeof o.stdin === "string" ? new Blob([o.stdin]) : inFd!,
        stdout: outFd ?? "pipe",
        stderr: "pipe",
        ...(o.group ? { detached: true } : {}),
      });
    } finally {
      if (inFd !== undefined) closeSync(inFd);
      if (outFd !== undefined) closeSync(outFd);
    }
    const on = o.onLine ?? (() => {});
    const reading = [lines(p.stderr as ReadableStream<Uint8Array>, (l) => on(l, "err"), keep?.err)];
    if (!o.stdout) reading.push(lines(p.stdout as ReadableStream<Uint8Array>, (l) => on(l, "out"), keep?.out));
    const exited = Promise.all([p.exited, ...reading]).then((): Exit => (p.signalCode ? { signal: String(p.signalCode).replace(/^SIG/, "") } : { code: p.exitCode ?? -1 }));
    return {
      pid: p.pid,
      exited,
      kill(signal = "TERM") {
        try {
          if (o.group) process.kill(-p.pid, signal === "KILL" ? "SIGKILL" : "SIGTERM");
          else p.kill(signal === "KILL" ? 9 : 15);
        } catch {
          // Already gone.
        }
      },
    };
  };
  return {
    ...clock,
    start: (o) => start(o),
    async run(o) {
      const keep = { out: [] as string[], err: [] as string[] };
      const c = start(o, keep);
      const cancel = o.timeoutMs ? clock.after(o.timeoutMs, () => c.kill("KILL")) : undefined;
      const exit = await c.exited;
      cancel?.();
      return { exit, ok: "code" in exit && exit.code === 0, stdout: keep.out.join("\n"), stderr: keep.err.join("\n") };
    },
  };
}
