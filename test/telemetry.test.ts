// taskbox's own health (src/shell/telemetry.ts, procstats.ts): its memory and CPU read in process, the jobs that
// ended counted once each by how they ended, the work and paired Macs read from the model, the app's own figures
// (app-said), taskbox about's rows, and the two warnings: taskbox-memory and job-stuck, raised and cleared.
import { describe, expect, test } from "bun:test";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aboutLines } from "../src/shell/about.ts";
import { footprint, read, vmRss } from "../src/shell/procstats.ts";
import { APP_STALE_MS, BUCKETS_S, METRICS, Recorder, resultOf, STUCK_MS } from "../src/shell/telemetry.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { answer, installed as engineInstalled, MAC_B, MAC_C, paired } from "./engine-kit.ts";
import { cliFor } from "./cli-kit.ts";
import { FakeClock, fakeStats, installed, mac, settle } from "./shell-kit.ts";
import { say } from "../src/copy/copy.ts";

const M = 60_000;
const job = (id: string, kind: "linux" | "macos" = "linux") => ({ type: "submit" as const, item: { id, kind, shape: "job" as const, memoryGB: 4 } });

describe("this process's own figures", () => {
  test("VmRSS from /proc/self/status, in bytes", () => {
    const text = readFileSync(join(import.meta.dir, "fixtures", "proc-self-status.txt"), "utf8");
    expect(vmRss(text)).toBe(48_212 * 1024);
    expect(vmRss("Name:\tbun\nVmHWM:\t  100 kB\n")).toBeUndefined();
  });

  test("read here: a footprint on macOS, RSS, CPU and uptime that move as they should", () => {
    const a = read();
    expect(a.rss).toBeGreaterThan(1e6);
    expect(a.uptime).toBeGreaterThan(0);
    expect(a.cpu.user + a.cpu.system).toBeGreaterThan(0);
    if (process.platform === "darwin") {
      expect(a.footprint).toBeGreaterThan(1e6);
      expect(a.footprint).toBeLessThan(64e9);
      const hold = new Float64Array(16e6).fill(1); // 128 MB, touched
      expect(footprint()!).toBeGreaterThan(a.footprint! + 100e6);
      expect(hold[0]).toBe(1);
    }
    // Elsewhere, RSS only.
    expect(read("win32")).not.toHaveProperty("footprint");
  });
});

