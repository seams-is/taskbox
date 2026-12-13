// The background process: it owns the model, saves each change before acting on it, runs effects through
// executors and takes their facts back, and recovers after a crash, power cut or reboot as the spec says.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock, FakeExecutor, installed, mac, settle, yes } from "./shell-kit.ts";
import { DAMAGED_KEPT_MS, prevOf } from "../src/shell/store.ts";
import { TURN_MS, WOKE_MS } from "../src/shell/agent.ts";
import { FILES_KEPT_MS, KEPT_MS } from "../src/engine/index.ts";

const job = (id: string, memoryGB = 4) => ({ type: "submit" as const, item: { id, kind: "linux" as const, shape: "job" as const, memoryGB } });

describe("the agent", () => {
  test("a job runs through the executor and its facts come back: Waiting, Starting, Running, Ending, Done", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start();
    installed(a.agent);
    const r = a.agent.local(job("j1"), undefined, { command: ["make"] });
    expect(r.ok).toBe(true);
    await settle();
    expect(a.exec.seen.map((e) => e.do)).toEqual(["delete-stale-runners", "start-item"]);
    expect(a.exec.ctx!.payload("j1")).toEqual({ command: ["make"] });
    expect(a.agent.model.items.j1!.state).toBe("running");
    a.exec.ctx!.report({ type: "item-finished", id: "j1", result: "exit 0" });
    await settle();
    expect(a.agent.model.items.j1!.state).toBe("done");
    expect(a.agent.model.items.j1!.reason).toBe("exit 0");
    expect(a.agent.view().self.word).toBe("Ready");
  });

  test("every change is on disk before any effect runs, written whole", async () => {
    const clock = new FakeClock();
    const exec = new FakeExecutor(false);
    const a = mac("box", { clock, exec });
    await a.agent.start();
    installed(a.agent);
    await settle();
    exec.seen.length = 0;
    a.agent.local(job("j1"));
    const path = a.agent.d.paths.state;
    const onDisk = JSON.parse(readFileSync(path, "utf8"));
    expect(exec.seen).toEqual([]); // not yet: effects run after the save
    expect(onDisk.model.items.j1.state).toBe("starting");
    expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
    await settle();
    expect(exec.seen.map((e) => e.do)).toEqual(["start-item"]);
  });

  test("after a crash: work whose VM is gone is Failed interrupted, never rerun; waiting work carries on; the restart is counted", async () => {
    const clock = new FakeClock();
    const exec = new FakeExecutor();
    const a = mac("box", { clock, exec });
    await a.agent.start();
    installed(a.agent);
    a.agent.local(job("gone", 20));
    a.agent.local(job("kept", 20));
    a.agent.local(job("queued", 20)); // no room: a 48 GB VM budget on 64 GB
    await settle();
    expect(a.agent.model.items.queued!.state).toBe("waiting");
    // The process dies without a clean stop; "gone"'s VM died with it, "kept"'s still runs.
    exec.running.delete("gone");
    const b = mac("box", { clock, dir: a.dir, key: a.key, exec, host: a.host });
    await b.agent.start({ loop: false });
    await settle();
    expect(b.agent.model.items.gone!.state).toBe("failed");
    expect(b.agent.model.items.gone!.reason).toBe("interrupted");
    expect(b.agent.model.items.kept!.state).toBe("running");
    expect(b.agent.model.items.queued!.state).toBe("running"); // room freed: it starts
    expect(b.agent.shell.starts).toHaveLength(1);
    expect(exec.seen.filter((e) => e.do === "start-item" && e.id === "gone")).toHaveLength(1);
  });

  test("a job that never fits doesn't flap or flood the log: each look at the host finds no room, and the job waits longer each time", async () => {
    const clock = new FakeClock();
    // The executor's own check, as host.ts and vm.ts make it: no room each time, whatever the engine counted.
    const exec = new FakeExecutor(false);
    let looks = 0;
    exec.handle = async (e, ctx) => {
      exec.ctx = ctx;
      if (e.do === "start-item") looks++, ctx.report({ type: "item-no-room", id: e.id, why: "VM budget full: 40 of 48 GB used by running VMs" });
    };
    const a = mac("box", { clock, exec });
    await a.agent.start();
    installed(a.agent);
    a.agent.local(job("big", 8), undefined, { command: ["make"] });
    await clock.advance(10 * 60_000);
    // 10 min: tried at 0 s, then 15, 30, 60 and 120 s apart, never more than once a turn.
    expect(looks).toBeLessThanOrEqual(8);
    expect(a.logs.filter((l) => l.includes("no room yet"))).toHaveLength(1);
    expect(a.agent.model.items.big!.state).toBe("waiting");
    a.agent.stop();
  });

  test("a reboot or a clean stop isn't a crash; three crashes in 6 h read Failing", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.stop();
    let b = mac("box", { clock, dir: a.dir, key: a.key, host: a.host });
    await b.agent.start({ loop: false });
    expect(b.agent.shell.starts).toHaveLength(0);
    a.host.bootId = "boot-2";
    b = mac("box", { clock, dir: a.dir, key: a.key, host: a.host });
    await b.agent.start({ loop: false });
    expect(b.agent.shell.starts).toHaveLength(0);
    for (let i = 0; i < 3; i++) {
      b = mac("box", { clock, dir: a.dir, key: a.key, host: a.host });
      await b.agent.start({ loop: false });
    }
    expect(b.agent.shell.starts).toHaveLength(3);
    expect(b.agent.view().self.word).toBe("Needs you");
    expect(b.agent.view().self.action).toBe("Report a bug");
  });

  test("a damaged state file is kept aside and the state comes from the copy saved before it; the person is told once, nothing needs them, and Workshop deletes the copy after 30 days", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("j1"));
    await settle();
    a.agent.stop();
    const dir = a.agent.d.paths.dir;
    writeFileSync(a.agent.d.paths.state, '{"v":1,"model":');
    const b = mac("box", { clock, dir: a.dir, key: a.key });
    await b.agent.start({ loop: false });
    expect(b.agent.model.install.state).toBe("installed");
    expect(b.agent.model.items.j1!.state).toBe("failed"); // recovered, then interrupted at start, as after any crash
    const kept = readdirSync(dir).filter((f) => f.startsWith("state.damaged-"));
    expect(kept).toEqual([`state.damaged-${new Date(clock.now()).toISOString().replace(/[:.]/g, "-")}.json`]);
    expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe('{"v":1,"model":');
    expect(b.agent.started.why).toBe("its saved state was damaged: recovered from the copy before it");
    expect(b.notices[0]).toStartWith("Workshop's saved state on this Mac was damaged, so it went back to the copy saved just before");
    expect(b.notices[0]).toContain(join(dir, kept[0]!));
    expect(b.notices[0]).toContain("a bug to report at");
    expect(b.logs.join("\n")).toContain("isn't JSON");
    expect(b.notices).toHaveLength(1);
    expect(b.notices[0]).toContain("kept for 30 days");
    expect(b.notices[0]).not.toContain("delete");
    expect(b.agent.notices.map((n) => n.text)).toEqual([b.notices[0]!]);
    await b.agent.turn();
    expect(b.agent.model.facts.failing).toEqual([]);
    expect(b.agent.view().self.word).toBe("Ready");
    expect(b.agent.view().needsYou).toEqual([]);
    // Kept 30 days from when it was kept, then Workshop deletes it by itself.
    clock.t += DAMAGED_KEPT_MS - 1000;
    await b.agent.turn();
    expect(existsSync(join(dir, kept[0]!))).toBe(true);
    clock.t += 2000;
    await b.agent.turn();
    expect(existsSync(join(dir, kept[0]!))).toBe(false);
    expect(b.logs.join("\n")).toContain("a damaged state file is kept 30 days");
  });

  test("when the copy before it is damaged too, Workshop starts afresh, keeps both, and says to set up and pair again", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.stop();
    const { state, dir } = a.agent.d.paths;
    writeFileSync(state, "\0\0\0");
    writeFileSync(prevOf(state), '{"v":1,"model":{}}');
    const b = mac("box", { clock, dir: a.dir, key: a.key });
    await b.agent.start({ loop: false });
    expect(b.agent.model.install.state).toBe("not-installed");
    expect(readdirSync(dir).filter((f) => f.startsWith("state.damaged-")).sort()).toHaveLength(2);
    expect(b.agent.started.why).toBe("its saved state was damaged: started afresh");
    expect(b.notices[0]).toContain("so Workshop started afresh: the jobs it held are gone, and this Mac needs setting up and pairing again in Workshop");
    // It runs, and saves again: the next start reads it.
    b.agent.stop();
    const c = mac("box", { clock, dir: a.dir, key: a.key });
    await c.agent.start({ loop: false });
    expect(c.agent.started.why).toBe("restarted");
  });

  test("each save keeps the one before it beside the state", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    const { state } = a.agent.d.paths;
    const before = readFileSync(state, "utf8");
    installed(a.agent);
    const last = readFileSync(state, "utf8");
    a.agent.local(job("j1"));
    expect(readFileSync(prevOf(state), "utf8")).toBe(last);
    expect(readFileSync(prevOf(state), "utf8")).not.toBe(before);
  });

  test("the Mac sleeps mid-job: the first step after waking tells the engine, so the job runs on, and paired Macs are read again", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start();
    installed(a.agent);
    a.agent.local(job("j1"));
    await settle();
    await clock.advance(30_000);
    expect(a.agent.model.items.j1!.state).toBe("running");
    clock.sleepFor(2 * 3600_000);
    await clock.advance(TURN_MS);
    expect(a.agent.model.items.j1!.state).toBe("running");
    expect(a.agent.model.facts.slept).toEqual([{ at: clock.now(), ms: 2 * 3600_000 }]);
    expect(a.logs.join("\n")).toContain("this Mac slept or its clock jumped: 7200 s without a turn");
    expect(a.agent.view().self.word).toBe("Running");
    // A short gap is no sleep.
    await clock.advance(WOKE_MS);
    expect(a.agent.model.facts.slept).toHaveLength(1);
  });

  test("a finished job's folder goes 7 days after it ends, and its record 30 days after; asking for its log or outputs in between says why they're gone", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("j1"), undefined, { command: ["make"] });
    await settle();
    const dir = a.exec.ctx!.dir("j1");
    writeFileSync(join(dir, "log"), "built\n");
    a.exec.ctx!.report({ type: "item-finished", id: "j1", result: "exit 0" });
    await settle();
    expect(a.agent.logOf("j1", 0)).toMatchObject({ ok: true, text: "built\n" });
    clock.t += FILES_KEPT_MS + 1;
    await a.agent.turn();
    await settle();
    expect(existsSync(dir)).toBe(false);
    expect(a.agent.model.items.j1).toMatchObject({ state: "done", filesGone: true });
    const why = "j1 ended more than 7 days ago, so its log and outputs were deleted: Workshop keeps them 7 days after a job ends. Run the job again to get them.";
    expect(a.agent.logOf("j1", 0)).toEqual({ ok: false, why });
    expect(a.agent.outputsOf("j1")).toEqual({ ok: false, why });
    clock.t += KEPT_MS;
    await a.agent.turn();
    expect(a.agent.model.items.j1).toBeUndefined();
    expect(JSON.parse(readFileSync(a.agent.d.paths.state, "utf8")).model.items).toEqual({});
  });

  test("L1: a folder whose deletion was lost when the process died goes at the next start; live work's stays", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("old"), undefined, { command: ["make"] });
    a.agent.local(job("live"), undefined, { command: ["make"] });
    await settle();
    a.exec.ctx!.report({ type: "item-finished", id: "old", result: "exit 0" });
    await settle();
    clock.t += FILES_KEPT_MS + 1;
    a.exec.ctx!.report({ type: "item-beat", id: "live", until: clock.t + 60_000 });
    await a.agent.turn();
    await settle();
    expect(a.agent.model.items.old).toMatchObject({ filesGone: true });
    // The process died after the save, before the deletion ran; and a folder whose record was pruned is left too.
    const items = a.agent.d.paths.items;
    for (const id of ["old", "pruned"]) mkdirSync(join(items, id), { recursive: true }), writeFileSync(join(items, id, "log"), "secret\n");
    expect(existsSync(join(items, "live"))).toBe(true);
    const b = mac("box", { clock, dir: a.dir, key: a.key, exec: a.exec, host: a.host });
    await b.agent.start({ loop: false });
    expect(readdirSync(items).sort()).toEqual(["live"]);
    expect(b.logs.join("\n")).toContain("deleted 2 job folders whose jobs are gone or whose files were due to go: old, pruned");
  });

  test("L7: a slow turn isn't a sleep: an observer that hangs is left behind, and no woke is sent", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start();
    installed(a.agent);
    let asked = 0;
    Object.assign(a.exec, { observe: () => (asked++, new Promise(() => {})) }); // tart list, hung for good
    await clock.advance(5 * 60_000);
    expect(a.agent.model.facts.slept).toBeUndefined();
    expect(a.logs.join("\n")).not.toContain("slept");
    // Asked once, and logged once, though every turn waits on it.
    expect(asked).toBe(1);
    expect(a.logs.filter((l) => l.includes("no answer within 20 s"))).toHaveLength(1);
    // The turns still tick: the engine's heartbeat is fresh.
    expect(a.agent.model.facts.beat!.until).toBeGreaterThan(clock.now());
    // A real sleep is still one.
    clock.sleepFor(3600_000);
    await clock.advance(TURN_MS);
    expect(a.agent.model.facts.slept).toEqual([{ at: clock.now(), ms: 3600_000 }]);
  });

  test("an observer that keeps failing the same way is logged once, then again only when why changes", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start();
    installed(a.agent);
    let why = "ENOENT: tart isn't installed";
    Object.assign(a.exec, { observe: async () => Promise.reject(new Error(why)) });
    await clock.advance(5 * 60_000);
    const lines = () => a.logs.filter((l) => l.startsWith("fake couldn't list what runs"));
    expect(lines()).toEqual(["fake couldn't list what runs: ENOENT: tart isn't installed"]);
    why = "tart crashed";
    await clock.advance(60_000);
    expect(lines()).toHaveLength(2);
    // It answers again, then fails the first way: that is news again.
    Object.assign(a.exec, { observe: async () => ({}) });
    await clock.advance(TURN_MS);
    why = "ENOENT: tart isn't installed";
    Object.assign(a.exec, { observe: async () => Promise.reject(new Error(why)) });
    await clock.advance(60_000);
    expect(lines()).toHaveLength(3);
  });

  test("an agent driven by hand (no turns) never takes a gap for a sleep", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("j1"));
    await settle();
    clock.t += 3600_000;
    await a.agent.turn();
    await settle();
    expect(a.agent.model.facts.slept).toBeUndefined();
    expect(a.agent.model.items.j1).toMatchObject({ state: "failed", reason: "timed-out" });
  });

  test("a state from an earlier candidate loads without the setup step and offer since cut", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.stop();
    const saved = JSON.parse(readFileSync(a.agent.d.paths.state, "utf8"));
    saved.model.install.setup.permissions = { state: "waiting-on-you", detail: "old" };
    saved.model.settings.offers.gui = true;
    writeFileSync(a.agent.d.paths.state, JSON.stringify(saved));
    const b = mac("box", { clock, dir: a.dir, key: a.key });
    await b.agent.start({ loop: false });
    expect(Object.keys(b.agent.model.install.setup)).not.toContain("permissions");
    expect(b.agent.model.settings.offers).not.toHaveProperty("gui");
    expect(b.agent.model.install.state).toBe("installed");
  });

  test("a half-written temp file from a power cut is ignored; the last whole state loads", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    writeFileSync(`${a.agent.d.paths.state}.tmp-99999`, '{"v":1,"mo');
    const b = mac("box", { clock, dir: a.dir, key: a.key });
    await b.agent.start({ loop: false });
    expect(b.agent.model.install.state).toBe("installed");
  });

  test("the turn feeds time and facts: a lease runs out, a heartbeat that stops reads Failing", async () => {
    const clock = new FakeClock();
    const exec = new FakeExecutor(false);
    const a = mac("box", { clock, exec });
    await a.agent.start();
    installed(a.agent);
    a.agent.local(job("slow"));
    await settle();
    exec.ctx!.report({ type: "item-up", id: "slow" });
    await settle();
    await clock.advance(3 * 60_000 + 6_000); // Running's lease is 3 min without a beat
    expect(a.agent.model.items.slow!.state).toBe("ending");
    expect(a.agent.model.items.slow!.ending?.reason).toBe("timed-out");
    expect(a.agent.model.facts.beat!.until).toBeGreaterThan(clock.now());
  });

  test("a start nothing here can run fails at once rather than waiting out its lease", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    a.agent.d.executors.splice(0);
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("j"));
    await settle();
    await settle();
    expect(a.agent.model.items.j!.state).toBe("failed");
    expect(a.agent.model.items.j!.reason).toBe("prestart");
  });

  test("an executor may report only work facts", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.ctx.report({ type: "pause" } as never);
    await settle();
    expect(a.agent.model.admission.state).toBe("open");
    expect(a.logs.some((l) => /isn't a work fact/.test(l))).toBe(true);
  });

  test("a refused fact is logged as a bug line with the state it met", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    a.agent.local(job("j1"));
    await settle();
    a.agent.ctx.report({ type: "item-up", id: "j1" }); // already running: nothing declares this
    await settle();
    expect(a.logs).toContainEqual(expect.stringMatching(/^bug: item-up refused from item j1 running: /));
  });

  test("halt: the loops stop, every executor ends what it runs, and the log says which work", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start();
    installed(a.agent);
    a.agent.local(job("j1"));
    await settle();
    await a.agent.halt("its app is gone");
    expect(a.exec.halted).toBe(1);
    expect(a.logs).toContainEqual("its app is gone: stopping j1; each fails as interrupted when Workshop next starts");
    expect(a.agent.shell.running).toBe(false);
    const turns = a.host.reads;
    await clock.advance(30_000);
    expect(a.host.reads).toBe(turns);
  });

  test("a payload is kept only for an item the engine took", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    const r = a.agent.local(job("j"), undefined, { command: ["x"] }); // not set up: refused
    expect(r.ok).toBe(false);
    expect(existsSync(join(a.agent.d.paths.items, "j"))).toBe(false);
  });

  test("remove does the user's part and ends Not installed, announced", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    expect(a.agent.local({ type: "remove" }).ok).toBe(false);
    expect(a.agent.local({ type: "remove" }, await yes(a, "remove", "box")).ok).toBe(true);
    await settle();
    await settle();
    expect(a.agent.model.install.state).toBe("not-installed");
    expect(a.logs).toContain("unregistered");
  });
});
