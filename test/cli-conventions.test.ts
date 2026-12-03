// The command line as people and scripts expect it, on both CLIs (clig.dev, GNU 4.7, POSIX 12.2):
// help and the version first, typos answered in two lines, errors on stderr, -w with no escapes
// off a terminal, --, clustered flags, --no-input and -q. Each probe runs the box's main on the fake
// box and the controller's dispatch against a v3 stand-in, and reads stdout, stderr and the exit.
import { describe, expect, test } from "bun:test";
import { closest, expand, parse } from "../src/command.ts";
import { controllerHelpSet } from "../src/controller/main.ts";
import { emit, examplesOf, footerFilter, front, helpFor, jsonOnly, redraws, screenDraw } from "../src/help.ts";
import { OPTION_HELP } from "../src/helptext.ts";
import { registry } from "../src/registry.ts";
import { readEnvelopes } from "../src/schema.ts";
import { boxHelpSet } from "../src/cli.ts";
import type { Out } from "./cli-run.ts";
import { CEILING } from "./controller-fake.ts";
import { atBox, atController } from "./cli-run.ts";

const HELP_TOP = { box: "taskbox: the commands at this box.", controller: "taskbox: the commands on this controller." };
const VERSION = { box: "taskbox v3.0.0-rc.1", controller: "taskbox v2.1.0" };

// Each probe: the line, and what each CLI must give for it.
type Want = (r: Out, where: "box" | "controller") => void;
const help: Want = (r, where) => {
  expect([r.code, r.err, r.out[0]]).toEqual([0, [], HELP_TOP[where]]);
  expect(r.out).toContain("Exit codes:");
};
const statusHelp: Want = (r) => {
  expect([r.code, r.err, r.out[0]]).toEqual([0, [], expect.stringMatching(/^taskbox status: The box now/)]);
  expect(r.out).toContain("Usage: taskbox status [--detail] [--json] [-w]");
  expect(r.out).toContain("Options:");
  expect(r.out).toContain("Examples:");
  expect(r.out).toContain("  taskbox status -w");
};
const version: Want = (r, where) => expect([r.code, r.out, r.err]).toEqual([0, [VERSION[where]], []]);
const statusText: Want = (r) => {
  expect([r.code, r.err]).toEqual([0, []]);
  expect(r.out.some((l) => /^(Now|Did|Next): /.test(l))).toBe(false);
  // The live screen's view, printed once: the title, then the box with its light.
  expect(r.out[0]).toMatch(/^taskbox (v\S+ )?on \S+  /);
  expect(r.out.some((l) => l.includes("● "))).toBe(true);
};
const PROBES: [string[], Want][] = [
  [[], (r, where) => (where === "box" ? statusText(r, where) : expect([r.code, r.err]).toEqual([0, []]))],
  [["--help"], help],
  [["-h"], help],
  [["help"], help],
  [["help", "status"], statusHelp],
  [["--version"], version],
  [["-V"], version],
  [["-v"], version],
  [["version"], version],
  [["status", "--help"], statusHelp],
  [["status", "-h"], statusHelp],
  [["status", "--version"], version],
  [["stauts"], (r) => expect([r.code, r.out, r.err]).toEqual([2, [], ["No command stauts.", "Did you mean taskbox status?"]])],
  [["status", "--bogus"], (r) => expect([r.code, r.out, r.err]).toEqual([2, [], ["taskbox status doesn't take --bogus.", "Type taskbox status --help for its options."]])],
  [
    ["--json"],
    (r) => {
      expect([r.code, r.err, r.out.length]).toEqual([0, [], 1]);
      expect(readEnvelopes(r.out[0]!).ok).toBe(true);
      expect(JSON.parse(r.out[0]!)).toMatchObject({ command: "status", ok: true });
    },
  ],
  [
    ["-w"],
    (r) => {
      expect([r.code, r.err]).toEqual([0, []]);
      expect(r.out.join("\n")).not.toContain("\x1b");
      // Two plain snapshots, one after the other.
      expect(r.out.filter((l) => /^taskbox (v\S+)? ?(on \S+)?  /.test(l)).length).toBe(2);
    },
  ],
  [["status", "--", "--json"], (r) => expect([r.code, r.out, r.err]).toEqual([2, [], ["taskbox status takes no word after it.", "Usage: taskbox status [--detail] [--json] [-w]"]])],
  [
    ["logs", "-n5"],
    (r) => {
      expect([r.code, r.err]).toEqual([0, []]);
      expect(r.out.length).toBeGreaterThan(0);
    },
  ],
];

