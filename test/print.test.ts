// taskbox status and taskbox check print the live screen's look (src/ui/print.ts): each frame as text, and
// colour only at a terminal with NO_COLOR unset.
import { describe, expect, test } from "bun:test";
import { SELF, type Source } from "../src/tui/app.ts";
import { printStatus } from "../src/tui/sources.ts";
import { type Read, snapshot } from "../src/tui/view.ts";
import { checkText } from "../src/ui/checks.ts";
import { colourOn, plain } from "../src/ui/print.ts";
import { ANSWERS, machine, NOW, RUNNING } from "./tui-fixtures.ts";
import { mkdirSync, statSync } from "node:fs";
import { checksFile, readCachedChecks, writeCachedChecks } from "../src/checkcache.ts";
import { paths } from "../src/config.ts";
import { status, tui } from "../src/copy/index.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { writeOwnedText } from "../src/core/rootfile.ts";
import { atBox } from "./cli-run.ts";
import { FakeSys } from "./fake.ts";
import { CFG, quietBox, tempRoot, testBox } from "./helpers.ts";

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

  test("a row marked asker is counted apart, as the live screen counts it", () => {
    const lines = text(checkText({ checks: [{ name: "Settings", status: "FAIL", detail: "a", fix: "b" }, { name: "GitHub", status: "FAIL", detail: "c", asker: true }, { name: "Disk", status: "OK" }] }));
    expect(lines.slice(-2)).toEqual(["1 of 3 failed", tui.checksAsker(1)]);
  });

  test("skipped rows: one dim line at the end", () => {
    const lines = checkText({ checks: [{ name: "Sleep", status: "OK" }, { name: "Keys", status: "SKIP" }, { name: "Sizes", status: "SKIP" }] });
    expect(text(lines)).toEqual(["✓ Sleep", "2 skipped: Keys, Sizes", "", "All 3 checks passed"]);
    expect(lines[1]![0]![1]).toBe("dim");
  });
});

describe("status reads the guard's last full check, and runs none", () => {
  const seed = (ageMs: number) => (root: string, sys: { now(): number }) => {
    const p = paths(root, testBox());
    mkdirSync(rootStateOf(p).dir, { recursive: true });
    const rec = { v: 1, at: sys.now() - ageMs, checks: [{ name: "Sleep", status: "OK", detail: "never" }, { name: "Tailscale", status: "FAIL", detail: "not signed in", fix: "type taskbox update" }] };
    writeOwnedText(checksFile(p), `${JSON.stringify(rec)}\n`, { mode: 0o644, owner: process.getuid!(), chown: () => {} });
  };

  test("status shows the failing rows with their age; no row's command runs", async () => {
    const t0 = Date.now();
    const r = await atBox(["status"], { before: seed(3 * 60_000) });
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(r.out).toContain("Checks: 1 of 2 fail  checks from 3 min ago");
    expect(r.out).toContain("  ✗ Tailscale: not signed in");
    expect(r.out).toContain("    Fix: type taskbox update");
  });

  test("before the guard's first check, status says so", async () => {
    const r = await atBox(["status"]);
    expect(r.out).toContain(status.cachedChecksNone);
  });

  test("check --cached --json answers the record and its time; check alone still runs every row", async () => {
    const r = await atBox(["check", "--cached", "--json"], { before: seed(60_000) });
    const e = JSON.parse(r.out[0]!);
    expect([r.code, e.result.cached, typeof e.result.at, e.result.checks.map((k: { name: string }) => k.name)]).toEqual([1, true, "number", ["Sleep", "Tailscale"]]);
    const live = await atBox(["check"], { before: seed(60_000) });
    expect(live.out.filter((l) => /^[✓✗!] /.test(l)).length).toBeGreaterThan(2);
  });

  test("a record out of shape is no record", () => {
    const root = tempRoot();
    const p = paths(root, testBox());
    mkdirSync(rootStateOf(p).dir, { recursive: true });
    writeOwnedText(checksFile(p), `${JSON.stringify({ v: 1, at: 5, checks: [{ name: "x\u001b", status: "OK" }] })}\n`, { mode: 0o644, owner: process.getuid!(), chown: () => {} });
    expect(readCachedChecks(p, process.getuid!()).kind).not.toBe("ok");
  });
});

test("the guard's pass writes every row of the check as root, at 644, within check's limits", async () => {
  const sys = new FakeSys();
  quietBox(sys);
  sys.fallbacks.push(() => ({ code: 1, stdout: "", stderr: "" }));
  const p = paths(tempRoot(), testBox());
  mkdirSync(rootStateOf(p).dir, { recursive: true });
  await writeCachedChecks({ sys, cfg: CFG, paths: p, uid: 0, serviceUid: undefined, rootUid: process.getuid!() }, () => {});
  const r = readCachedChecks(p, process.getuid!());
  expect(r.kind).toBe("ok");
  expect(r.kind === "ok" && r.value.checks.length).toBeGreaterThan(20);
  expect(statSync(checksFile(p)).mode & 0o777).toBe(0o644);
}, 60_000);
