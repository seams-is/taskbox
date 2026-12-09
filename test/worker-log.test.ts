// A GitHub job's steps from its runner's Worker log (src/shell/work/worker-log.ts), against the logs the pinned
// runner (2.338.2 when recorded) wrote for a real job (test/fixtures/github/worker-2.338.2-*.log, names and ids replaced): one that
// ran to its failing last step, and one cancelled in its third.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Fact, JobProgress } from "../src/engine/index.ts";
import { Steps } from "../src/shell/work/progress.ts";
import { WORKER_GREP, WorkerLog } from "../src/shell/work/worker-log.ts";
import { checklist } from "../src/shell/main.ts";
import { FakeMac } from "./work-fake.ts";

// The runners taskbox pins, and the logs recorded from the macOS one.
const PINS = JSON.parse(readFileSync(join(import.meta.dir, "..", "versions.json"), "utf8")) as Record<"runner" | "runnerLinux", { version: string }>;
const fixtureFile = (v: string, name: string) => join(import.meta.dir, "fixtures", "github", `worker-${v}-${name}.log`);
const fixture = (name: string) => readFileSync(fixtureFile(PINS.runner.version, name), "utf8");
// What the guest's grep sends back (vm.ts readWorker).
const stepLines = (log: string) => log.split("\n").filter((l) => new RegExp(WORKER_GREP).test(l));

function reader() {
  const mac = new FakeMac();
  const sent: JobProgress[] = [];
  const notes: string[] = [];
  const ctx = { report: (f: Fact) => f.type === "item-progress" && sent.push(f.progress) } as never;
  const steps = new Steps("gh-1", ctx, mac, (l) => notes.push(l));
  const w = new WorkerLog(steps);
  const shown = () => (steps.finish(undefined), sent.at(-1)!.steps.map((s) => `${s.name}: ${s.state}`));
  return { mac, w, steps, notes, shown, sent };
}

describe("a GitHub job's steps from its Worker log", () => {
  test("every runner taskbox pins has its Worker logs recorded", () => {
    for (const v of new Set([PINS.runner.version, PINS.runnerLinux.version])) {
      const missing = ["steps", "cancelled"].filter((n) => !existsSync(fixtureFile(v, n)));
      if (missing.length)
        throw new Error(
          `versions.json pins actions runner ${v}, but test/fixtures/github has no Worker log from it (worker-${v}-${missing.join(".log, -")}.log), so nothing shows that worker-log.ts still reads its step lines. ` +
            `Record both again with runner ${v}, as seams-is/taskbox#138 did: a private throwaway repo, an ephemeral runner, a run to its failing last step and one cancelled mid-step; replace names, ids, paths and hashes (grep them for names, hosts, IPs and tokens) before committing them. This file's tests then read them.`,
        );
    }
  });

  test("a job that ran to the end: done, skipped, failed but allowed to, and failed, as GitHub shows them", () => {
    const r = reader();
    r.w.read(stepLines(fixture("steps")).join("\n"), true);
    expect(r.shown()).toEqual(["Passing step: done", "Grouped output: done", "Slow step: done", "Skipped step: skipped", "Allowed to fail: failed", "Failing last step: failed"]);
    expect(r.notes).toContain("taskbox: step 5 (Allowed to fail) failed");
  });

  test("a job cancelled in its third step: that step stopped, the rest skipped", () => {
    const r = reader();
    r.w.read(stepLines(fixture("cancelled")).join("\n"), true);
    expect(r.shown()).toEqual(["Passing step: done", "Grouped output: done", "Slow step: stopped", "Skipped step: skipped", "Allowed to fail: skipped", "Failing last step: skipped"]);
  });

  test("read a few lines at a time while it runs: the last line of each read waits, as it may be half written", async () => {
    const r = reader();
    const ls = stepLines(fixture("steps"));
    expect(ls.length).toBe(13);
    // The first read: the first step and its result, and the third step starting, which waits.
    r.w.read(ls.slice(0, 5).join("\n"));
    expect(r.w.seen).toBe(4);
    r.steps.finish(undefined);
    expect(r.sent.at(-1)!.steps.map((s) => `${s.name}: ${s.state}`)).toEqual(["Passing step: done", "Grouped output: done"]);
    // Then the guest sends only the lines past those seen.
    r.w.read(ls.slice(r.w.seen).join("\n"), true);
    expect(r.w.seen).toBe(13);
    expect(r.shown().length).toBe(6);
  });

  test("the job message, the step's own output and lines it doesn't know change nothing", () => {
    const r = reader();
    r.w.read(fixture("steps"), true); // the whole log, not only the step lines
    expect(r.shown()).toEqual(["Passing step: done", "Grouped output: done", "Slow step: done", "Skipped step: skipped", "Allowed to fail: failed", "Failing last step: failed"]);
    const q = reader();
    q.w.read(["hello ::taskbox-step::x", "  Processing step: DisplayName='not at the start'", "[2026-12-09 11:19:56Z INFO StepsRunner] Step result: Something new", "[2026-12-09 11:19:56Z INFO StepsRunner] Processing step: DisplayName=''"].join("\n"), true);
    expect(q.sent).toEqual([]);
  });

  test("job show prints a GitHub job's checklist like any other", () => {
    const r = reader();
    r.w.read(stepLines(fixture("cancelled")).join("\n"), true);
    r.steps.finish(undefined);
    expect(checklist(r.sent.at(-1)!, r.mac.t)).toEqual([
      "✓ Passing step       0 s",
      "✓ Grouped output     0 s",
      "■ Slow step          0 s, stopped",
      "- Skipped step       skipped",
      "- Allowed to fail    skipped",
      "- Failing last step  skipped",
    ]);
  });
});
