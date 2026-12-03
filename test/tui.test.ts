// The live screen: frames from fixed answers at a fixed width, its keys, its colours, and when it opens.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempRoot } from "./helpers.ts";
import { tui } from "../src/copy/index.ts";
import { SELF, startTui, type Source } from "../src/tui/app.ts";
import { boxNameOf, opens, run } from "../src/tui/sources.ts";
import { colours, frameText, keysOf, type Line, openTerm, paint, type Term, type Tty } from "../src/tui/term.ts";
import { clockOf, frame, type Read, type Screen } from "../src/tui/view.ts";
import { ANSWERS, machine, NOW, RUNNING } from "./tui-fixtures.ts";

const screen = (o: Partial<Screen>): Screen => ({ where: "controller", version: "v3.0.0-rc.8", machines: [machine("taskbox-1", ANSWERS["taskbox-1"]!), machine("taskbox-2", ANSWERS["taskbox-2"]!)], pick: 0, mode: { kind: "list" }, said: "", now: NOW, ...o });
const text = (lines: Line[], width = 80) => lines.map((l) => paint(l, width, false).trimEnd());

describe("frames", () => {
  test("the controller lists each box with its state and version, and the picked one's update step by step", () => {
    const f = text(frame(screen({}), 80, 30));
    expect(f[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.noJobsRunning}`);
    expect(f).toContain("› taskbox-1  ● Updating 3/9      v3.0.0-rc.7    v3.0.0-rc.8 available");
    expect(f).toContain("  taskbox-2  ● Needs you         v3.0.0-rc.8    up to date");
    expect(f).toContain("Updating to v3.0.0-rc.8");
    expect(f).toContain("  ✓ downloading");
    expect(f).toContain("  › verifying");
    expect(f).toContain("  · planning");
    expect(f.at(-1)).toBe(tui.keysList);
    expect(f.length).toBe(30);
  });
  test("a box that needs you shows its failing checks and the fix", () => {
    const f = text(frame(screen({ pick: 1 }), 80, 30));
    expect(f).toContain("The service account isn't logged in.");
    expect(f).toContain("Checks: 1 of 2 fail");
    expect(f).toContain("  ✗ Service account logged in");
    expect(f).toContain("    log in as the service account at the box");
    expect(f).toContain("    Fix: type taskbox setup at the box");
    expect(f).toContain("Next: Log in as the service account at the box.");
  });
  test("the box view shows the same detail for this box, with its running jobs", () => {
    const f = text(frame({ ...screen({}), where: "box", machines: [machine("taskbox-1", RUNNING)] }, 80, 20));
    expect(f[0]).toBe("taskbox v3.0.0-rc.8 on taskbox-1  2 jobs running on 1 machine");
    expect(f).toContain("● Running 2 jobs");
    expect(f).toContain("  build-ios   macOS  12 min");
    expect(f).toContain("  test-linux  Linux  3 min");
    expect(f).toContain("Checks: all 3 pass");
    expect(f.at(-1)).toBe(tui.keysBox);
  });
  test("a row read only as the asking account is counted apart, so the box and the controller count the same", () => {
    const checks = { ok: true, result: { checks: [{ name: "Settings", status: "FAIL", detail: "a b", fix: "c" }, { name: "Agent account", status: "FAIL", detail: "remote has a password", fix: "d", asker: true }, { name: "Disk", status: "OK" }] }, lines: [] };
    const m = machine("taskbox-2", { ...ANSWERS["taskbox-2"]!, check: checks });
    const f = text(frame(screen({ machines: [m, machine("taskbox-1", ANSWERS["taskbox-1"]!)] }), 80, 40));
    expect(f).toContain("Checks: 1 of 3 fail");
    expect(f).toContain(tui.checksAsker(1));
    expect(f).toContain("  ? Agent account");
    expect(f).toContain("    remote has a password");
  });
  test("failing rows with no reason say where to read them", () => {
    const m = machine("taskbox-2", { ...ANSWERS["taskbox-2"]!, check: { ok: true, result: { checks: [{ name: "Settings", status: "FAIL" }] }, lines: [] } });
    expect(text(frame(screen({ machines: [m] }), 80, 30))).toContain(tui.checksNoDetail);
  });
  test("one machine: its detail with no list, no marker and no ↑/↓", () => {
    const f = text(frame(screen({ machines: [machine("taskbox-2", ANSWERS["taskbox-2"]!)] }), 80, 30));
    expect(f).toContain("taskbox-2  ● Needs you         v3.0.0-rc.8    up to date");
    expect(f.some((l) => l.includes("›") || l.includes("↑"))).toBe(false);
    expect(f.at(-1)).toBe(tui.keysBox);
    const help = text(frame(screen({ machines: [machine("taskbox-2", ANSWERS["taskbox-2"]!)], mode: { kind: "help" } }), 80, 30));
    expect(help.some((l) => l.includes("↑"))).toBe(false);
  });
  test("the box view never shows ↑/↓, not even in help", () => {
    for (const mode of [{ kind: "list" }, { kind: "help" }] as const) {
      const f = text(frame({ ...screen({ mode }), where: "box", machines: [machine("taskbox-1", RUNNING)] }, 80, 30));
      expect(f.some((l) => l.includes("↑"))).toBe(false);
    }
  });
  test("the title says when the view was read, from the oldest machine's status", () => {
    const a = machine("taskbox-1", ANSWERS["taskbox-1"]!);
    const b = machine("taskbox-2", ANSWERS["taskbox-2"]!);
    a.at.status = NOW;
    expect(text(frame(screen({ machines: [a, b] }), 80, 30))[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.noJobsRunning}`);
    b.at.status = NOW - 5_000;
    expect(text(frame(screen({ machines: [a, b] }), 80, 30))[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.updated(clockOf(NOW - 5_000))}  ${tui.noJobsRunning}`);
    b.asked = NOW;
    expect(text(frame(screen({ machines: [a, b] }), 80, 30))[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.refreshing}  ${tui.noJobsRunning}`);
  });
  test("no pairing is one line that says how to pair", () => {
    const f = text(frame(screen({ machines: [] }), 80, 10));
    expect(f).toContain(tui.noBoxes);
    expect(f.filter((l) => l !== "")).toEqual([tui.title("v3.0.0-rc.8"), tui.noBoxes, tui.keysNone]);
  });
  test("each state word: reading, offline, paused, stopped", () => {
    const one = (got: Record<string, Read>, busy = false) => {
      const m = machine("taskbox-2", got);
      if (busy) m.busy.add("status");
      return text(frame(screen({ machines: [m] }), 80, 12))[2]!;
    };
    expect(one({})).toContain(tui.reading);
    expect(one({ status: { ok: false, offline: true, result: null, lines: ["taskbox-2 isn't reachable."] } })).toContain(tui.offline);
    expect(one({ status: { ok: true, result: { state: "Waiting" }, lines: ["taskbox: Waiting. taskbox pause: no new jobs until taskbox resume.", " Available: paused since 11:00 UTC, by admin"] } })).toContain(tui.paused);
    expect(one({ status: { ok: true, result: { state: "Waiting" }, lines: ["taskbox: Waiting. For the Linux proof."] } })).toContain(tui.waiting);
    expect(one({ status: { ok: true, result: { state: "Stopped" }, lines: [] } })).toContain(tui.stopped);
  });
  test("every line fits the width: cut with an ellipsis, never wrapped", () => {
    for (const width of [20, 40, 60]) {
      const f = text(frame(screen({ pick: 1 }), width, 30), width);
      for (const l of f) expect([...l].length).toBeLessThanOrEqual(width);
      expect(f.some((l) => l.endsWith("…"))).toBe(true);
    }
  });
  test("a short terminal keeps the title and the keys", () => {
    const f = text(frame(screen({}), 80, 8));
    expect(f.length).toBe(8);
    expect(f[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.noJobsRunning}`);
    expect(f.at(-1)).toBe(tui.keysList);
  });
});

describe("colour", () => {
  test("NO_COLOR and TERM=dumb turn it off", () => {
    expect(colours({ TERM: "xterm-256color" })).toBe(true);
    expect(colours({ TERM: "xterm-256color", NO_COLOR: "1" })).toBe(false);
    expect(colours({ TERM: "xterm-256color", NO_COLOR: "" })).toBe(true);
    expect(colours({ TERM: "dumb" })).toBe(false);
  });
  test("green ok, yellow waiting, red needs you, dim secondary; none without colour", () => {
    const f = frame(screen({}), 80, 30);
    const on = frameText(f, 80, 30, true);
    expect(on).toContain("\x1b[33mUpdating 3/9");
    expect(on).toContain("\x1b[31mNeeds you");
    expect(on).toContain("\x1b[2mup to date");
    expect(paint([["Ready", "ok"]], 80, true)).toBe("\x1b[32mReady\x1b[0m");
    const off = frameText(f, 80, 30, false);
    expect(off.replace(/\x1b\[(H|K|J)/g, "")).not.toContain("\x1b");
  });
  test("a frame is one write that homes the cursor and clears behind each line", () => {
    const t = frameText([[["a"]], [["b"]]], 80, 2, false);
    expect(t).toBe("\x1b[Ha\x1b[K\r\nb\x1b[K\x1b[J");
  });
});

test("raw input splits into keys", () => {
  expect(keysOf("\x1b[A\x1b[Bjkq\x03\r")).toEqual(["up", "down", "j", "k", "q", "ctrl-c", "enter"]);
});

// A screen that keeps its frames as text, and a source that answers from the fixtures and notes each command it runs.
function fakes(where: "controller" | "box" = "controller", runner?: Source["run"], clock = { now: NOW }, hold?: { until?: Promise<void> }) {
  const frames: string[][] = [];
  const acted: string[][] = [];
  const read: string[] = [];
  let key: (k: string) => void = () => {};
  const term: Term = { width: () => 80, height: () => 30, colour: false, draw: (l) => void frames.push(text(l)), onKey: (f) => void (key = f), onResize: () => {}, suspend: async (r) => r(), close: () => {} };
  const by: Record<string, Record<string, Read>> = where === "box" ? { "taskbox-1": RUNNING } : ANSWERS;
  const src: Source = {
    where,
    version: () => "v3.0.0-rc.8",
    machines: () => Object.keys(by),
    read: async (name, argv) => {
      read.push(`${name} ${argv.join(" ")}`);
      await hold?.until;
      return by[name]![argv.join(" ")] ?? { ok: false, result: null, lines: [] };
    },
    act: async (name, argv) => (acted.push([name, ...argv]), 0),
    ...(runner ? { run: runner } : {}),
  };
  const t = startTui(src, term, { now: () => clock.now, every: () => () => {}, after: () => () => {} });
  return { t, frames, acted, read, last: () => frames.at(-1)!, press: (k: string) => key(k) };
}

describe("keys", () => {
  test("reads each box in the background, then shows its answers", async () => {
    const f = fakes();
    expect(f.frames[0]).toContain(`› taskbox-1  ● ${tui.reading}`);
    await f.t.settle();
    expect(f.read).toEqual(expect.arrayContaining(["taskbox-1 status", "taskbox-2 status", "taskbox-1 release list", "taskbox-2 check", "taskbox-1 op list --state running"]));
    expect(f.last()).toContain("› taskbox-1  ● Updating 3/9      v3.0.0-rc.7    v3.0.0-rc.8 available");
  });
  test("j, k and the arrows move the pick, within the list", async () => {
    const f = fakes();
    await f.t.settle();
    for (const k of ["down", "j"]) await f.t.key(k);
    expect(f.t.screen.pick).toBe(1);
    expect(f.last()).toContain("› taskbox-2  ● Needs you         v3.0.0-rc.8    up to date");
    for (const k of ["up", "k", "k"]) await f.t.key(k);
    expect(f.t.screen.pick).toBe(0);
  });
  test("p asks first; y runs taskbox pause for the picked box, n runs nothing", async () => {
    const f = fakes();
    await f.t.settle();
    await f.t.key("j");
    await f.t.key("p");
    expect(f.last()).toContain(tui.askPause("taskbox-2"));
    expect(f.last().at(-1)).toBe(tui.keysAsk);
    await f.t.key("n");
    expect(f.acted).toEqual([]);
    expect(f.last()).toContain(tui.nothingDone);
    await f.t.key("p");
    await f.t.key("y");
    expect(f.acted).toEqual([["taskbox-2", "pause"]]);
  });
  test("u shows what it would install, asks, then runs taskbox update for that release", async () => {
    const f = fakes();
    await f.t.settle();
    await f.t.key("u");
    expect(f.last()).toContain(tui.askUpdate("taskbox-1", "v3.0.0-rc.7", "v3.0.0-rc.8"));
    await f.t.key("y");
    expect(f.acted).toEqual([["taskbox-1", "update", "--to", "v3.0.0-rc.8", "--yes"]]);
    await f.t.key("j");
    await f.t.key("u");
    expect(f.last()).toContain(tui.isUpToDate("taskbox-2", "v3.0.0-rc.8"));
    expect(f.acted.length).toBe(1);
  });
  test("l shows the last log lines, and any key goes back", async () => {
    const f = fakes("box");
    await f.t.settle();
    await f.t.key("l");
    expect(f.last()).toContain(tui.logHeading("taskbox-1"));
    expect(f.last()).toContain("12:02 loop: job test-linux started");
    await f.t.key("x");
    expect(f.last()).toContain("● Running 2 jobs");
  });
  test("c runs the check again; ? shows the keys", async () => {
    const f = fakes("box");
    await f.t.settle();
    const before = f.read.filter((r) => r.endsWith(" check")).length;
    await f.t.key("c");
    await f.t.settle();
    expect(f.read.filter((r) => r.endsWith(" check")).length).toBe(before + 1);
    await f.t.key("?");
    expect(f.last()).toContain(tui.helpHeading);
  });
  test("r shows refreshing at once for each box, then when it was read", async () => {
    const hold: { until?: Promise<void> } = {};
    const f = fakes("controller", undefined, { now: NOW }, hold);
    await f.t.settle();
    let open: () => void = () => {};
    hold.until = new Promise((r) => (open = r));
    await f.t.key("r");
    expect(f.last()[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.refreshing}  ${tui.noJobsRunning}`);
    expect(f.last().filter((l) => l.includes(tui.refreshing)).length).toBe(3);
    open();
    await f.t.settle();
    expect(f.last()[0]).toBe(`taskbox v3.0.0-rc.8  ${tui.updated(clockOf(NOW))}  ${tui.noJobsRunning}`);
    expect(f.last().some((l) => l.includes(tui.refreshing))).toBe(false);
  });
  test("c shows the check running at once, its rows as they come, and Esc goes back while it blocks", async () => {
    let line: (l: string) => void = () => {};
    const clock = { now: NOW };
    const f = fakes("box", (_n, _a, l) => ((line = l), new Promise(() => {})), clock);
    await f.t.settle();
    await f.t.key("c");
    expect(f.last()).toContain(tui.runHeading("taskbox check", "taskbox-1"));
    expect(f.last()).toContain(tui.runFor(0));
    expect(f.last().at(-1)).toBe(tui.keysRun);
    line("OK   Sleep: never");
    line("FAIL Settings: a b");
    line("     Fix: c");
    expect(f.last()).toContain("FAIL Settings: a b");
    clock.now += 12_000;
    await f.t.key("x");
    expect(f.last()).toContain(tui.runQuiet(12));
    expect(f.t.screen.mode.kind).toBe("run");
    await f.t.key("esc");
    expect(f.t.screen.mode.kind).toBe("list");
    expect(f.last()).toContain(tui.runLeft("taskbox check"));
    expect(f.last()).toContain("● Running 2 jobs");
    line("OK   late");
    expect(f.last().some((l) => l.includes("late"))).toBe(false);
  });
  test("a check that ends shows its exit and reads the checks again", async () => {
    const f = fakes("box", async (_n, _a, l) => (l("FAIL Settings: a b"), { code: 1 }));
    await f.t.settle();
    const before = f.read.filter((r) => r.endsWith(" check")).length;
    await f.t.key("c");
    await f.t.settle();
    expect(f.last()).toContain(tui.runFailed(1));
    expect(f.read.filter((r) => r.endsWith(" check")).length).toBe(before + 1);
    await f.t.key("x");
    expect(f.t.screen.mode.kind).toBe("list");
  });
  test("a step that would ask for a password steps aside to the plain terminal", async () => {
    const f = fakes("box", async () => ({ code: 1, prompt: true }));
    await f.t.settle();
    await f.t.key("c");
    await f.t.settle();
    expect(f.acted).toEqual([["taskbox-1", "check"]]);
  });
  test("q and Ctrl-C quit", async () => {
    for (const k of ["q", "ctrl-c"]) {
      const f = fakes();
      await f.t.key(k);
      expect(await f.t.done).toBe(0);
    }
  });
  test("a box that gives no answer in time reads Offline", async () => {
    const frames: string[][] = [];
    const fires: (() => void)[] = [];
    const term: Term = { width: () => 80, height: () => 20, colour: false, draw: (l) => void frames.push(text(l)), onKey: () => {}, onResize: () => {}, suspend: async (r) => r(), close: () => {} };
    const src: Source = { where: "controller", version: () => "v3.0.0-rc.8", machines: () => ["taskbox-2"], read: () => new Promise(() => {}), act: async () => 0 };
    const t = startTui(src, term, { now: () => NOW, every: () => () => {}, after: (_ms, f) => (fires.push(f), () => {}) });
    expect(frames.at(-1)).toContain(`taskbox-2  ● ${tui.reading}`);
    for (const f of fires) f();
    await new Promise((r) => setTimeout(r, 0));
    expect(frames.at(-1)!.some((l) => l.includes(tui.offline))).toBe(true);
    void t;
  });
});

