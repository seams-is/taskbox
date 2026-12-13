// The CLI's command table (src/shell/main.ts): help is made from it, and a flag or an argument a command
// doesn't take is refused, by name, with the command's usage, before anything is sent.
import { describe, expect, test } from "bun:test";
import { closest, COMMANDS, type Io, main, usageOf, USAGE } from "../src/shell/main.ts";

// An Io that answers nothing: a refusal must come before any call to the background process.
function cli() {
  const out: string[] = [];
  const calls: unknown[] = [];
  const io: Io = {
    call: async (req) => (calls.push(req), { ok: false, why: "not answered" }),
    stream: async (req) => void calls.push(req),
    out: (l) => void out.push(l),
    tty: false,
    prompt: async () => "",
    sleep: async () => {},
    version: "4.0.0",
  };
  return { out, calls, go: (...argv: string[]) => main(argv, io, () => 0) };
}

describe("help, from the table", () => {
  test("every command that isn't hidden is in the help, with its usage and its line", () => {
    const flat = USAGE.replace(/\s+/g, " "); // a long usage wraps
    for (const c of COMMANDS.filter((x) => !x.hidden)) {
      expect(flat).toContain(usageOf(c));
      expect(c.help().length).toBeGreaterThan(0);
    }
    expect(USAGE).toContain("workshop log [MAC] [--since 1h] [--follow] [--json]");
    expect(USAGE).toContain("workshop run --kind linux|macos|host [--on MAC]");
    expect(USAGE).toContain("workshop run --whole-mac --on MAC");
  });

  test("hidden commands and flags stay out of it", () => {
    expect(USAGE).not.toMatch(/workshop (remove|approve|deny)\b|--workspace|quit \[--yes\] \[--force|pair confirm/);
  });

  test("no line is longer than 100 columns", () => {
    for (const l of USAGE.split("\n")) expect(l.length).toBeLessThanOrEqual(100);
  });

  test("names are one table: no two commands share one, and sub-commands have a parent to say what to type", () => {
    const names = COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names.filter((x) => x.includes(" "))) expect(names).toContain(n.split(" ")[0]!);
  });

  test("workshop help, with nothing or an unknown word, prints it all; with a command, that command's usage", async () => {
    const a = cli();
    expect(await a.go()).toBe(0);
    expect(a.out).toEqual([USAGE]);
    const b = cli();
    expect(await b.go("help", "nonsense")).toBe(0);
    expect(b.out).toEqual([USAGE]);
    const c = cli();
    expect(await c.go("help", "job", "list")).toBe(0);
    expect(c.out[0]).toContain("workshop job list [MAC] [--all]");
    expect(c.out[0]).not.toContain("workshop status");
    const d = cli();
    expect(await d.go("status", "--help")).toBe(0);
    expect(d.out[0]).toContain("workshop status [MAC] [--json]");
    expect(d.calls).toEqual([]);
  });
});

