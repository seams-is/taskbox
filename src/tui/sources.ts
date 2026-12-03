// Where the live screen reads and acts: on the controller through forward.ts and dispatch, at a box through its own main.
import { join } from "node:path";
import { realClock } from "../clock.ts";
import { cleanLine } from "../envelope.ts";
import { redraws } from "../help.ts";
import { tui } from "../copy/index.ts";
import { SELF, startTui, type Source } from "./app.ts";
import { openTerm, type Tty } from "./term.ts";
import type { Read } from "./view.ts";

// Bare taskbox at a terminal that redraws, with a person on both ends.
export const opens = (argv: readonly string[], p: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean }; env: Record<string, string | undefined> } = { stdin: process.stdin, stdout: process.stdout, env: process.env }) => argv.length === 0 && p.stdin.isTTY === true && redraws(p.stdout.isTTY, p.env.TERM);

const realTty = (): Tty => ({ stdin: process.stdin, stdout: process.stdout, env: process.env, on: (e, f) => process.on(e, f), exit: (c) => process.exit(c) });

export async function run(src: Source, p: Tty = realTty()): Promise<number> {
  const term = openTerm(p);
  try {
    return await startTui(src, term, realClock).done;
  } finally {
    term.close();
  }
}

// Raw keys as the old screen reads them, from data events, so ending it leaves stdin open for this screen.
function dataKeys(stdin: NodeJS.ReadStream): AsyncIterator<string> & { off(): void } {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  const data = (b: Buffer | string) => (queue.push(String(b)), wake?.());
  stdin.setRawMode?.(true);
  stdin.on("data", data);
  stdin.resume();
  const off = () => (stdin.off("data", data), stdin.setRawMode?.(false), stdin.pause());
  return {
    off,
    async next() {
      while (!queue.length) await new Promise<void>((r) => (wake = r));
      return { done: false, value: queue.shift()! };
    },
    async return() {
      off();
      return { done: true, value: undefined };
    },
  };
}

// One envelope from the box's answer, read as the screen needs it.
type Env = { exit?: number; result?: Record<string, unknown> | null; lines?: string[]; error?: { message?: string; fix?: string | null } | null };
export const readOf = (e: Env | undefined): Read => (e ? { ok: e.exit === 0, result: e.result ?? null, lines: (e.lines ?? []).map(cleanLine), fix: e.error?.fix ?? null } : { ok: false, result: null, lines: [] });

export async function controllerTui(d: import("../controller/update.ts").UpdateDeps & Partial<import("../controller/main.ts").More>): Promise<number> {
  const { readConfig } = await import("../controller/home.ts");
  const { answers, readLine } = await import("../controller/forward.ts");
  const { isStop } = await import("../controller/reach.ts");
  const { dispatch } = await import("../controller/main.ts");
  const { ownerScreen } = await import("../controller/screen.ts");
  const { screenDraw } = await import("../help.ts");
  // Reads never print or ask: their words would land on the screen.
  const quiet = { ...d, out: () => {}, ask: async () => "" };
  const io = { out: (l: string) => console.log(l), err: (l: string) => console.error(l), draw: screenDraw(true, (l) => console.log(l)) };
  const { selfName } = await import("../controller/tailscale.ts");
  const { tsDeps } = await import("../controller/reach.ts");
  const self = (await selfName(tsDeps(d)).catch(() => undefined)) ?? tui.thisMac;
  // This Mac's own commands take no --box.
  const argvOf = (name: string, argv: string[]) => (name === SELF ? argv : [...argv, "--box", name]);
  return run({
    where: "controller",
    self,
    version: () => d.version,
    machines: () => {
      const c = readConfig(d.home);
      return c.ok ? c.config.boxes.map((b) => b.name) : [];
    },
    async read(name, argv) {
      if (name === SELF) return selfRead(d, argv);
      const a = readLine(quiet, [...argv, "--box", name]);
      if ("shown" in a) return { ok: false, result: null, lines: a.shown.lines };
      const list = await answers(quiet, a);
      if (isStop(list)) return { ok: false, offline: true, result: null, lines: [list.stop], fix: list.next };
      const o = list[0];
      if (o?.stop) return { ok: false, offline: true, result: null, lines: [o.stop.stop], fix: o.stop.next };
      return readOf(o?.envelopes?.at(-1));
    },
    act: (name, argv) => dispatch(d, argvOf(name, argv), io),
    // No question can reach the screen: a read's quiet deps answer none.
    run: async (name, argv, line) => ({ code: await dispatch(quiet, argvOf(name, argv), { out: line, err: line, draw: (ls) => ls.forEach(line) }) }),
    workspaces: async () => {
      const keys = dataKeys(process.stdin);
      try {
        return await ownerScreen(d, { ...io, keys });
      } finally {
        keys.off();
      }
    },
  });
}