// A process with a terminal on both ends, its writes and its raw mode kept.
function fakeTty() {
  const writes: string[] = [];
  const rawModes: boolean[] = [];
  const proc = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: (v: boolean) => rawModes.push(v), resume: () => {}, pause: () => {} });
  const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, write: (s: string) => writes.push(s) });
  const exits: number[] = [];
  const p = Object.assign(proc, { stdin, stdout, env: { TERM: "xterm" }, exit: (c: number) => void exits.push(c) }) as unknown as Tty;
  return { p, writes, rawModes, exits, stdin, proc };
}

describe("the terminal", () => {
  test("opens the alternate screen with the cursor hidden; quitting puts both back and leaves raw mode", async () => {
    const f = fakeTty();
    const src: Source = { where: "box", version: () => "v3.0.0-rc.8", machines: () => ["taskbox-1"], read: async () => RUNNING.status!, act: async () => 0 };
    const done = run(src, f.p);
    expect(f.writes[0]).toContain("\x1b[?1049h\x1b[?25l");
    expect(f.rawModes).toEqual([true]);
    f.stdin.emit("data", "q");
    expect(await done).toBe(0);
    expect(f.writes.at(-1)).toContain("\x1b[?25h\x1b[?1049l");
    expect(f.rawModes.at(-1)).toBe(false);
  });
  test("a signal or an exit puts the terminal back too", () => {
    for (const ev of ["SIGTERM", "exit"]) {
      const f = fakeTty();
      openTerm(f.p);
      f.proc.emit(ev);
      expect(f.writes.at(-1)).toContain("\x1b[?25h\x1b[?1049l");
      expect(f.rawModes.at(-1)).toBe(false);
      if (ev === "SIGTERM") expect(f.exits).toEqual([130]);
    }
  });
  test("an action leaves the screen for the command, then comes back after a key", async () => {
    const f = fakeTty();
    const t = openTerm(f.p);
    let during = "";
    const r = t.suspend(async () => ((during = f.writes.join("")), 7), "taskbox pause", tui.back);
    await new Promise((x) => setTimeout(x, 0));
    expect(during).toContain("\x1b[?1049l");
    expect(f.writes.join("")).toContain(tui.back);
    f.stdin.emit("data", " ");
    expect(await r).toBe(7);
    expect(f.writes.at(-1)).toContain("\x1b[?1049h");
    t.close();
  });
});

