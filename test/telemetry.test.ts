// taskbox's own health (src/shell/telemetry.ts, procstats.ts): its memory and CPU read in process, the jobs that
// ended counted once each by how they ended, the work and paired Macs read from the model, the menu app's memory
// read by the pid of its watch, taskbox about's rows, and the warnings (taskbox-memory, app-memory, job-stuck).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aboutLines } from "../src/shell/about.ts";
import { other, read, vmRss } from "../src/shell/procstats.ts";
import { APP_WARN_BYTES, BUCKETS_S, ENGINE_WARN_BYTES, METRICS, Recorder, resultOf, STUCK_MS } from "../src/shell/telemetry.ts";
import { fromAppOnly, localHandler } from "../src/shell/service.ts";
import { listen, request } from "../src/shell/socket.ts";
import { fileBinding } from "../src/shell/setup.ts";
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
    }
    // Elsewhere, RSS only.
    expect(read("win32")).not.toHaveProperty("footprint");
  });

  // In a child of its own: this file's tests run at once in one process, and what the others free or allocate
  // between two readings moves the footprint by tens of MB. A child has nothing else running in it.
  test("a footprint on macOS moves with memory this process holds", async () => {
    if (process.platform !== "darwin") return;
    const script = `import { footprint } from ${JSON.stringify(join(import.meta.dir, "..", "src", "shell", "procstats.ts"))};
      Bun.gc(true);
      const a = footprint();
      const hold = new Float64Array(16e6).fill(1); // 128 MB, touched
      console.log(JSON.stringify({ a, b: footprint(), x: hold[0] }));`;
    const p = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    const out = JSON.parse(await new Response(p.stdout).text()) as { a: number; b: number; x: number };
    expect(await p.exited).toBe(0);
    expect(out.b).toBeGreaterThan(out.a + 100e6);
    expect(out.x).toBe(1);
  });

  test("another process of this user's: a child this test starts, by its pid", async () => {
    const child = Bun.spawn(["/bin/sleep", "5"]);
    try {
      await Bun.sleep(200);
      const o = other(child.pid);
      if (process.platform !== "darwin") return void expect(o).toBeUndefined();
      expect(o!.footprint).toBeGreaterThan(100_000);
      expect(o!.uptime).toBeGreaterThan(0.1);
      expect(o!.uptime).toBeLessThan(30);
      expect(other(0)).toBeUndefined();
    } finally {
      child.kill();
      await child.exited;
    }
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
    const a = mac("box", { clock, appStats: (pid) => (pid === 4242 ? { footprint: 150e6, uptime: 3 * 3600 + 60 } : undefined) });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const rows = async () => aboutLines(await a.agent.about()).filter((l) => /^ {2}(using|jobs|paired) /.test(l));
    expect(await rows()).toEqual([
      "  using      taskbox 50 MB of memory, 2 s of CPU in 10 min; Taskbox.app isn't open",
      "  jobs       0 running, 0 queued; since taskbox started, 0 ended, 0 of them failed",
    ]);
    // Taskbox.app's watch, as the socket hands it over: its pid, and the caller check's word that it is the app.
    const handle = localHandler(a.agent, {} as never, fileBinding(join(a.dir, "b.json"), join(a.dir, "none")), "4.0.0");
    const watch = (pid: number, app: boolean) => handle({ op: "watch", app: true }, () => {}, () => {}, () => {}, { pid, app: () => app });
    const close = await watch(4242, true);
    expect((await rows())[0]).toBe("  using      taskbox 50 MB of memory, 2 s of CPU in 10 min; Taskbox.app 150 MB, open 3 h");
    expect((await a.agent.about()).telemetry!.app).toEqual({ at: clock.t, pid: 4242, uptime: 3 * 3600 + 60, memory: 150e6 });
    // A watch that only says it is the app isn't read.
    const other = await watch(999, false);
    expect((await a.agent.about()).telemetry!.app!.pid).toBe(4242);
    // Closed: not shown.
    (close as () => void)();
    (other as () => void)();
    expect((await a.agent.about()).telemetry).not.toHaveProperty("app");
    // An older Mac's about has none: no rows.
    const { telemetry: _t, ...old } = await a.agent.about();
    expect(aboutLines(old).some((l) => l.startsWith("  using"))).toBe(false);
  });

  test("the app's pid comes from its connection, once the caller check says it is Taskbox.app", async () => {
    const a = mac("box", { clock: new FakeClock(), appStats: (pid) => ({ footprint: 1e6, uptime: pid }) });
    await a.agent.start({ loop: false });
    const short = mkdtempSync("/tmp/tb-tel-"); // short: the socket's path has a length limit
    const sock = join(short, "a.sock");
    const srv = listen(sock, process.getuid!(), localHandler(a.agent, {} as never, {} as never, "x"), () => {}, { needs: fromAppOnly, check: () => undefined });
    try {
      let seen: unknown;
      await request(sock, { op: "watch", app: true }, () => {
        seen = a.agent.telemetry.snapshot(a.agent.model, a.agent.now).app?.pid;
        return false;
      });
      expect(seen).toBe(process.pid);
    } finally {
      srv.stop(true);
      rmSync(short, { recursive: true, force: true });
    }
  });
});

describe("the warnings", () => {
  test("taskbox-memory over 250 MB and app-memory over 200 MB, each naming its process, raised and cleared each turn", async () => {
    const clock = new FakeClock();
    let mem = 80e6;
    let appMem: number | undefined;
    const a = mac("box", { clock, stats: () => ({ ...fakeStats(), footprint: mem }), appStats: () => (appMem ? { footprint: appMem, uptime: 60 } : undefined) });
    await a.agent.start({ loop: false });
    installed(a.agent);
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("taskbox-memory");
    mem = ENGINE_WARN_BYTES + 1;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).toContain("taskbox-memory");
    expect(a.agent.view().self).toMatchObject({ word: "Needs you", detail: say("check.taskbox-memory", { issues: "https://github.com/seams-is/taskbox/issues" }) });
    expect(a.agent.view().self.detail).toContain("background process is using more than 250 MB");
    expect(a.agent.view().self).not.toHaveProperty("action");
    mem = 80e6;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("taskbox-memory");
    expect(a.agent.view().self.word).toBe("Ready");
    // The menu app's, while it is open.
    const closeApp = a.agent.appWatch(7);
    appMem = 150e6;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("app-memory");
    appMem = APP_WARN_BYTES + 1;
    await a.agent.turn();
    expect(a.agent.model.facts.failing).toEqual(["app-memory"]);
    expect(a.agent.view().self.detail).toContain("menu app is using more than 200 MB");
    closeApp();
    await a.agent.turn();
    expect(a.agent.model.facts.failing).not.toContain("app-memory");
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