describe("the probes, on both CLIs", () => {
  for (const [argv, want] of PROBES) {
    test(`taskbox ${argv.join(" ") || "(none)"}`, async () => {
      want(await atBox(argv), "box");
      want(await atController(argv), "controller");
    }, CEILING * 2);
  }
});

describe("the parser", () => {
  const spec = (path: string) => registry().filter((s) => s.path.join(" ") === path);
  test("clusters of one-letter flags are written out, and -n takes the rest of its word", () => {
    expect(expand(["status", "-wq"])).toEqual(["status", "-w", "-q"]);
    expect(expand(["logs", "-n5"])).toEqual(["logs", "-n", "5"]);
    expect(expand(["logs", "-fn5"])).toEqual(["logs", "-f", "-n", "5"]);
    expect(expand(["job", "cancel", "j_4f2a9c1d", "-yq"])).toEqual(["job", "cancel", "j_4f2a9c1d", "-y", "-q"]);
    // A letter that isn't a flag keeps the word whole, for the parser to refuse.
    expect(expand(["status", "-wx"])).toEqual(["status", "-wx"]);
    // Nothing after -- changes.
    expect(expand(["status", "--", "-wq"])).toEqual(["status", "--", "-wq"]);
  });
  test("-n5 and -fn5 read as -n 5; -wq as -w -q", () => {
    const p = parse(spec("logs"), ["logs", "-fn5"]);
    expect(p).toMatchObject({ ok: true, flags: { follow: true, tail: "5" } });
    expect(parse(spec("status"), ["status", "-wq"])).toMatchObject({ ok: true, flags: { watch: true, quiet: true } });
    expect(parse(spec("logs"), ["logs", "--tail=5"])).toMatchObject({ ok: true, flags: { tail: "5" } });
  });
  test("-- ends the flags: the words after it are the command's own, even with a dash", () => {
    const p = parse(spec("workspace progress"), ["workspace", "progress", "nova-1", "--", "-50% left"]);
    expect(p).toMatchObject({ ok: true, args: ["nova-1", "-50% left"], flags: {} });
    expect(parse(spec("status"), ["status", "--", "--json"])).toMatchObject({ ok: false, line: "taskbox status takes no word after it." });
  });
  test("--quiet, --no-input and --box go with every command", () => {
    for (const s of registry().filter((x) => !x.internal)) {
      const words = (examplesOf(s)[0]!.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, "")).slice(1);
      if (words[0] === "help") continue;
      expect({ cmd: words.join(" "), ok: parse([s], [...words, "-q", "--no-input", "--box", "taskbox-1"]).ok }).toEqual({ cmd: words.join(" "), ok: true });
    }
  });
  test("a typo meets the word it most likely meant, and nothing far off", () => {
    expect(closest("stauts", ["status", "start", "stop"])).toBe("status");
    expect(closest("lgos", ["logs", "logins"])).toBe("logs");
    expect(closest("--jsno", ["--json", "--watch"])).toBe("--json");
    expect(closest("frobnicate", ["status", "logs"])).toBeUndefined();
    expect(closest("x", ["op", "status"])).toBeUndefined();
  });
  test("help and the version come before anything else, and stop at --", () => {
    expect(front(["status", "--json", "-h"])).toEqual({ kind: "help", words: ["status"], json: true });
    expect(front(["help", "job", "list"])).toEqual({ kind: "help", words: ["job", "list"], json: false });
    expect(front(["status", "-hw"])).toEqual({ kind: "help", words: ["status"], json: false });
    expect(front(["logs", "-v"])).toEqual({ kind: "version", json: false });
    expect(front(["agent", "shell", "--", "claude", "--help"])).toBeUndefined();
    expect(front(["workspace", "progress", "nova-1", "--", "-V"])).toBeUndefined();
    expect(front(["status"])).toBeUndefined();
  });
});