describe("this Mac and the picked machine's actions", () => {
  function withSelf(boxes: string[]) {
    const frames: string[][] = [];
    const acted: string[][] = [];
    const ran: string[][] = [];
    const read: string[] = [];
    const term: Term = { width: () => 90, height: () => 40, colour: false, draw: (l) => void frames.push(text(l, 90)), onKey: () => {}, onResize: () => {}, suspend: async (r) => r(), close: () => {} };
    const me: Record<string, Read> = {
      status: { ok: true, result: { release: "3.0.0-rc.8", jobs: [] }, lines: [tui.offersNoJobs] },
      "release list": { ok: true, result: { releases: [{ version: "3.0.0-rc.8", installed: true }, { version: "3.0.0-rc.9", installed: false }] }, lines: [] },
      "op list --state running": { ok: true, result: { ops: [] }, lines: [] },
      check: { ok: true, result: { checks: [{ name: "Tailscale", status: "OK" }] }, lines: [] },
      "self events": { ok: true, result: {}, lines: ["2026-12-03 11:00  update  installed v3.0.0-rc.8"] },
    };
    const src: Source = {
      where: "controller",
      self: "studio",
      version: () => "v3.0.0-rc.8",
      machines: () => boxes,
      read: async (name, argv) => (read.push(`${name} ${argv.join(" ")}`), (name === SELF ? me : ANSWERS[name]!)[argv.join(" ")] ?? { ok: false, result: null, lines: [] }),
      act: async (name, argv) => (acted.push([name, ...argv]), 0),
      run: async (name, argv) => (ran.push([name, ...argv]), { code: 0 }),
    };
    const t = startTui(src, term, { now: () => NOW, every: () => () => {}, after: () => () => {} });
    return { t, frames, acted, ran, read, last: () => frames.at(-1)! };
  }
  test("this Mac is first, marked, with its release; ↑/↓ stay with two rows; the picked one's actions are named", async () => {
    const f = withSelf(["taskbox-2"]);
    await f.t.settle();
    expect(f.last()).toContain("› studio (this Mac)  ● No jobs yet       v3.0.0-rc.8    v3.0.0-rc.9 available");
    expect(f.last()).toContain(tui.offersNoJobs);
    expect(f.last()).toContain(`studio (this Mac): ${tui.actionsSelf}`);
    expect(f.last().at(-1)).toBe(tui.keysList);
    await f.t.key("j");
    expect(f.last()).toContain(`taskbox-2: ${tui.actionsBox}`);
  });
  test("its actions are this Mac's own: self check, self update, its events; nothing to pause", async () => {
    const f = withSelf(["taskbox-2"]);
    await f.t.settle();
    await f.t.key("p");
    expect(f.last()).toContain(tui.selfNoPause);
    await f.t.key("c");
    await f.t.settle();
    expect(f.ran).toEqual([[SELF, "self", "check"]]);
    await f.t.key("x");
    await f.t.key("u");
    await f.t.key("y");
    expect(f.acted).toEqual([[SELF, "self", "update", "--to", "v3.0.0-rc.9"]]);
    await f.t.key("l");
    expect(f.last()).toContain("2026-12-03 11:00  update  installed v3.0.0-rc.8");
  });
  test("this Mac alone is one row: no ↑/↓, and how to pair a box", async () => {
    const f = withSelf([]);
    await f.t.settle();
    expect(f.last().some((l) => l.includes("↑") || l.includes("›"))).toBe(false);
    expect(f.last()).toContain(tui.noBoxes);
    expect(f.last()).toContain(`studio (this Mac): ${tui.actionsSelf}`);
  });
});

