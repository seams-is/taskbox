// The live screen's loop: reads run in the background, keys pick and act, and each action is the command itself.
import { common, tui } from "../copy/index.ts";
import type { Term } from "./term.ts";
import { frame, freshOf, isPaused, type Kind, lists, type Machine, type Read, READS, type Run, type Screen, shownName, wordOf } from "./view.ts";

// The key a source knows this Mac by: no box name has an @.
export const SELF = "@self";

export interface Source {
  where: "controller" | "box";
  // On the controller: this Mac's own name, listed first. Reads, acts and runs for it come with SELF.
  self?: string;
  version(): string;
  machines(): string[];
  // A command's --json answer for one machine. Never throws: a box out of reach is a Read with offline set.
  read(name: string, argv: string[]): Promise<Read>;
  // The command as typed, in the plain terminal, with its own questions and output.
  act(name: string, argv: string[]): Promise<number>;
  // The command on the screen: each line as it comes. It never asks. prompt: it stopped where it would ask for a
  // password or Touch ID, so it runs again in the plain terminal.
  run?(name: string, argv: string[], line: (l: string) => void): Promise<{ code: number; prompt?: boolean }>;
  workspaces?(): Promise<number>;
}

export interface Opts {
  now(): number;
  every(ms: number, f: () => void): () => void;
  after(ms: number, f: () => void): () => void;
  waitMs?: Partial<Record<Kind | "logs", number>>;
}

export const TICK_MS = 2_000;
const STATUS_EVERY_MS = 3_000;
export const WAIT_MS: Record<Kind | "logs", number> = { status: 20_000, ops: 20_000, releases: 30_000, checks: 90_000, logs: 30_000 };

export interface Tui {
  done: Promise<number>;
  key(k: string): Promise<void>;
  screen: Screen;
  settle(): Promise<void>;
}

