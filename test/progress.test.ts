// A job's checklist: the line protocol and its limits (src/shell/work/progress.ts), both executors' setup
// steps ahead of the job's own, the engine's item-progress (shown, never stored), and what the CLI prints.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installed, H, M, S } from "./engine-kit.ts";
import { type Fact, headline, type JobProgress, progressText, status, stored } from "../src/engine/index.ts";
import { Steps } from "../src/shell/work/progress.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { sha256, SOURCE_FILE } from "../src/shell/work/order.ts";
import { NOTE } from "../src/shell/work/folder.ts";
import { checklist, took } from "../src/shell/main.ts";
import { FakeMac, item, of, rig } from "./work-fake.ts";

// A Steps on a fake clock: what it reports, and the notes it writes to the job's log.
function steps() {
  const mac = new FakeMac();
  const sent: JobProgress[] = [];
  const notes: string[] = [];
  const ctx = { report: (f: Fact) => f.type === "item-progress" && sent.push(f.progress) } as never;
  const s = new Steps("j", ctx, mac, (l) => notes.push(l));
  return { mac, s, sent, notes, last: () => sent.at(-1)! };
}

describe("the line protocol", () => {
  test("a step starts, the one before it is done; step-end marks one failed or skipped; exit closes the last", async () => {
    const t = steps();
    expect(t.s.line("::workshop-step::Fetch dependencies")).toBe(true);
    await t.mac.advance(5 * S);
    t.s.line("::workshop-step::Build");
    await t.mac.advance(5 * S);
    t.s.line("::workshop-step-end::skipped");
    t.s.line("::workshop-step::Test");
    t.s.line("::workshop-step-end::failed");
    t.s.line("::workshop-step::Package");
    t.s.finish(true);
    expect(t.last().steps.map((s) => `${s.name}: ${s.state}`)).toEqual(["Fetch dependencies: done", "Build: skipped", "Test: failed", "Package: done"]);
    expect(t.notes).toEqual(["workshop: step 1: Fetch dependencies", "workshop: step 2: Build", "workshop: step 2 (Build) skipped", "workshop: step 3: Test", "workshop: step 3 (Test) failed", "workshop: step 4: Package"]);
    expect(t.last().steps[0]).toMatchObject({ at: t.mac.t - 10 * S, end: t.mac.t - 5 * S });
  });

  test("an exit that isn't 0 fails the open step; an ordinary line is the job's own", () => {
    const t = steps();
    t.s.line("::workshop-step::Test");
    expect(t.s.line("ok 1 - ::workshop-step::not at the start")).toBe(false);
    expect(t.s.line("::workshop-step::")).toBe(false); // no name: the job's own line, as it was
    t.s.finish(false);
    expect(t.last().steps).toMatchObject([{ name: "Test", state: "failed" }]);
  });

  test("GitHub's ::group:: and ::endgroup:: are steps too", () => {
    const t = steps();
    t.s.line("::group::Install");
    t.s.line("::endgroup::");
    t.s.line("::group::Run tests\r");
    t.s.finish(true);
    expect(t.last().steps.map((s) => `${s.name}: ${s.state}`)).toEqual(["Install: done", "Run tests: done"]);
  });

  test("a percentage is a whole number from 0 to 100, with text; anything else is ignored", () => {
    const t = steps();
    t.s.line("::workshop-progress::40 Frame 160 of 400");
    expect(t.last()).toMatchObject({ percent: 40, text: "Frame 160 of 400" });
    for (const bad of ["101", "-1", "4.5", "lots", ""]) expect(t.s.line(`::workshop-progress::${bad}`)).toBe(true);
    t.s.finish(true);
    expect(t.last()).toMatchObject({ percent: 40, text: "Frame 160 of 400" });
    expect(t.notes).toEqual(["workshop: 40%, Frame 160 of 400"]);
  });

  test("names are made plain and cut to 80 characters", () => {
    const t = steps();
    t.s.line(`::workshop-step::\u001b[31mred\u001b[0m\tand ${"x".repeat(200)}`);
    t.s.finish(true);
    const name = t.last().steps[0]!.name;
    expect(name.length).toBe(80);
    expect(name.startsWith("red and xx")).toBe(true);
    expect(/[\u0000-\u001f]/.test(name)).toBe(false);
  });

  test("a job that spams: 100 steps listed, the rest counted, and one report every 2 s at most", async () => {
    const t = steps();
    for (let i = 1; i <= 50_000; i++) t.s.line(`::workshop-step::step ${i}`);
    expect(t.sent.length).toBe(1);
    await t.mac.advance(2 * S);
    expect(t.sent.length).toBe(2);
    expect(t.last().steps.length).toBe(100);
    expect(t.last().more).toBe(49_900);
    expect(t.notes.at(-1)).toBe("workshop: step 50000: step 50000");
    expect(JSON.stringify(t.last()).length).toBeLessThan(20_000);
    t.s.stop();
    t.s.line("::workshop-step::after");
    await t.mac.advance(10 * S);
    expect(t.sent.length).toBe(2);
  });
});

