// taskbox status and taskbox check print the live screen's look (src/ui/print.ts): each frame as text, and
// colour only at a terminal with NO_COLOR unset.
import { describe, expect, test } from "bun:test";
import { SELF, type Source } from "../src/tui/app.ts";
import { printStatus } from "../src/tui/sources.ts";
import { type Read, snapshot } from "../src/tui/view.ts";
import { checkText } from "../src/ui/checks.ts";
import { colourOn, plain } from "../src/ui/print.ts";
import { ANSWERS, machine, NOW, RUNNING } from "./tui-fixtures.ts";

const text = (lines: Parameters<typeof plain>[0][]) => lines.map((l) => plain(l).trimEnd());
const SELF_MAC = { ...machine("studio", { status: { ok: true, result: { release: "3.0.0-rc.8", jobs: [] }, lines: ["This Mac offers no jobs yet."] }, check: { ok: true, result: { checks: [{ name: "Install", status: "OK" }] }, lines: [] } }), self: true };

describe("taskbox status", () => {
  test("one machine: its light and word, version, running jobs, and its checks", () => {
    expect(text(snapshot({ where: "box", version: "v3.0.0-rc.8", machines: [machine("taskbox-1", RUNNING)], now: NOW }))).toEqual([
      "taskbox v3.0.0-rc.8 on taskbox-1  2 jobs running on 1 machine",
      "",
      "taskbox-1  ● Running 2 jobs    v3.0.0-rc.8    up to date",
      "2 jobs: build-ios, for 12 min and test-linux, for 3 min.",
      "",
      "Jobs",
      "  build-ios   macOS  12 min",
      "  test-linux  Linux  3 min",
      "",
      "Checks: all 3 pass",
    ]);
  });

  test("two machines on a controller: this Mac first, then a box with its failing check, reason and fix", () => {
    expect(text(snapshot({ where: "controller", version: "v3.0.0-rc.8", machines: [SELF_MAC, machine("taskbox-2", ANSWERS["taskbox-2"]!)], now: NOW }))).toEqual([
      "taskbox v3.0.0-rc.8  no jobs running",
      "",
      "studio (this Mac)  ● No jobs yet       v3.0.0-rc.8",
      "This Mac offers no jobs yet.",
      "",
      "Checks: all 1 pass",
      "",
      "taskbox-2          ● Needs you         v3.0.0-rc.8    up to date",
      "The service account isn't logged in.",
      "",
      "Checks: 1 of 2 fail",
      "  ✗ Service account logged in: log in as the service account at the box",
      "    Fix: type taskbox setup at the box",
      "",
      "Next: Log in as the service account at the box.",
    ]);
  });

  test("a stale machine shows how long since it answered, and no jobs", () => {
    expect(text(snapshot({ where: "controller", version: "v3.0.0-rc.8", machines: [{ ...machine("taskbox-1", RUNNING), okAt: NOW - 60_000 }], now: NOW }))).toEqual([
      "taskbox v3.0.0-rc.8  no jobs running",
      "",
      "taskbox-1  ● No answer 60 s    v3.0.0-rc.8    up to date",
      "2 jobs: build-ios, for 12 min and test-linux, for 3 min.",
      "",
      "Checks: all 3 pass",
    ]);
  });

  const source = (): Source => ({
    where: "controller",
    self: "studio",
    version: () => "v3.0.0-rc.8",
    machines: () => ["taskbox-2"],
    read: async (name, argv) => (name === SELF ? ({ status: SELF_MAC.got.status, check: SELF_MAC.got.checks } as Partial<Record<string, Read>>)[argv[0]!] : ANSWERS["taskbox-2"]![argv.join(" ")]) ?? { ok: false, result: null, lines: [] },
    act: async () => 0,
  });
  const printed = async (o: { only?: string; tty: boolean; env: Record<string, string | undefined> }) => {
    const said: string[] = [];
    const code = await printStatus(source(), { colour: colourOn(o.tty, o.env), say: (l) => void said.push(l), now: () => NOW, ...(o.only ? { only: o.only } : {}) });
    return { code, said };
  };

  test("colour only at a terminal with NO_COLOR unset; plain text otherwise", async () => {
    expect((await printed({ tty: true, env: {} })).said.join("\n")).toContain("\x1b[31m● ");
    for (const o of [{ tty: true, env: { NO_COLOR: "1" } }, { tty: false, env: {} }, { tty: true, env: { TERM: "dumb" } }]) {
      const r = await printed(o);
      expect(r.said.join("\n")).not.toContain("\x1b");
      expect(r.said).toContain("taskbox-2          ● Needs you         v3.0.0-rc.8    up to date");
    }
  });

  test("NAME shows that machine only; a name no machine has is a usage error", async () => {
    const one = await printed({ only: "TASKBOX-2", tty: false, env: {} });
    expect([one.code, one.said.some((l) => l.startsWith("studio")), one.said.some((l) => l.startsWith("taskbox-2"))]).toEqual([0, false, true]);
    const none = await printed({ only: "nope", tty: false, env: {} });
    expect([none.code, none.said]).toEqual([2, ["No machine named nope. The machines here: studio, taskbox-2."]]);
  });
});

describe("taskbox check", () => {
  test("all pass", () => {
    expect(text(checkText({ checks: [{ name: "Sleep", status: "OK" }, { name: "Disk", status: "OK" }] }))).toEqual(["✓ Sleep", "✓ Disk", "", "All 2 checks passed"]);
  });

  test("a failure: its reason on the row, its fix under it", () => {
    expect(text(checkText({ checks: [{ name: "Sleep", status: "OK" }, { name: "Tailscale", status: "FAIL", detail: "not signed in", fix: "type taskbox update" }, { name: "Power", status: "WARN", detail: "on battery" }] }))).toEqual([
      "✓ Sleep",
      "✗ Tailscale: not signed in",
      "  Fix: type taskbox update",
      "! Power: on battery",
      "",
      "1 of 3 failed",
    ]);
  });

  test("skipped rows: one dim line at the end", () => {
    const lines = checkText({ checks: [{ name: "Sleep", status: "OK" }, { name: "Keys", status: "SKIP" }, { name: "Sizes", status: "SKIP" }] });
    expect(text(lines)).toEqual(["✓ Sleep", "2 skipped: Keys, Sizes", "", "All 3 checks passed"]);
    expect(lines[1]![0]![1]).toBe("dim");
  });
});