// The box's name as the tailnet knows it: taskbox's tailscaled says it to root and the service account; anyone
// else reads the name taskbox gives it there. Then the Mac's ComputerName. Never the DNS host name, which macOS
// can take from the network.
type Runs = { run(cmd: string, args: string[], o?: { timeoutMs?: number }): Promise<{ code: number; stdout: string }> };
const label = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(v) ? v.split(".")[0]!.toLowerCase() : undefined);
export async function boxNameOf(sys: Runs, root = "/"): Promise<string> {
  try {
    const { boxNames, loadConfig, paths } = await import("../config.ts");
    const p = paths(root, boxNames(join(root, "opt/taskbox/app")));
    const r = await sys.run(p.tailscale, [`--socket=${p.tailscaleSocket}`, "status", "--json"], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
    let self: unknown;
    try {
      self = r.code === 0 ? (JSON.parse(r.stdout) as { Self?: { DNSName?: unknown } }).Self?.DNSName : undefined;
    } catch {}
    const named = label(self) ?? label(loadConfig(p.app, p.boxSettings).runnerNamePrefix);
    if (named) return named;
  } catch {}
  const c = await sys.run("/usr/sbin/scutil", ["--get", "ComputerName"], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  const computer = c.code === 0 ? cleanLine(c.stdout.trim()).slice(0, 63) : "";
  return computer || tui.thisBox;
}

// This Mac's own state, read as a box's answers are: its release and the newest out, its own check, its events.
// It offers no jobs yet.
export async function selfRead(d: import("../controller/update.ts").UpdateDeps, argv: string[]): Promise<Read> {
  const ok = (result: Record<string, unknown>, lines: string[] = []): Read => ({ ok: true, result, lines });
  const bare = (v: string) => v.replace(/^v/, "");
  if (argv[0] === "status") return ok({ release: bare(d.version), jobs: [] }, [tui.offersNoJobs]);
  if (argv[0] === "op") return ok({ ops: [] });
  if (argv[0] === "release") {
    const { latestRelease } = await import("../controller/update.ts");
    const r = await latestRelease(d).catch(() => undefined);
    const own = bare(r?.own ?? d.version);
    const latest = r ? bare(r.latest) : own;
    return ok({ releases: [{ version: own, installed: true, bad: false }, ...(latest !== own ? [{ version: latest, installed: false, bad: false }] : [])] });
  }
  if (argv[0] === "check") {
    const { controllerChecks } = await import("../controller/check.ts");
    const r = await controllerChecks(d);
    return ok({ checks: r.lines.map((l) => ({ name: l.name, status: l.ok ? "OK" : "FAIL", detail: l.detail, ...(l.fix ? { fix: l.fix } : {}) })) });
  }
  if (argv[0] === "self" && argv[1] === "events") {
    const { eventLine, readEvents } = await import("../controller/events.ts");
    return ok({}, readEvents(d.home, d.now() - 7 * 24 * 3600_000).slice(-20).map(eventLine));
  }
  return { ok: false, result: null, lines: [] };
}

// At a box: each read is the box's own command with --json, run in this process, its lines caught. Nothing it
// runs may ask at a terminal under the screen: tty refuses, and says so.
export type BoxIo = { say(l: string): void; err(l: string): void; ask(p: string): Promise<string>; terminal(): boolean; tty?(argv: string[]): number };
export type BoxMain = (argv: string[], io?: BoxIo) => Promise<number>;
export async function boxTui(main: BoxMain, nameOf: () => Promise<string>): Promise<number> {
  const name = await nameOf();
  let version = "";
  const quiet = (say: (l: string) => void, err: (l: string) => void, asked: { prompt?: boolean }): BoxIo => ({ say, err, ask: async () => "", terminal: () => false, tty: () => ((asked.prompt = true), 1) });
  return run({
    where: "box",
    version: () => version,
    machines: () => [name],
    async read(_name, argv) {
      const said: string[] = [];
      await main([...argv, "--json"], quiet((l) => said.push(l), () => {}, {}));
      let e: Env | undefined;
      try {
        e = JSON.parse(said.findLast((l) => l.startsWith("{")) ?? "") as Env;
      } catch {}
      const r = readOf(e);
      const v = r.result?.release;
      if (argv[0] === "status" && typeof v === "string") version = `v${v}`;
      return e ? r : { ok: false, result: null, lines: [tui.unknown] };
    },
    act: (_name, argv) => main(argv),
    async run(_name, argv, line) {
      const asked: { prompt?: boolean } = {};
      const code = await main(argv, quiet(line, line, asked));
      return { code, ...(asked.prompt ? { prompt: true } : {}) };
    },
  });
}
