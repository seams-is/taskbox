// Where the live screen reads and acts: on the controller through forward.ts and dispatch, at a box through its own main.
import { join } from "node:path";
import { realClock } from "../clock.ts";
import { cleanLine } from "../envelope.ts";
import { tag } from "../peers.ts";
import { redraws } from "../help.ts";
import { status as words, tui } from "../copy/index.ts";
import { paint, printer } from "../ui/print.ts";
import { SELF, startTui, type Source, WAIT_MS } from "./app.ts";
import { openTerm, type Tty } from "./term.ts";
import { type Kind, type Machine, type Read, READS, snapshot } from "./view.ts";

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

type ControllerDeps = import("../controller/update.ts").UpdateDeps & Partial<import("../controller/main.ts").More>;
export async function controllerTui(d: ControllerDeps): Promise<number> {
  return run(await controllerSource(d));
}

// The controller's machines: this Mac first, then each paired box, read through forward.ts.
export async function controllerSource(d: ControllerDeps): Promise<Source> {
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
  return {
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
  };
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
  return run(boxSource(main, await nameOf()));
}

// This box alone, each read its own command with --json.
export function boxSource(main: BoxMain, name: string): Source {
  let version = "";
  const quiet = (say: (l: string) => void, err: (l: string) => void, asked: { prompt?: boolean }): BoxIo => ({ say, err, ask: async () => "", terminal: () => false, tty: () => ((asked.prompt = true), 1) });
  return {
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
      if (argv[0] === "status" && typeof v === "string") version = tag(v);
      return e ? r : { ok: false, result: null, lines: [tui.unknown] };
    },
    act: (_name, argv) => main(argv),
    async run(_name, argv, line) {
      const asked: { prompt?: boolean } = {};
      const code = await main(argv, quiet(line, line, asked));
      return { code, ...(asked.prompt ? { prompt: true } : {}) };
    },
  };
}

// taskbox status: every machine, or the one named, read once and printed as the live screen shows it. Exit 1
// when a machine gave no status, 2 for a name no machine has. With draw, it reads again every everyMs and
// redraws: the status and the guard's last check each round, the releases every tenth.
export interface Printing {
  only?: string;
  colour: boolean;
  say(l: string): void;
  now(): number;
  draw?: { lines(ls: string[]): void; footer: string; everyMs: number; sleep(ms: number): Promise<void>; rounds?: number };
}
// status never runs a box's checks: it reads the guard's last full check. This Mac's own checks are quick.
const PRINT_READS: Record<Kind, string[]> = { ...READS, checks: ["check", "--cached"] };
// A release list asks GitHub, so status waits for it only briefly, and leaves the version's freshness out when late.
const PRINT_WAIT_MS: Record<Kind, number> = { ...WAIT_MS, releases: 2_000, checks: 5_000, ops: 5_000 };

export async function printStatus(src: Source, o: Printing): Promise<number> {
  let machines: Machine[] = [...(src.self !== undefined ? [{ name: src.self, self: true }] : []), ...src.machines().map((name) => ({ name }))].map((m) => ({ ...m, got: {}, busy: new Set<Kind>(), at: {} }));
  if (o.only !== undefined) {
    const named = machines.filter((m) => m.name.toLowerCase() === o.only!.toLowerCase());
    if (!named.length) {
      o.say(words.noMachineNamed(o.only, machines.map((m) => m.name).join(", ")));
      return 2;
    }
    machines = named;
  }
  const read = async (m: Machine, kind: Kind) => {
    let stop = () => {};
    const ms = PRINT_WAIT_MS[kind];
    const late = new Promise<Read>((r) => (stop = realClock.after(ms, () => r({ ok: false, offline: true, result: null, lines: [tui.noAnswer(Math.round(ms / 1000))] }))));
    const r = await Promise.race([src.read(m.self ? SELF : m.name, PRINT_READS[kind]).catch((e: Error): Read => ({ ok: false, result: null, lines: [String(e?.message ?? e)] })), late]).finally(() => stop());
    if (kind === "status" && !r.offline) m.okAt = o.now();
    m.got[kind] = kind === "status" || !r.offline ? r : { ...r, offline: false };
    m.at[kind] = o.now();
    if (kind === "status" && r.result?.state === "Updating") await read(m, "ops");
  };
  // A machine with no status answer at all: out of reach, or an answer that isn't one.
  const unread = () => machines.some((m) => m.got.status?.result == null);
  const frame = () => snapshot({ where: src.where, version: src.version(), machines, now: o.now() });
  if (!o.draw) {
    await Promise.all(machines.flatMap((m) => (["status", "releases", "checks"] as Kind[]).map((k) => read(m, k))));
    printer(o.say, o.colour)(...frame());
    return unread() ? 1 : 0;
  }
  for (let i = 0; i < (o.draw.rounds ?? Infinity); i++) {
    if (i > 0) await o.draw.sleep(o.draw.everyMs);
    await Promise.all(machines.flatMap((m) => (i % 10 ? ["status", "checks"] : ["status", "releases", "checks"]).map((k) => read(m, k as Kind))));
    o.draw.lines([...frame().map((l) => paint(l, Infinity, o.colour).trimEnd()), "", o.draw.footer]);
  }
  return unread() ? 1 : 0;
}