const sent = (root: string, id: string, bytes = "tar") => {
  mkdirSync(join(root, "items", id), { recursive: true });
  writeFileSync(join(root, "items", id, SOURCE_FILE), bytes);
  return { commit: "abc1234", size: bytes.length, sha256: sha256(Buffer.from(bytes)) };
};

describe("the executors", () => {
  test("a host job: unpacking its code is the first step, its own steps follow, and its markers are notes in its log", async () => {
    const r = rig();
    r.items.set("h1", item("h1"));
    r.orders.set("h1", { source: sent(r.root, "h1"), command: ["ci"] });
    r.mac.commands.set("ci", (_a, c) => {
      c.line(STARTED);
      c.line("::workshop-step::Build");
      c.line("compiling");
      c.line("::workshop-step::Test");
      c.exit({ code: 1 });
    });
    await r.work.handle({ do: "start-item", id: "h1" });
    await r.mac.advance(0);
    const last = of(r, "item-progress").at(-1)!;
    expect(last.progress.steps.map((s) => `${s.name}: ${s.state}`)).toEqual(["Unpack the code: done", "Build: done", "Test: failed"]);
    // The checklist reaches the engine before the result.
    expect(r.events.findIndex((e) => e === last)).toBeLessThan(r.events.findIndex((e) => e.type === "item-finished"));
    expect(r.lines).toEqual([["h1", "compiling"]]);
    const log = readFileSync(r.work.logOf("h1"), "utf8");
    expect(log).toContain(`${NOTE}workshop: step 2: Build\ncompiling\n`);
    expect(log).not.toContain("::workshop-step::");
    // The step names stay in the job's log: the Mac's own log never has them.
    expect(r.logs.join("\n")).not.toContain("Build");
  });

  test("a VM job: making and starting its VM and sending its code are steps ahead of its own", async () => {
    const r = rig();
    r.items.set("j1", item("j1", { kind: "linux", memoryGB: 4 }));
    r.orders.set("j1", { image: "ghcr.io/cirruslabs/ubuntu:latest", source: sent(r.root, "j1"), command: ["make"] });
    r.mac.images.add("ghcr.io/cirruslabs/ubuntu:latest");
    r.mac.commands.set("make", (_a, c) => (c.line(STARTED), c.line("::workshop-step::Test"), c.exit({ code: 0 })));
    const started = r.work.handle({ do: "start-item", id: "j1", vm: "wk-j1" });
    await r.mac.advance(10_000);
    await started;
    await r.mac.advance(0);
    expect(of(r, "item-progress").at(-1)!.progress.steps.map((s) => `${s.name}: ${s.state}`)).toEqual(["Make the VM: done", "Start the VM: done", "Send the code in: done", "Test: done"]);
  });

  test("a VM job whose image downloads first: the download is its first step", async () => {
    const r = rig();
    r.items.set("j2", item("j2", { kind: "linux" }));
    r.orders.set("j2", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["make"] });
    r.mac.pullDoes = (_a, c) => {
      c.line("pulling manifest...");
      c.line("pulling disk (3.1 GB compressed)...");
      c.line("40%");
      r.mac.images.add("ghcr.io/cirruslabs/ubuntu:latest");
      c.exit({ code: 0 });
    };
    r.mac.commands.set("make", (_a, c) => (c.line(STARTED), c.exit({ code: 0 })));
    const started = r.work.handle({ do: "start-item", id: "j2", vm: "wk-j2" });
    await r.mac.advance(10_000);
    await started;
    await r.mac.advance(0);
    expect(of(r, "item-progress").at(-1)!.progress.steps.map((s) => s.name)).toEqual(["Download the Linux image", "Make the VM", "Start the VM"]);
  });

  test("a VM that won't start fails its step, and the checklist says so", async () => {
    const r = rig();
    r.items.set("j3", item("j3", { kind: "linux" }));
    r.orders.set("j3", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["x"] });
    r.mac.images.add("ghcr.io/cirruslabs/ubuntu:latest");
    r.mac.tartFails.set("clone", "no such image");
    await r.work.handle({ do: "start-item", id: "j3", vm: "wk-j3" });
    await r.mac.advance(0);
    expect(of(r, "item-progress").at(-1)!.progress.steps).toMatchObject([{ name: "Make the VM", state: "failed" }]);
  });
});