describe("the light on screen", () => {
  test("● coloured by the light, the word beside it; without colour the word still reads", () => {
    const f = frame(screen({}), 80, 30);
    const on = frameText(f, 80, 30, true);
    expect(on).toContain("\x1b[33m● \x1b[0m\x1b[33mUpdating 3/9");
    expect(on).toContain("\x1b[31m● \x1b[0m\x1b[31mNeeds you");
    expect(frameText(f, 80, 30, false)).toContain("● Needs you");
  });
  test("a stale machine is grey with no jobs, and the header counts fresh jobs only", () => {
    const run = machine("taskbox-1", RUNNING);
    const old = machine("taskbox-2", RUNNING);
    old.okAt = NOW - 41_000;
    const f = frame(screen({ machines: [run, old] }), 90, 30);
    expect(text(f, 90)[0]).toBe("taskbox v3.0.0-rc.8  2 jobs running on 1 machine");
    expect(text(f, 90)).toContain("  taskbox-2  ● No answer 41 s    v3.0.0-rc.8    up to date");
    expect(frameText(f, 90, 30, true)).toContain("\x1b[2m● \x1b[0m\x1b[2mNo answer 41 s");
    const one = text(frame(screen({ machines: [old] }), 90, 30), 90);
    expect(one.some((l) => l.includes(tui.jobsHeading))).toBe(false);
  });
});

