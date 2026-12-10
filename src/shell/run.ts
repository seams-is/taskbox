// Runs other programs by full path with an empty environment plus a fixed PATH and TERM, so nothing from the caller's environment reaches them
// (no ssh agent, password helper, display, security-key helper, TS_ setting). No input unless given whole. Output is capped and every run has a time limit.
import { realClock } from "./clock.ts";
import { say } from "../copy/copy.ts";

export const ENV: Readonly<Record<string, string>> = Object.freeze({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb" });

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  tooBig: boolean;
}

export interface RunOptions {
  limitMs: number;
  maxBytes: number;
  stdin?: Uint8Array;
  // ssh-keygen's security key provider and askpass, HOME, and gh's token and config folder. Anything else is refused.
  env?: Partial<Record<(typeof EXTRA)[number], string>>;
  cwd?: string;
  onLine?: (line: string) => void;
}

export const STREAM_LINE_MAX = 1_100_000;

export const EXTRA = ["SSH_SK_PROVIDER", "HOME", "GH_TOKEN", "GH_CONFIG_DIR", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE"] as const;

export type Runner = (argv: string[], o: RunOptions) => Promise<RunResult>;

// Reads a child's output up to max bytes (over() is called past it), or line by line to onLine.
export async function readCapped(s: ReadableStream<Uint8Array>, max: number | undefined, over: () => void, onLine?: (line: string) => void, lineMax = Infinity): Promise<{ text: string; over: boolean }> {
  if (max === undefined && !onLine) return { text: await new Response(s).text(), over: false };
  const parts: Uint8Array[] = [];
  let held = 0;
  const reader = s.getReader();
  const dec = new TextDecoder();
  let part = "";
  let dropping = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (onLine) {
      const lines = (part + dec.decode(value, { stream: true })).split("\n");
      part = lines.pop() ?? "";
      for (const l of lines) {
        if (!dropping) onLine(l);
        dropping = false;
      }
      if (part.length > lineMax) {
        part = "";
        dropping = true;
      }
      continue;
    }
    if (max !== undefined && held + value.length > max) {
      parts.push(value.subarray(0, max - held));
      over();
      void reader.cancel().catch(() => {});
      return { text: new TextDecoder().decode(Buffer.concat(parts)), over: true };
    }
    parts.push(value);
    held += value.length;
  }
  if (onLine && part && !dropping) onLine(part);
  return { text: new TextDecoder().decode(Buffer.concat(parts)), over: false };
}

export const realRun: Runner = async (argv, o) => {
  if (!argv[0]?.startsWith("/")) throw new Error(say("run.full-path"));
  for (const k of Object.keys(o.env ?? {})) if (!(EXTRA as readonly string[]).includes(k)) throw new Error(say("run.setting"));
  const p = Bun.spawn(argv, { stdin: o.stdin ? new Blob([o.stdin]) : "ignore", stdout: "pipe", stderr: "pipe", env: { ...ENV, ...o.env }, ...(o.cwd ? { cwd: o.cwd } : {}) });
  let timedOut = false;
  let tooBig = false;
  const kill = () => {
    try {
      p.kill("SIGKILL");
    } catch {}
  };
  const stopTimer = o.limitMs
    ? realClock.after(o.limitMs, () => {
        timedOut = true;
        kill();
      })
    : () => {};
  let stopLate: (() => void) | undefined;
  const hardStop = new Promise<"late">((r) => {
    if (o.limitMs) stopLate = realClock.after(o.limitMs + 2_000, () => r("late"));
  });
  try {
    const out = Promise.all([
      readCapped(
        p.stdout,
        o.maxBytes,
        () => {
          tooBig = true;
          kill();
        },
        o.onLine,
        STREAM_LINE_MAX,
      ).then((r) => r.text),
      readCapped(p.stderr, 64_000, () => {}).then((r) => r.text),
      p.exited,
    ]);
    const r = await Promise.race([out, hardStop]);
    if (r === "late") {
      kill();
      return { code: null, stdout: "", stderr: "", timedOut: true, tooBig };
    }
    const [stdout, stderr, code] = r;
    return { code: timedOut || tooBig ? null : code, stdout, stderr, timedOut, tooBig };
  } finally {
    stopTimer();
    stopLate?.();
  }
};