describe("the engine", () => {
  const progress: JobProgress = { steps: [{ name: "Build", state: "done", at: 1, end: 2 }, { name: "Test", state: "doing", at: 2 }], percent: 40, text: "3 of 8" };

  test("W.progress: shown while it runs, in every Mac's status, never stored, and it moves nothing", () => {
    const b = installed();
    b.submit({ id: "j1" });
    b.ok({ type: "item-up", id: "j1" });
    const r = b.ok({ type: "item-progress", id: "j1", progress });
    expect(r.fired).toEqual(["W.progress(j1)"]);
    expect(b.m.items.j1!.state).toBe("running");
    expect(status(b.m, b.now).items[0]).toMatchObject({ step: "Test", n: 2, percent: 40, text: "3 of 8" });
    expect(JSON.stringify(stored(b.m))).not.toContain("Test");
    expect(progressText(status(b.m, b.now).items[0]!)).toBe("step 2, Test, 40%, 3 of 8");
    expect(headline(status(b.m, b.now)).detail).toContain("j1: step 2, Test, 40%, 3 of 8");
  });

  test("a checklist past its limits is refused", () => {
    const b = installed();
    b.submit({ id: "j1" });
    b.ok({ type: "item-up", id: "j1" });
    const many = Array.from({ length: 101 }, (_, i) => ({ name: `s${i}`, state: "done" as const, at: 1 }));
    b.no({ type: "item-progress", id: "j1", progress: { steps: many } }, /at most 100/);
    b.no({ type: "item-progress", id: "j1", progress: { steps: [{ name: "x".repeat(81), state: "doing", at: 1 }] } }, /1 to 80/);
    b.no({ type: "item-progress", id: "j1", progress: { steps: [], percent: 101 } }, /0 to 100/);
  });

  test("past 100 steps the open one is only counted; a step still open as the job is cancelled is stopped", () => {
    const b = installed();
    b.submit({ id: "j1" });
    b.ok({ type: "item-up", id: "j1" });
    b.ok({ type: "item-progress", id: "j1", progress: { steps: [{ name: "a", state: "done", at: 1, end: 2 }], more: 7 } });
    expect(status(b.m, b.now).items[0]).toMatchObject({ n: 8 });
    expect(status(b.m, b.now).items[0]!.step).toBeUndefined();
    b.ok({ type: "item-progress", id: "j1", progress });
    b.ok({ type: "cancel", id: "j1", by: b.me() });
    b.ok({ type: "cleaned-up", id: "j1" });
    expect(b.m.items.j1!.progress!.steps[1]).toMatchObject({ state: "stopped", end: b.now });
    expect(status(b.m, b.now).items[0]!.step).toBeUndefined();
    expect(b.no({ type: "item-progress", id: "j1", progress }, /came after item j1 had moved on/).refused).toMatchObject({ bug: false, late: true });
  });
});

describe("the CLI's checklist", () => {
  test("each step with how long it took, the open one so far, and the percentage", () => {
    const now = 20 * M;
    const p: JobProgress = {
      steps: [
        { name: "Make the VM", state: "done", at: 0, end: 20 * S },
        { name: "Build", state: "done", at: M, end: 10 * M },
        { name: "Lint", state: "skipped", at: 10 * M, end: 10 * M },
        { name: "Test", state: "doing", at: 18 * M },
      ],
      more: 2,
      percent: 62,
      text: "Frame 248 of 400",
    };
    expect(checklist(p, now)).toEqual(["✓ Make the VM  20 s", "✓ Build        9 min", "- Lint         skipped", "▸ Test         2 min so far", "… and 2 more steps, in its log", "62%, Frame 248 of 400"]);
    expect(took(2 * H + 5 * M)).toBe("2 h 5 min");
  });
});
