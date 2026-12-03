// This process's one reader of the terminal: the answers to questions and the raw keys of a screen. A child that
// reads the terminal (sudo, fdesetup, ssh -t, ssh-keygen's PIN) gets it whole through hand(): the reader lets go
// first, so no keystroke is split between the two, and takes it back after.
import { createInterface, type Interface } from "node:readline";

export interface Stdin {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(on: boolean): unknown;
  on(e: "data", f: (b: Buffer | string) => void): unknown;
  off(e: "data", f: (b: Buffer | string) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}

export interface Terminal {
  // One line. Once input has ended, each question gets "", which every caller reads as no.
  ask(prompt: string): Promise<string>;
  // Raw keys, one chunk at a time.
  keys(): AsyncIterator<string>;
  hand<T>(child: () => Promise<T>): Promise<T>;
  handSync<T>(child: () => T): T;
}

export function terminal(stdin: Stdin = process.stdin, write: (s: string) => void = (s) => void process.stdout.write(s)): Terminal {
  // Lines read from a pipe are kept between questions; at a terminal the reader lets go after each one.
  let rl: Interface | undefined;
  let lines: AsyncIterator<string> | undefined;
  let ended = false;
  let raw: ((b: Buffer | string) => void) | undefined;
  const closeLines = () => {
    rl?.close();
    rl = lines = undefined;
  };
  const release = (): (() => void) => {
    closeLines();
    const keys = raw;
    if (keys) stdin.off("data", keys);
    const wasRaw = stdin.isRaw === true;
    if (stdin.isTTY) stdin.setRawMode?.(false);
    stdin.pause();
    return () => {
      if (wasRaw && stdin.isTTY) stdin.setRawMode?.(true);
      if (keys && raw === keys) {
        stdin.on("data", keys);
        stdin.resume();
      }
    };
  };
  return {
    async ask(prompt) {
      write(prompt);
      if (ended) return (write("\n"), "");
      if (!lines) {
        rl = createInterface({ input: stdin as unknown as NodeJS.ReadableStream, terminal: false });
        lines = rl[Symbol.asyncIterator]();
      }
      const next = await lines.next();
      if (next.done) {
        ended = true;
        closeLines();
        write("\n");
        return "";
      }
      if (stdin.isTTY) (closeLines(), stdin.pause());
      return next.value;
    },
    keys() {
      const queue: string[] = [];
      let wake: (() => void) | undefined;
      const data = (b: Buffer | string) => (queue.push(String(b)), wake?.());
      raw = data;
      stdin.setRawMode?.(true);
      stdin.on("data", data);
      stdin.resume();
      const off = () => {
        if (raw !== data) return;
        raw = undefined;
        stdin.off("data", data);
        stdin.setRawMode?.(false);
        stdin.pause();
      };
      return {
        async next() {
          while (!queue.length) await new Promise<void>((r) => (wake = r));
          return { done: false, value: queue.shift()! };
        },
        async return() {
          off();
          return { done: true, value: undefined };
        },
      };
    },
    async hand(child) {
      const back = release();
      try {
        return await child();
      } finally {
        back();
      }
    },
    handSync(child) {
      const back = release();
      try {
        return child();
      } finally {
        back();
      }
    },
  };
}

let own: Terminal | undefined;
// The process's own terminal, made once.
export const processTerminal = (): Terminal => (own ??= terminal());