describe("refusing what a command doesn't take", () => {
  test("a flag it doesn't take: named, with the usage, and nothing sent", async () => {
    for (const [argv, flag, usage] of [
      [["status", "--jsno"], "--jsno", "workshop status [MAC] [--json]"],
      [["status", "--now"], "--now", "workshop status [MAC] [--json]"],
      [["pause", "--json"], "--json", "workshop pause [MAC] [--now]"],
      [["job", "list", "--follow"], "--follow", "workshop job list [MAC] [--all]"],
      [["quit", "--now"], "--now", "workshop quit"],
      [["run", "--kind", "linux", "--bogus", "--", "true"], "--bogus", "workshop run --kind linux|macos|host"],
      [["setup", "--yes", "--offer", "vm", "--on", "mac-a"], "--on", "workshop setup"],
      [["version", "--json"], "--json", "workshop version"],
      [["serve", "dir", "80", "--kind", "linux"], "--kind", "workshop serve"],
    ] as [string[], string, string][]) {
      const c = cli();
      expect(await c.go(...argv)).toBe(1);
      expect(c.calls).toEqual([]);
      expect(c.out).toHaveLength(1);
      expect(c.out[0]).toContain(`${flag} isn't a flag of workshop ${argv[0] === "job" ? "job list" : argv[0]}`);
      expect(c.out[0]).toContain(usage);
    }
  });

  test("-- COMMAND... only where a command runs one", async () => {
    const c = cli();
    expect(await c.go("status", "--", "ls")).toBe(1);
    expect(c.out[0]).toContain("-- isn't a flag of workshop status");
    const d = cli();
    expect(await d.go("run", "--kind", "linux")).toBe(1);
    expect(d.out[0]).toContain("the command to run");
  });

  test("an argument it doesn't take: named, with the usage, and nothing sent", async () => {
    for (const [argv, word, usage] of [
      [["status", "mac-a", "mac-b"], "mac-b", "workshop status [MAC]"],
      [["watch", "mac-a"], "mac-a", "workshop watch"],
      [["setup", "now"], "now", "workshop setup"],
      [["run", "extra", "--kind", "linux", "--", "true"], "extra", "workshop run"],
      [["version", "x"], "x", "workshop version"],
      [["job", "show", "id", "mac-a", "more"], "more", "workshop job show ID [MAC]"],
      [["pair", "mac-a", "mac-b"], "mac-b", "workshop pair [MAC]"],
      [["unpair", "mac-a", "mac-b"], "mac-b", "workshop unpair MAC"],
      [["close", "svc", "now"], "now", "workshop close ID"],
    ] as [string[], string, string][]) {
      const c = cli();
      expect(await c.go(...argv)).toBe(1);
      expect(c.calls).toEqual([]);
      expect(c.out[0]).toContain(`doesn't take "${word}"`);
      expect(c.out[0]).toContain(usage);
    }
  });

  test("a mistyped flag or command: the one meant is named, if one is close", async () => {
    const c = cli();
    expect(await c.go("status", "--jsno")).toBe(1);
    expect(c.out[0]).toBe("--jsno isn't a flag of workshop status. Did you mean --json? Use: workshop status [MAC] [--json]");
    const d = cli();
    expect(await d.go("run", "--kind", "linux", "--detahc", "--", "true")).toBe(1);
    expect(d.out[0]).toContain("Did you mean --detach?");
    const e = cli();
    expect(await e.go("stauts")).toBe(1);
    expect(e.out[0]).toStartWith(`Workshop doesn't know "stauts". Did you mean workshop status?\n\n`);
    expect(e.calls).toEqual([]);
    expect(closest("pase", ["pause", "pair", "pause"])).toBe("pause");
    expect(closest("frobnicate", COMMANDS.map((x) => x.name))).toBeUndefined();
    expect(closest("pase", ["pause", "page"])).toBeUndefined(); // as close to both: neither
  });

  test("quit and start act on this Mac only: a Mac named after them is refused, saying so", async () => {
    for (const cmd of ["quit", "start"]) {
      const c = cli();
      expect(await c.go(cmd, "mac-a")).toBe(1);
      expect(c.out).toEqual([`workshop ${cmd} acts on this Mac only: run it on mac-a, or use Workshop's menu there.`]);
      expect(c.calls).toEqual([]);
    }
  });

  test("an unknown command says so and shows the help; no undefined anywhere", async () => {
    const c = cli();
    expect(await c.go("frobnicate", "--json")).toBe(1);
    expect(c.out[0]).toBe(`Workshop doesn't know "frobnicate".\n\n${USAGE}`);
    expect(c.out.join("\n")).not.toContain("undefined");
  });

  test("a flag a command does take goes through to the background process", async () => {
    const c = cli();
    expect(await c.go("status", "--json")).toBe(1); // the fake answers no: it was asked
    expect(c.calls.length).toBeGreaterThan(0);
    expect(c.out.join("\n")).not.toContain("isn't a flag");
  });

  test("--version alone prints the version; a command that says what to type, still does", async () => {
    const a = cli();
    expect(await a.go("--version")).toBe(0);
    expect(a.out).toEqual(["4.0.0"]);
    const b = cli();
    expect(await b.go("job", "frob")).toBe(1);
    expect(b.out).toEqual(["workshop job list, show, logs, outputs, cancel or end"]);
    const c = cli();
    expect(await c.go("vm")).toBe(1);
    expect(c.out).toEqual(["workshop vm list [MAC], or workshop vm stop VM [MAC]"]);
  });
});