describe("help", () => {
  const sets = { box: boxHelpSet(), controller: controllerHelpSet() };
  const shown = [...registry(), ...controllerHelpSet().all].filter((s) => !s.internal);
  test("every command has two or three examples that run as typed, and every flag a line", () => {
    const { CONTROLLER } = require("../src/controller/main.ts") as typeof import("../src/controller/main.ts");
    for (const s of shown) {
      const key = s.path.join(" ");
      const ex = examplesOf(s);
      expect({ key, n: ex.length >= 2 && ex.length <= 3 }).toEqual({ key, n: true });
      for (const e of ex) {
        const words = (e.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, "")).slice(1);
        expect({ e, starts: words.slice(0, s.path.length).join(" ") === key || words[0] === "help" }).toEqual({ e, starts: true });
        // agent shell takes its command after --, word for word, before the parser (controller/main.ts).
        if (words[0] === "help" || key === "agent shell") continue;
        const p = parse(CONTROLLER.includes(s) ? CONTROLLER : registry(), words);
        expect({ e, ok: p.ok }).toEqual({ e, ok: true });
      }
      for (const o of s.options ?? []) expect({ key, o: o.name, help: !!OPTION_HELP[`${key}|${o.name}`] }).toEqual({ key, o: o.name, help: true });
    }
  });
  test("the table is sorted, one command a line, and the same words on both CLIs", () => {
    for (const [where, set] of Object.entries(sets)) {
      const lines = helpFor(set, [], 0).lines;
      for (const g of set.groups) {
        const at = lines.indexOf(`${g.title}:`);
        const rows = lines.slice(at + 1, at + 1 + g.specs.length).map((l) => l.trim().split(/ {2,}/)[0]!);
        expect({ where, g: g.title, rows }).toEqual({ where, g: g.title, rows: [...rows].sort() });
        expect(rows.length).toBe(g.specs.length);
      }
      for (const shared of ["Exit codes:", "  0    It worked.", "  1    It failed. taskbox check also exits 1 when a check fails.", "  2    The command line was wrong.", "  3    It ran out of time.", "  4    It was denied.", "  130  It was stopped with Ctrl-C.", "Options for every command:", "Type taskbox help COMMAND for its options and examples."]) expect(lines).toContain(shared);
      expect(lines.some((l) => /^A bare taskbox shows/.test(l))).toBe(true);
    }
    // A box command's help reads the same from the controller, but for --box.
    const a = helpFor(sets.box, ["status"], 0).lines.filter((l) => !l.startsWith("  --box"));
    const b = helpFor(sets.controller, ["status"], 0).lines.filter((l) => !l.startsWith("  --box"));
    expect(a).toEqual(b);
  });
  test("help --json is one envelope, on both CLIs", async () => {
    for (const run of [atBox, atController]) {
      for (const argv of [["help", "--json"], ["status", "--help", "--json"], ["--version", "--json"]]) {
        const r = await run(argv);
        expect([r.code, r.err, r.out.length]).toEqual([0, [], 1]);
        expect(readEnvelopes(r.out[0]!).ok).toBe(true);
      }
      const bad = await run(["help", "stauts"]);
      expect([bad.code, bad.out, bad.err]).toEqual([2, [], ["No command stauts.", "Did you mean taskbox help status?"]]);
    }
  }, CEILING * 2);
  test("every line help prints keeps the style: no dashes for punctuation, no arrows, none of the banned words", () => {
    // Split so a search of the repo for the word doesn't find this file.
    const BANNED = new RegExp(`\\b(${["lap" + "top", "owner", "critical", "silently", "honest", "simply", "just", "agents"].join("|")})\\b`, "i");
    const lines = Object.values(sets).flatMap((set) => [...helpFor(set, [], 0).lines, ...set.all.filter((s) => !s.internal).flatMap((s) => helpFor(set, s.path, 0).lines)]);
    for (const l of lines) {
      // A flag's own name (--owner) is the flag, not a word.
      const words = l.replace(/--[a-z-]+/g, "").replace(/\b[A-Z][A-Z_]+\b/g, "");
      expect({ l, ok: !/[–—]| -> /.test(l) && !BANNED.test(words) }).toEqual({ l, ok: true });
    }
  });
});