describe("the recorder", () => {
  test("how an item ended, in OTel's words, with taskbox's reason as error.type", () => {
    expect(resultOf({ state: "done", reason: "exit 0" })).toEqual({ result: "success" });
    expect(resultOf({ state: "done", reason: "ended by mac-b" })).toEqual({ result: "success" });
    expect(resultOf({ state: "done", reason: "exit 2" })).toEqual({ result: "failure", error: "exit 2" });
    expect(resultOf({ state: "cancelled", reason: "by mac-b" })).toEqual({ result: "cancellation" });
    expect(resultOf({ state: "denied", reason: "denied by mac-b" })).toEqual({ result: "cancellation" });
    expect(resultOf({ state: "failed", reason: "timed-out" })).toEqual({ result: "timeout", error: "timed-out" });
    expect(resultOf({ state: "failed", reason: "lost: vm" })).toEqual({ result: "error", error: "lost: vm" });
    expect(resultOf({ state: "failed", reason: "interrupted; cleanup also failed" })).toEqual({ result: "error", error: "interrupted" });
    // A job's own words never become an attribute.
    expect(resultOf({ state: "failed", reason: "couldn't fetch ghcr.io/secret/image" })).toEqual({ result: "error", error: "_OTHER" });
  });

  test("OTel's names, once each, and the note's bucket edges", () => {
    expect([...new Set(METRICS.map((m) => m.name))].sort()).toEqual(["cicd.pipeline.run.active", "cicd.pipeline.run.duration", "cicd.pipeline.run.errors", "cicd.worker.count", "process.cpu.time", "process.memory.usage", "process.uptime"]);
    expect([...BUCKETS_S] as number[]).toEqual([60, 300, 900, 3600, 6 * 3600, 24 * 3600]);
  });

  test("each job that ends is counted once, by result, error and duration; the work here is read from the model", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    for (const id of ["j1", "j2"]) a.agent.local(job(id));
    for (const id of ["j3", "j4"]) a.agent.local(job(id, "macos"));
    await settle();
    expect(Object.values(a.agent.model.items).map((i) => i.state)).toEqual(["running", "running", "running", "running"]);
    clock.t += 2 * M;
    const ctx = a.exec.ctx!;
    ctx.report({ type: "item-finished", id: "j1", result: "exit 0" });
    ctx.report({ type: "item-finished", id: "j2", result: "exit 1" });
    ctx.report({ type: "item-lost", id: "j4", reason: "vm" });
    a.agent.local({ type: "cancel", id: "j3" });
    await settle();
    expect(Object.values(a.agent.model.items).map((i) => i.state)).toEqual(["done", "done", "cancelled", "failed"]);
    // Steps after the end change nothing: each end counts once.
    a.agent.apply({ type: "tick" });
    const t = (await a.agent.about()).telemetry!;
    expect(t.jobs.ended).toEqual({ success: 1, failure: 1, cancellation: 1, error: 1 });
    expect(t.jobs.errors).toEqual({ "exit 1": 1, "lost: vm": 1 });
    const two = { count: 2, sum: 2 * 120, buckets: [0, 2, 0, 0, 0, 0, 0] };
    expect(t.jobs.durations).toEqual({ macos: two, linux: two });
    expect(t.jobs.active).toEqual({});
    expect(t.process).toEqual({ pid: process.pid, uptime: 600, memory: 50e6, cpu: { user: 1.5, system: 0.5 } });
    expect(t.workers).toEqual({ available: 0, busy: 0, offline: 0 });
    expect(t.start).toBe(clock.t - 2 * M);
  });

  test("active runs by kind and state (pending is the queue), and paired Macs by reach", () => {
    const b = paired(engineInstalled(), [[MAC_B, "key-b-1"], [MAC_C, "key-c-1"]]);
    answer(b, MAC_B, { capacity: "busy" });
    const base = { holder: "the-box", from: "the-box", queuedAt: b.now, since: b.now, ran: false, memoryGB: 4, shape: "job" as const };
    b.m.items = {
      w: { ...base, id: "w", kind: "linux", state: "waiting" },
      s: { ...base, id: "s", kind: "linux", state: "starting" },
      r: { ...base, id: "r", kind: "macos", state: "running" },
      e: { ...base, id: "e", kind: "host", state: "ending" },
      d: { ...base, id: "d", kind: "host", state: "done" },
    };
    const snap = new Recorder(b.now, fakeStats).snapshot(b.m, b.now);
    expect(snap.jobs.active).toEqual({
      macos: { pending: 0, executing: 1, finalizing: 0 },
      linux: { pending: 1, executing: 1, finalizing: 0 },
      host: { pending: 0, executing: 0, finalizing: 1 },
    });
    // mac-b answered and is busy; mac-c hasn't answered: not reachable.
    expect(snap.workers).toEqual({ available: 0, busy: 1, offline: 1 });
    const later = new Recorder(b.now, fakeStats).snapshot(b.m, b.now + 10 * M);
    expect(later.workers).toEqual({ available: 0, busy: 0, offline: 2 });
  });
});

describe("taskbox about", () => {
  test("says taskbox's memory and CPU, the app's, the work here and the paired Macs answering", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const rows = async () => aboutLines(await a.agent.about()).filter((l) => /^ {2}(using|jobs|paired) /.test(l));
    expect(await rows()).toEqual([
      "  using      taskbox 50 MB of memory, 2 s of CPU in 10 min; Taskbox.app said nothing in the last 3 min (closed, or older than this taskbox)",
      "  jobs       0 running, 0 queued; since taskbox started, 0 ended, 0 of them failed",
    ]);
    const c = cliFor(a.agent);
    expect(await c.io.call({ op: "app-said", footprint: 210e6, uptime: 3 * 3600 + 60, pid: 4242 })).toMatchObject({ ok: true });
    expect((await rows())[0]).toBe("  using      taskbox 50 MB of memory, 2 s of CPU in 10 min; Taskbox.app 210 MB, open 3 h");
    expect((await a.agent.about()).telemetry!.app).toEqual({ at: clock.t, pid: 4242, uptime: 3 * 3600 + 60, memory: 210e6 });
    // Older than 3 min: closed, or stuck, so not shown.
    clock.t += APP_STALE_MS + 1;
    expect((await a.agent.about()).telemetry).not.toHaveProperty("app");
    // An older Mac's about has none: no rows.
    const { telemetry: _t, ...old } = await a.agent.about();
    expect(aboutLines(old).some((l) => l.startsWith("  using"))).toBe(false);
  });

  test("app-said takes only numbers it can believe", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const c = cliFor(a.agent);
    for (const bad of [{}, { footprint: "1", uptime: 1, pid: 1 }, { footprint: -1, uptime: 1, pid: 1 }, { footprint: 1, uptime: Infinity, pid: 1 }, { footprint: 1, uptime: 1, pid: 0 }, { footprint: 1, uptime: 1, pid: 1.5 }, { footprint: 2 ** 51, uptime: 1, pid: 1 }]) {
      const r = await c.io.call({ op: "app-said", ...bad });
      expect(r).toMatchObject({ ok: false });
      expect(String(r.why)).toContain("Taskbox.app sent figures of itself that taskbox can't take");
    }
    expect(a.agent.telemetry.app).toBeUndefined();
  });
});

