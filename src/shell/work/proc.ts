// The one seam between the work executors and the machine: start a process, wait for it, read its lines.
// Tests give a fake; nothing here inherits the agent's environment, so each child gets only what it is given.
import { closeSync, openSync, writeSync } from "node:fs";
import { type Clock, realClock } from "../clock.ts";
import { KEPT_OUTPUT_MAX } from "../limits.ts";
import { say } from "../../copy/copy.ts";

export type Exit = { code: number } | { signal: string };
export const exitText = (e: Exit) => ("code" in e ? say("words.exit", { code: e.code }) : say("words.signal", { signal: e.signal }));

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
  // Bytes, not lines: stdout goes straight to this file (an archive of outputs). Past max bytes the child is
  // killed and the run says over.
  stdout?: { file: string; max?: number };
  // Each line as it comes, and which stream it came on.
  onLine?: (line: string, from: "out" | "err") => void;
  // Its own process group, so everything it starts can be ended with it.
  group?: boolean;
}

export interface RunOut {
  exit: Exit;
  ok: boolean;
  stdout: string; // the last KEPT_OUTPUT_MAX of it
  stderr: string;
  over?: true; // stdout went to a file and passed its max
}

export interface Procs extends Clock {
  start(o: StartOpts): Child;
  run(o: StartOpts & { timeoutMs?: number }): Promise<RunOut>;
}

const LINE_MAX = 64 * 1024;

// The last max bytes of a stream's lines: a guest that prints without end can't fill the agent's memory.
export class Kept {
  private all: string[] = [];
  private from = 0;
  private bytes = 0;
  constructor(private max = KEPT_OUTPUT_MAX) {}
  push(l: string): void {
    this.all.push(l);
    this.bytes += l.length + 1;
    while (this.bytes > this.max && this.from < this.all.length - 1) this.bytes -= this.all[this.from++]!.length + 1;
    if (this.from > 1024 && this.from * 2 > this.all.length) {
      this.all = this.all.slice(this.from);
      this.from = 0;
    }
  }
  text(): string {
    return this.all.slice(this.from).join("\n");
  }
}

// Bytes to fd until max: past it, over() is called once and the rest is read and dropped. true when it passed.
export async function copyCapped(s: ReadableStream<Uint8Array>, fd: number, max: number, over: () => void): Promise<boolean> {
  let n = 0;
  let passed = false;
  for await (const b of s) {
    if (passed) continue;
    if ((n += b.length) > max) {
      passed = true;
      over();
      continue;
    }
    writeSync(fd, b);
  }
  return passed;
}

// A stream's lines, a bare CR ending one too (Tart rewrites its progress line with one: pull.ts).
export async function lines(s: ReadableStream<Uint8Array>, onLine: (l: string) => void, keep?: Kept): Promise<void> {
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
  const start = (o: StartOpts, keep?: { out: Kept; err: Kept; over?: true }): Child => {
    if (process.env.TASKBOX_TEST === "1" && process.env.TASKBOX_REAL_TART !== "1" && process.env.TASKBOX_REAL_STORAGE !== "1") throw new Error("real processes were started inside a unit test"); // not copy: only a unit test sees it
    // Files go in and out by descriptor, closed here once the child has them.
    const inFd = typeof o.stdin === "object" ? openSync(o.stdin.file, "r") : undefined;
    const outFd = o.stdout ? openSync(o.stdout.file, "w", 0o600) : undefined;
    // With a max, stdout comes through here, counted; without, the child writes the file itself.
    const capped = o.stdout?.max !== undefined;
    let p;
    try {
      p = Bun.spawn(o.argv, {
        env: o.env,
        ...(o.cwd ? { cwd: o.cwd } : {}),
        stdin: o.stdin === undefined ? "ignore" : typeof o.stdin === "string" ? new Blob([o.stdin]) : inFd!,
        stdout: capped ? "pipe" : (outFd ?? "pipe"),
        stderr: "pipe",
        ...(o.group ? { detached: true } : {}),
      });
    } finally {
      if (inFd !== undefined) closeSync(inFd);
      if (outFd !== undefined && !capped) closeSync(outFd);
    }
    const kill = (signal: "TERM" | "KILL") => {
      try {
        if (o.group) process.kill(-p.pid, signal === "KILL" ? "SIGKILL" : "SIGTERM");
        else p.kill(signal === "KILL" ? 9 : 15);
      } catch {
        // Already gone.
      }
    };
    const on = o.onLine ?? (() => {});
    const reading: Promise<unknown>[] = [lines(p.stderr as ReadableStream<Uint8Array>, (l) => on(l, "err"), keep?.err)];
    if (!o.stdout) reading.push(lines(p.stdout as ReadableStream<Uint8Array>, (l) => on(l, "out"), keep?.out));
    else if (capped)
      reading.push(
        copyCapped(p.stdout as ReadableStream<Uint8Array>, outFd!, o.stdout.max!, () => {
          if (keep) keep.over = true;
          kill("KILL");
        }).finally(() => closeSync(outFd!)),
      );
    const exited = Promise.all([p.exited, ...reading]).then((): Exit => (p.signalCode ? { signal: String(p.signalCode).replace(/^SIG/, "") } : { code: p.exitCode ?? -1 }));
    return {
      pid: p.pid,
      exited,
      kill: (signal = "TERM") => kill(signal),
    };
  };
  return {
    ...clock,
    start: (o) => start(o),
    async run(o) {
      const keep: { out: Kept; err: Kept; over?: true } = { out: new Kept(), err: new Kept() };
      const c = start(o, keep);
      const cancel = o.timeoutMs ? clock.after(o.timeoutMs, () => c.kill("KILL")) : undefined;
      const exit = await c.exited;
      cancel?.();
      return { exit, ok: !keep.over && "code" in exit && exit.code === 0, stdout: keep.out.text(), stderr: keep.err.text(), ...(keep.over ? { over: true as const } : {}) };
    },
  };
}