describe("the box's name", () => {
  const sys = (o: { dns?: string; computer?: string }) => ({
    run: async (cmd: string) => (cmd.endsWith("/tailscale") && o.dns ? { code: 0, stdout: JSON.stringify({ Self: { DNSName: o.dns } }) } : cmd === "/usr/sbin/scutil" && o.computer ? { code: 0, stdout: `${o.computer}\n` } : { code: 1, stdout: "" }),
  });
  test("the tailnet's name first, then the ComputerName, never the DNS host name", async () => {
    const root = tempRoot();
    mkdirSync(join(root, "opt/taskbox/app"), { recursive: true });
    writeFileSync(join(root, "opt/taskbox/app/taskbox.json"), JSON.stringify({ project: "app", accounts: { service: "taskbox" } }));
    expect(await boxNameOf(sys({ dns: "taskbox-1.tail1234.ts.net.", computer: "iPhone" }), root)).toBe("taskbox-1");
    expect(await boxNameOf(sys({ computer: "Studio" }), "/nonexistent")).toBe("Studio");
    expect(await boxNameOf(sys({}), "/nonexistent")).toBe(tui.thisBox);
  });
});

describe("when it opens", () => {
  const tty = (o: { in?: boolean; out?: boolean; term?: string }) => ({ stdin: { isTTY: o.in ?? true }, stdout: { isTTY: o.out ?? true }, env: { TERM: o.term ?? "xterm" } });
  test("only bare taskbox at a terminal on both ends that redraws", () => {
    expect(opens([], tty({}))).toBe(true);
    expect(opens([], tty({ in: false }))).toBe(false);
    expect(opens([], tty({ out: false }))).toBe(false);
    expect(opens([], tty({ term: "dumb" }))).toBe(false);
    for (const argv of [["status"], ["--json"], ["--no-input"], ["help"]]) expect(opens(argv, tty({}))).toBe(false);
  });
  test("outside a terminal, bare taskbox at the box still prints status, as before", async () => {
    const { main } = await import("../src/cli.ts");
    const out: string[] = [];
    const code = await main([], { specs: [{ path: ["status"], summary: "", who: ["anyone"], early: async () => (out.push("status ran"), 0) }], say: (l: string) => out.push(l), err: (l: string) => out.push(l), sys: () => ({ now: () => NOW }) as never, root: "/nonexistent", uid: 501, env: {}, user: () => "x" } as never);
    expect([code, out]).toEqual([0, ["status ran"]]);
  });
});