describe("output", () => {
  test("an unknown command, subcommand or flag is two lines at most, on stderr", async () => {
    for (const run of [atBox, atController]) {
      for (const argv of [["frobnicate"], ["job", "lsit"], ["job"], ["status", "--jsn"], ["logs", "--grpe", "x"]]) {
        const r = await run(argv);
        expect({ argv, code: r.code, out: r.out, two: r.err.length <= 2 && r.err.length > 0 }).toEqual({ argv, code: 2, out: [], two: true });
      }
      expect((await run(["status", "--jsn"])).err).toEqual(["taskbox status doesn't take --jsn.", "Did you mean taskbox status --json?"]);
    }
  }, CEILING * 2);
  test("--no-input never asks: a typed confirmation stops with the usage error", async () => {
    const r = await atBox(["prune", "--no-input"]);
    expect([r.code, r.out, r.err, r.asked]).toEqual([2, [], ["taskbox prune asks for a typed yes, and there is no terminal here. Add --yes to answer it."], []]);
  });
  test("-q leaves out the next step; the command's own lines stay", async () => {
    const quiet = await atBox(["status", "-q"]);
    expect(quiet.out.some((l) => /^(Now|Did|Next): /.test(l))).toBe(false);
    expect(quiet.out.some((l) => l.includes("● "))).toBe(true);
    const c = await atController(["status", "-q"]);
    expect([c.code, c.out.some((l) => /^(Now|Did|Next): /.test(l))]).toEqual([0, false]);
  }, CEILING * 2);
  test("a failure's next step goes to stderr; the command's own line stays on stdout", async () => {
    const r = await atBox(["job", "show", "j_aaaaaaaa"]);
    expect(r.code).toBe(1);
    expect(r.out).toEqual(["No job j_aaaaaaaa on this box. taskbox job list shows the box's jobs."]);
    expect(r.err.some((l) => /^(Now|Did|Next): /.test(l))).toBe(false);
    const out: string[] = [];
    const err: string[] = [];
    emit(["It broke.", "", "Now: x.", "Did: y.", "Next: z."], 1, (l) => out.push(l), (l) => err.push(l));
    expect([out, err]).toEqual([["It broke."], ["", "Now: x.", "Did: y.", "Next: z."]]);
  });
  test("-w clears the screen only at a terminal that takes it", () => {
    const drawn = (o: { tty: boolean; term: string }) => {
      const w: string[] = [];
      const d = screenDraw(redraws(o.tty, o.term), (l) => w.push(`${l}\n`), (s) => w.push(s));
      d(["a"]);
      d(["b"]);
      return w.join("");
    };
    expect(drawn({ tty: true, term: "xterm-256color" })).toBe("\x1b[H\x1b[2Ja\n\x1b[H\x1b[2Jb\n");
    expect(drawn({ tty: true, term: "dumb" })).toBe("a\n\nb\n");
    expect(drawn({ tty: false, term: "xterm-256color" })).toBe("a\n\nb\n");
  });
  test("text shows no Now / Did / Next labels: a specific next step is a plain line, a generic one goes", () => {
    const run = (lines: string[], quiet = false) => {
      const out: string[] = [];
      const f = footerFilter((l) => out.push(l), { quiet });
      for (const l of lines) f(l);
      return out;
    };
    const record = (next: string, did = "Nothing changed.") => ["", "Now: Ready.", `Did: ${did}`, `Next: ${next}`];
    expect(run(["Body.", ...record("Nothing to do.")])).toEqual(["Body."]);
    expect(run(["Body.", ...record("Type taskbox check.")])).toEqual(["Body."]);
    expect(run(["Body.", ...record("Type taskbox resume.")])).toEqual(["Body.", "", "Type taskbox resume."]);
    expect(run(["Body.", ...record("Nothing to do: the box updates itself within a day.")])).toEqual(["Body.", "", "The box updates itself within a day."]);
    expect(run(["Body.", ...record("Type taskbox resume.")], true)).toEqual(["Body."]);
    // Did shows only when the command printed nothing of its own, and never a Nothing line.
    expect(run(record("Nothing to do.", "Paused the box."))).toEqual(["Paused the box."]);
    expect(run(record("Nothing to do."))).toEqual([]);
    expect(run(["Body.", ...record("Nothing to do.", "Paused the box.")])).toEqual(["Body."]);
    // The state's own next after another command is for --json only.
    expect(run(["Body.", ...record(jsonOnly("It carries on by itself."))])).toEqual(["Body."]);
    // The watch screen's own first line stays.
    expect(run(["Now: Ready. Next: wait.", "", "Body."], true)).toEqual(["Now: Ready. Next: wait.", "", "Body."]);
  });
  test("-w --json: stdout carries envelopes only; Stopped watching goes to stderr", async () => {
    setTimeout(() => process.emit("SIGINT" as never), 50);
    const r = await atBox(["status", "-w", "--json"]);
    expect(r.code).toBe(0);
    for (const l of r.out) expect(JSON.parse(l)).toMatchObject({ answers: 4, command: "status" });
    expect(r.out.length).toBeGreaterThan(0);
    expect(r.err).toEqual(["Stopped watching. taskbox status -w --json watches again."]);
  });
});
