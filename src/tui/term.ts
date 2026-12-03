// The terminal under the live screen: a frame is styled text cut to the width, written once; keys come in raw.
import { colours, type Line, paint } from "../ui/print.ts";

export { colours, type Line, paint, plain, type Seg, type Tone } from "../ui/print.ts";

// The whole frame in one write: home, each line cleared to its end, then the rest of the screen cleared.
export function frameText(lines: Line[], width: number, height: number, colour: boolean): string {
  return `\x1b[H${lines.slice(0, height).map((l) => `${paint(l, width, colour)}\x1b[K`).join("\r\n")}\x1b[J`;
}

// One chunk of raw input can hold several keys: arrows are three bytes.
export function keysOf(chunk: string): string[] {
  const out: string[] = [];
  for (const m of chunk.matchAll(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|[\s\S]/gu)) {
    const k = m[0];
    out.push(k === "\x1b[A" || k === "\x1bOA" ? "up" : k === "\x1b[B" || k === "\x1bOB" ? "down" : k === "\r" || k === "\n" ? "enter" : k === "\x03" ? "ctrl-c" : k === "\x1b" ? "esc" : k);
  }
  return out;
}

export interface Term {
  width(): number;
  height(): number;
  colour: boolean;
  draw(lines: Line[]): void;
  onKey(f: (k: string) => void): void;
  onResize(f: () => void): void;
  // Leaves the screen for the plain terminal while run runs, then waits for a key and comes back.
  suspend<T>(run: () => Promise<T>, before: string, back: string): Promise<T>;
  close(): void;
}

export interface Tty {
  stdin: { isTTY?: boolean; setRawMode?(on: boolean): unknown; on(e: "data", f: (b: Buffer | string) => void): unknown; off(e: "data", f: (b: Buffer | string) => void): unknown; resume(): unknown; pause(): unknown };
  stdout: { columns?: number; rows?: number; write(s: string): unknown; on(e: "resize", f: () => void): unknown };
  env: Record<string, string | undefined>;
  on(e: string, f: (...a: unknown[]) => void): unknown;
  exit(code: number): never;
}

const ENTER = "\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J";
const LEAVE = "\x1b[0m\x1b[?25h\x1b[?1049l";

// The alternate screen with the cursor hidden. Every way out puts the terminal back: close, exit, a signal, an error.
export function openTerm(p: Tty): Term {
  let key: (k: string) => void = () => {};
  let on = false;
  const raw = (v: boolean) => p.stdin.setRawMode?.(v);
  const data = (b: Buffer | string) => keysOf(String(b)).forEach((k) => key(k));
  const enter = () => {
    if (on) return;
    on = true;
    raw(true);
    p.stdout.write(ENTER);
    p.stdin.on("data", data);
    p.stdin.resume();
  };
  const leave = () => {
    if (!on) return;
    on = false;
    p.stdin.off("data", data);
    raw(false);
    p.stdout.write(LEAVE);
  };
  p.on("exit", leave);
  // While a command runs in the plain terminal, Ctrl-C is that command's.
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) p.on(s, () => on && (leave(), p.exit(130)));
  p.on("uncaughtException", (e) => {
    leave();
    console.error(e);
    p.exit(1);
  });
  enter();
  return {
    width: () => p.stdout.columns || 80,
    height: () => p.stdout.rows || 24,
    colour: colours(p.env),
    draw: (lines) => void p.stdout.write(frameText(lines, p.stdout.columns || 80, p.stdout.rows || 24, colours(p.env))),
    onKey: (f) => void (key = f),
    onResize: (f) => void p.stdout.on("resize", f),
    async suspend(run, before, back) {
      leave();
      p.stdin.pause();
      p.stdout.write(`${before}\n`);
      try {
        return await run();
      } finally {
        p.stdout.write(`\n${back}`);
        raw(true);
        p.stdin.resume();
        await new Promise<void>((done) => {
          const once = () => (p.stdin.off("data", once), done());
          p.stdin.on("data", once);
        });
        enter();
      }
    },
    close: () => (leave(), p.stdin.pause()),
  };
}