describe("the warnings", () => {
  test("taskbox-memory: the engine's or the app's footprint over 1 GB, raised and cleared each turn", async () => {
    const clock = new FakeClock();
    let mem = 80e6;
    const a = mac("box", { clock, stats: () => ({ ...fakeStats(), footprint: mem }) });
    await a.agent.start({ loop: false });
    installed(a.agent);
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("taskbox-memory");
    mem = 1.2e9;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).toContain("taskbox-memory");
    expect(a.agent.view().self).toMatchObject({ word: "Needs you", detail: say("check.taskbox-memory", { issues: "https://github.com/seams-is/taskbox/issues" }) });
    expect(a.agent.view().self).not.toHaveProperty("action");
    mem = 80e6;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("taskbox-memory");
    expect(a.agent.view().self.word).toBe("Ready");
    // The app's, while it is fresh: a stale figure no longer warns.
    expect(a.agent.saidApp({ footprint: 2e9, uptime: 60, pid: 7 })).toEqual({ ok: true });
    await a.agent.turn();
    expect(a.agent.model.facts.failing).toContain("taskbox-memory");
    clock.t += APP_STALE_MS + 1;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("taskbox-memory");
  });

  test("job-stuck: a running job with no output and no step for 60 min, named, cleared by new output", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("quiet"));
    await settle();
    const ctx = a.exec.ctx!;
    ctx.report({ type: "item-beat", id: "quiet", until: clock.t + 4 * STUCK_MS });
    await settle();
    clock.t += STUCK_MS - M;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("job-stuck");
    clock.t += 2 * M;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).toContain("job-stuck");
    expect(a.agent.model.facts.stuck).toEqual(["quiet"]);
    expect(a.agent.model.items.quiet!.state).toBe("running"); // a warning only: it holds nothing and ends nothing
    const named = say("check.job-stuck-named", { id: "quiet" });
    expect(a.agent.view().self).toMatchObject({ word: "Needs you", detail: named });
    const c = cliFor(a.agent);
    expect((await c.io.call({ op: "checks" })).lines).toEqual([`box: ${named}`]);
    // A line in its log, as its executor writes it, clears it at the next turn.
    const log = folderIn(ctx.dir("quiet")).log;
    writeFileSync(log, "frame 12 of 400\n");
    utimesSync(log, clock.t / 1000, clock.t / 1000);
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("job-stuck");
    expect(a.agent.view().self.word).toBe("Running");
    // A step it reports counts too.
    clock.t += STUCK_MS + M;
    ctx.report({ type: "item-progress", id: "quiet", progress: { steps: [{ name: "Render", state: "doing", at: clock.t }] } });
    await settle();
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("job-stuck");
  });

  test("a check raised by the host stands through a turn whose host facts didn't come", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.host.f.failing = ["clock"];
    await a.agent.turn();
    a.host.facts = async () => {
      throw new Error("no answer");
    };
    await a.agent.turn();
    expect(a.agent.model.facts.failing).toEqual(["clock"]);
  });

  test("an older Mac that doesn't know these checks names the id and says to update", async () => {
    const { headline } = await import("../src/engine/index.ts");
    const h = headline({ name: "mac-b", account: "x", version: "4.0.0", protocol: 1, sleeps: false, install: "installed", admission: "open", generation: 0, health: "needs-you", failing: ["some-newer-check"], capacity: "idle", fullKinds: [], outsideVms: 0, items: [] });
    expect(h).toMatchObject({ word: "Needs you", action: "Update" });
    expect(h.detail).toContain('"some-newer-check"');
  });
});