export function startTui(src: Source, term: Term, o: Opts): Tui {
  const s: Screen = { where: src.where, version: src.version(), machines: [...(src.self !== undefined ? [{ name: src.self, self: true, got: {}, busy: new Set<Kind>(), at: {} }] : []), ...src.machines().map((name) => ({ name, got: {}, busy: new Set<Kind>(), at: {} }))], pick: 0, mode: { kind: "list" }, said: "", now: o.now() };
  const pending = new Set<Promise<unknown>>();
  let away = false;
  let yes: (() => Promise<void>) | undefined;
  let quit: (code: number) => void = () => {};
  const done = new Promise<number>((r) => (quit = r));

  const keyOf = (m: Machine) => (m.self ? SELF : m.name);
  const draw = () => {
    if (away) return;
    s.now = o.now();
    s.version = src.version();
    term.draw(frame(s, term.width(), term.height()));
  };
  const timed = (name: string, argv: string[], kind: Kind | "logs"): Promise<Read> => {
    const ms = o.waitMs?.[kind] ?? WAIT_MS[kind];
    let stop: () => void = () => {};
    const late = new Promise<Read>((r) => (stop = o.after(ms, () => r({ ok: false, offline: true, result: null, lines: [tui.noAnswer(Math.round(ms / 1000))] }))));
    const p = Promise.race([src.read(name, argv).catch((e: Error): Read => ({ ok: false, result: null, lines: [String(e?.message ?? e)] })), late]).finally(() => stop());
    pending.add(p);
    void p.finally(() => pending.delete(p));
    return p;
  };
  const refresh = (m: Machine, kind: Kind) => {
    if (m.busy.has(kind)) return;
    m.busy.add(kind);
    void timed(keyOf(m), READS[kind], kind).then((r) => {
      if (kind === "status" && !r.offline) m.okAt = o.now();
      // A check or release list that timed out is no answer, not an offline box.
      m.got[kind] = kind === "status" || r.ok || !r.offline ? r : { ...r, offline: false };
      m.at[kind] = o.now();
      m.busy.delete(kind);
      if (kind === "status") delete m.asked;
      if (kind === "status" && r.result?.state === "Updating") refresh(m, "ops");
      draw();
    });
  };
  const tick = () => {
    for (const m of s.machines) {
      if (m.at.status === undefined || o.now() - m.at.status >= STATUS_EVERY_MS) refresh(m, "status");
      if (m.got.status?.result?.state === "Updating" || m.got.ops?.result?.ops) refresh(m, "ops");
      if (!m.got.releases) refresh(m, "releases");
      if (!m.got.checks) refresh(m, "checks");
    }
    draw();
  };
  const again = (m: Machine) => {
    for (const k of Object.keys(READS) as Kind[]) if (k !== "ops" || m.got.status?.result?.state === "Updating" || m.got.ops) refresh(m, k);
  };

  const act = async (m: Machine, argv: string[]) => {
    away = true;
    try {
      await term.suspend(() => src.act(keyOf(m), argv), `${tui.runs([...argv, ...(src.where === "controller" && !m.self ? ["--box", m.name] : [])].join(" "))}\n${tui.mayAsk}`, tui.back);
    } finally {
      away = false;
    }
    s.said = "";
    m.at = {};
    refresh(m, "status");
    refresh(m, "ops");
    refresh(m, "releases");
    draw();
  };
  // A command on the screen: its heading at once, each line as it comes, the time it has run. Esc stops the
  // waiting and goes back. One that would ask for a password steps aside to the plain terminal.
  let runs = 0;
  const show = (m: Machine, argv: string[], what: string) => {
    if (!src.run) {
      refresh(m, "checks");
      s.said = tui.checking(m.name);
      return;
    }
    const id = ++runs;
    const r: Run = { box: m.name, what, lines: [], since: o.now(), last: o.now() };
    s.mode = { kind: "run", ...r };
    const live = () => runs === id && s.mode.kind === "run";
    const p = src
      .run(keyOf(m), argv, (l) => {
        if (!live() || s.mode.kind !== "run") return;
        s.mode.lines.push(l);
        s.mode.last = o.now();
        draw();
      })
      .catch((e: Error) => (live() && s.mode.kind === "run" && s.mode.lines.push(String(e?.message ?? e)), { code: 1 }))
      .then(async (end: { code: number; prompt?: boolean }) => {
        if (!live() || s.mode.kind !== "run") return;
        if (end.prompt) {
          s.mode = { kind: "list" };
          s.said = tui.runNeedsTerminal(what);
          draw();
          await key("__act__", () => act(m, argv));
          return;
        }
        s.mode.code = end.code;
        m.at = {};
        refresh(m, "checks");
        refresh(m, "status");
        draw();
      });
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  const ask = (prompt: string, then: () => Promise<void>) => {
    s.mode = { kind: "ask", prompt };
    yes = then;
  };

  const handle = async (k: string) => {
    if (k === "ctrl-c") return quit(0);
    const m = s.machines[s.pick];
    if (s.mode.kind === "ask") {
      const then = yes;
      s.mode = { kind: "list" };
      yes = undefined;
      if ((k === "y" || k === "Y") && then) await then();
      else s.said = tui.nothingDone;
      return draw();
    }
    if (s.mode.kind === "run" && s.mode.code === undefined) {
      if (k !== "esc") return draw();
      runs++;
      s.said = tui.runLeft(s.mode.what);
      s.mode = { kind: "list" };
      return draw();
    }
    if (s.mode.kind !== "list") {
      s.mode = { kind: "list" };
      return draw();
    }
    s.said = "";
    if (k === "q") return quit(0);
    if (k === "?") s.mode = { kind: "help" };
    else if (lists(s) && (k === "up" || k === "k")) s.pick = Math.max(0, s.pick - 1);
    else if (lists(s) && (k === "down" || k === "j")) s.pick = Math.min(s.machines.length - 1, s.pick + 1);
    else if (k === "w" && src.workspaces) {
      away = true;
      try {
        await term.suspend(() => src.workspaces!(), tui.workspacesIntro, tui.back);
      } finally {
        away = false;
      }
    } else if (!m) {
    } else if (k === "r") {
      m.at = {};
      for (const x of s.machines) {
        x.asked = o.now();
        again(x);
      }
    } else if (k === "c") show(m, m.self ? ["self", "check"] : ["check"], tui.runs(m.self ? "self check" : "check")); else if (k === "l") {
      s.said = tui.reading;
      draw();
      const r = await timed(keyOf(m), m.self ? ["self", "events"] : ["logs", "--tail", "20"], "logs");
      s.said = "";
      s.mode = { kind: "log", box: shownName(m), lines: r.lines.filter((l) => ![common.nowLabel, common.didLabel, common.nextLabel].some((p) => l.startsWith(p))) };
    } else if (k === "p" || k === "u") {
      if (wordOf(m, o.now())[0] === tui.offline) s.said = tui.isOffline(m.name);
      else if (k === "p" && m.self) s.said = tui.selfNoPause;
      else if (k === "p") {
        const paused = isPaused(m.got.status);
        ask(paused ? tui.askResume(m.name) : tui.askPause(m.name), () => act(m, [paused ? "resume" : "pause"]));
      } else {
        const f = freshOf(m);
        if (!m.got.releases) {
          refresh(m, "releases");
          s.said = tui.readingReleases(m.name);
        } else if (!f) s.said = tui.noReleases(m.name);
        else if (f.newest === f.installed) s.said = tui.isUpToDate(m.name, f.installed);
        else ask(tui.askUpdate(shownName(m), f.installed, f.newest), () => act(m, m.self ? ["self", "update", "--to", f.newest] : ["update", "--to", f.newest, "--yes"]));
      }
    }
    draw();
  };

  let chain = Promise.resolve();
  const key = (k: string, f: () => Promise<void> = () => handle(k)) => (chain = chain.then(f).catch(() => {}));
  term.onKey((k) => void key(k));
  term.onResize(draw);
  const stopTicks = o.every(TICK_MS, tick);
  tick();
  void done.then(() => stopTicks());
  return {
    done,
    key,
    screen: s,
    async settle() {
      while (pending.size) await Promise.all([...pending]);
      await chain;
    },
  };
}
