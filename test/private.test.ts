// Private jobs: only the Mac that sent one sees what it is about (its steps, log and outputs); every Mac still
// sees that it runs, its size, who sent it and how far it has got. The engine's part (invariant 18), the
// agent's (who reads, what's kept, what the Mac's log says) and the executors'.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkInvariants, type JobProgress, PRIVATE_FILES_KEPT_MS, status, step } from "../src/engine/index.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { sha256, SOURCE_FILE } from "../src/shell/work/order.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { ALL_OFFERS, H, installed, MAC_B, paired } from "./engine-kit.ts";
import { confirm, FakeClock, installed as ready, mac, Net, settle, id } from "./shell-kit.ts";
import { item, rig } from "./work-fake.ts";

const progress: JobProgress = { steps: [{ name: "Build client-x", state: "doing", at: 1 }], percent: 15, text: "client-x frame 3" };

describe("the engine", () => {
  test("a private job tells every Mac only that it runs, who sent it and how far it has got", () => {
    const b = paired(installed());
    b.submit({ id: "job-9f2c01ab", private: true }, b.from(MAC_B));
    b.ok({ type: "item-up", id: "job-9f2c01ab" });
    b.ok({ type: "item-progress", id: "job-9f2c01ab", progress });
    const s = status(b.m, b.now).items[0]!;
    expect(s).toMatchObject({ id: "job-9f2c01ab", state: "running", from: MAC_B, kind: "linux", private: true, n: 1, percent: 15 });
    expect(s.step).toBeUndefined();
    expect(s.text).toBeUndefined();
    expect(JSON.stringify(status(b.m, b.now))).not.toContain("client-x");
  });

  test("a box that offers private makes every job it takes private, GitHub's too; a job's private never changes", () => {
    const b = installed({ ...ALL_OFFERS, private: true });
    b.submit({ id: "task_0000000000000000000000000000000a" });
    expect(b.m.items["task_0000000000000000000000000000000a"]!.private).toBe(true);
    b.ok({ type: "warm-wanted", vm: "tb-warm-1", kind: "linux", memoryGB: 4 });
    b.ok({ type: "warm-took-job", vm: "tb-warm-1", item: { id: "gh-warm-1", kind: "linux", shape: "job", memoryGB: 4, github: true } });
    expect(b.m.items["gh-warm-1"]!.private).toBe(true);
    // Turning it off later changes no job it already took.
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS } });
    expect(b.m.items["task_0000000000000000000000000000000a"]!.private).toBe(true);
    b.submit({ id: "j2" });
    expect(b.m.items.j2!.private).toBeUndefined();
  });

  test("a box that makes every job private takes only taskbox's random ids: a chosen one could say what the job is about", () => {
    const b = paired(installed({ ...ALL_OFFERS, private: true }));
    for (const id of ["client-x-build", "job-9f2c01ab9f2c01ab", "task_1234", "task_" + "9f2c01ab".repeat(4) + "0"]) {
      const r = step(b.m, { type: "submit", by: b.from(MAC_B), item: { id, kind: "linux", shape: "job", memoryGB: 4 } }, b.now);
      expect(r.refused?.why).toBe(`${b.m.self.name} makes every job private, so it takes only a random id: leave out --id and taskbox picks one`);
    }
    // A random id is task_ and 16 random bytes.
    const id = "task_" + "9f2c01ab".repeat(4);
    b.submit({ id, kind: "host", memoryGB: 0 }, b.from(MAC_B));
    expect(Object.values(b.m.items).map((i) => [i.id, i.private])).toEqual([[id, true]]);
  });

  test("a private job that fails to start gives the plain reason: the executor's words stay in its log", () => {
    const b = installed();
    b.submit({ id: "p", private: true });
    b.submit({ id: "q" });
    b.ok({ type: "item-start-failed", id: "p", reason: "vm", why: "the Linux image (ghcr.io/acme/client-x:1) couldn't be downloaded" });
    b.ok({ type: "item-start-failed", id: "q", reason: "vm", why: "the Linux image (ghcr.io/acme/q:1) couldn't be downloaded" });
    expect(b.m.items.p!.ending?.reason).toBe("vm");
    expect(b.m.items.q!.ending?.reason).toMatch(/couldn't be downloaded/);
  });

  test("invariant 18: a private job's status never names its steps, and it never stops being private", () => {
    const b = installed();
    b.submit({ id: "p", private: true });
    b.ok({ type: "item-up", id: "p" });
    const prev = structuredClone(b.m);
    const bad = structuredClone(b.m);
    delete bad.items.p!.private;
    expect(checkInvariants(bad, { prev, now: b.now, event: { type: "tick" }, effects: [] }).map((x) => x.n)).toContain(18);
    // Its checklist is taken, and what every Mac is told of it still names nothing.
    const r = step(b.m, { type: "item-progress", id: "p", progress }, b.now);
    expect(r.refused).toBeUndefined();
    expect(status(r.model, b.now).items[0]!.step).toBeUndefined();
  });
});

const sent = (root: string, id: string, bytes = "tar") => {
  mkdirSync(join(root, "items", id), { recursive: true });
  writeFileSync(join(root, "items", id, SOURCE_FILE), bytes);
  return { commit: "abc1234", size: bytes.length, sha256: sha256(Buffer.from(bytes)) };
};

describe("the executors", () => {
  test("a private job's notes (its commit, what failed) go to its own log only, never the Mac's", async () => {
    const r = rig();
    r.items.set("p", item("p", { private: true }));
    r.orders.set("p", { source: sent(r.root, "p"), command: ["ci"] });
    r.mac.commands.set("ci", (_a, c) => (c.line(STARTED), c.exit({ code: 2 })));
    await r.work.handle({ do: "start-item", id: "p" });
    await r.mac.advance(0);
    expect(readFileSync(r.work.logOf("p"), "utf8")).toContain("code at abc1234");
    expect(r.logs.join("\n")).not.toContain("abc1234");
    expect(r.logs.filter((l) => l.startsWith("p:"))).toEqual([]);
    const v = rig();
    v.items.set("q", item("q", { kind: "linux", private: true }));
    v.orders.set("q", { image: "ghcr.io/acme/client-x:1", command: ["x"] });
    v.mac.images.add("ghcr.io/acme/client-x:1");
    v.mac.tartFails.set("clone", "no such image");
    await v.work.handle({ do: "start-item", id: "q", vm: "tb-q" });
    expect(readFileSync(v.work.logOf("q"), "utf8")).toContain("ghcr.io/acme/client-x:1");
    expect(v.logs.join("\n")).not.toContain("client-x");
  });

  test("a private job's Tart lines stay out of the Mac's log; another job's go in", async () => {
    for (const priv of [true, false]) {
      const r = rig();
      r.items.set("q", item("q", { kind: "linux", private: priv }));
      r.orders.set("q", { image: "ghcr.io/acme/client-x:1", command: ["x"] });
      r.mac.images.add("ghcr.io/acme/client-x:1");
      void r.work.handle({ do: "start-item", id: "q", vm: "tb-q" });
      for (let i = 0; i < 20 && !r.mac.vms.get("tb-q")?.child; i++) await r.mac.advance(0);
      r.mac.vms.get("tb-q")!.child!.line("client-x boot note");
      await r.mac.advance(0);
      expect(r.logs.some((l) => l.includes("tb-q: tart: client-x boot note"))).toBe(!priv);
    }
  });
});

describe("the agent", () => {
  // macbook places a private job on the box; both run the real agent over the in-process net.
  async function pair() {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("macbook", { clock, net });
    const box = mac("box", { clock, net });
    for (const m of [a, box]) await m.agent.start({ loop: false }), ready(m.agent);
    box.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair("box");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "box", box.agent.pairing()[0]!.code);
    await confirm(box, "macbook", r.code);
    await settle();
    return { clock, a, box };
  }

  test("only the sender reads its log; the box says who to ask and how to stop it; the command goes as it starts", async () => {
    const { a, box } = await pair();
    const placed = await a.agent.remote(id("box"), { type: "submit", item: { id: "job-9f2c01ab", kind: "host", shape: "job", memoryGB: 0, private: true } }, undefined, { command: ["./test.sh", "--client", "x"], env: { CLIENT: "x" } });
    expect(placed.ok).toBe(true);
    await settle();
    const it = box.agent.model.items["job-9f2c01ab"]!;
    expect(it).toMatchObject({ state: "running", private: true, from: id("macbook") });
    const dir = join(box.agent.d.paths.items, "job-9f2c01ab");
    expect(JSON.parse(readFileSync(join(dir, "payload.json"), "utf8"))).toEqual({ command: [] });
    // The box's person is told a paired Mac ran something, never what.
    expect(box.notices.join("\n")).toContain("a host job from macbook runs here: job-9f2c01ab");
    expect(box.notices.join("\n")).not.toContain("test.sh");
    writeFileSync(folderIn(dir).log, "client x secrets of the trade\n");
    expect(box.agent.logOf("job-9f2c01ab", 0)).toEqual({ ok: false, why: "job-9f2c01ab is private: only macbook, which sent it, can read its log and outputs. To stop it: taskbox job cancel job-9f2c01ab" });
    expect(box.agent.outputsOf("job-9f2c01ab")).toMatchObject({ ok: false, why: expect.stringMatching(/is private: only macbook/) });
    expect(await a.agent.remoteLog(id("box"), "job-9f2c01ab", 0)).toMatchObject({ ok: true, text: "client x secrets of the trade\n", final: false });
    // The box itself can still stop it.
    expect(box.agent.local({ type: "cancel", id: "job-9f2c01ab" }).ok).toBe(true);
    await settle();
    expect(box.agent.model.items["job-9f2c01ab"]!.state).toBe("cancelled");
    expect(box.logs.join("\n")).not.toContain("test.sh");
  });

  test("its log goes once the sender has read it to the end; the rest of its folder 24 h after it ends", async () => {
    const { clock, a, box } = await pair();
    expect((await a.agent.remote(id("box"), { type: "submit", item: { id: "p", kind: "host", shape: "job", memoryGB: 0, private: true } }, undefined, { command: ["x"] })).ok).toBe(true);
    await settle();
    const f = folderIn(join(box.agent.d.paths.items, "p"));
    writeFileSync(f.log, "line 1\n");
    expect(await a.agent.remoteLog(id("box"), "p", 0)).toMatchObject({ ok: true, text: "line 1\n" });
    expect(existsSync(f.log)).toBe(true); // still running: more may come
    box.agent.local({ type: "end", id: "p" });
    await settle();
    // A read past the end (job show's) isn't a fetch: the log stays.
    expect(await a.agent.remoteLog(id("box"), "p", Number.MAX_SAFE_INTEGER)).toMatchObject({ ok: true, final: true });
    expect(existsSync(f.log)).toBe(true);
    expect(await a.agent.remoteLog(id("box"), "p", 0)).toMatchObject({ ok: true, text: "line 1\n", final: true });
    expect(existsSync(f.log)).toBe(false);
    writeFileSync(f.outputs, "tar");
    await clock.advance(PRIVATE_FILES_KEPT_MS - H);
    await box.agent.turn();
    expect(existsSync(f.outputs)).toBe(true);
    await clock.advance(2 * H);
    await box.agent.turn();
    expect(existsSync(f.dir)).toBe(false);
  });

  test("its outputs stay through a fetch that fails, and go once the sender says they arrived", async () => {
    const { a, box } = await pair();
    expect((await a.agent.remote(id("box"), { type: "submit", item: { id: "p", kind: "host", shape: "job", memoryGB: 0, private: true } }, undefined, { command: ["x"] })).ok).toBe(true);
    await settle();
    const f = folderIn(join(box.agent.d.paths.items, "p"));
    writeFileSync(f.outputs, "tar");
    // Before it ends, being told changes nothing: more may come.
    expect(await a.agent.remoteOp(id("box"), "outputs-got", { id: "p" })).toMatchObject({ ok: true });
    expect(existsSync(f.outputs)).toBe(true);
    box.agent.local({ type: "end", id: "p" });
    await settle();
    // A fetch whose bytes don't match what was signed fails, and the box still has them.
    const real = await Bun.file(f.outputs).bytes();
    const unsent = box.agent.receiveDownload.bind(box.agent);
    box.agent.receiveDownload = async (raw) => {
      const d = await unsent(raw);
      writeFileSync(f.outputs, "ta"); // cut short on the way
      return d;
    };
    expect(await a.agent.fetchOutputs(id("box"), "p")).toMatchObject({ ok: false, why: expect.stringMatching(/don't match the size and sha256/) });
    box.agent.receiveDownload = unsent;
    writeFileSync(f.outputs, real);
    const got = await a.agent.fetchOutputs(id("box"), "p");
    expect(got).toMatchObject({ ok: true, private: true });
    expect(existsSync(f.outputs)).toBe(true);
    // Only the sender can say so, and the box itself can't read them.
    expect(box.agent.outputsGot("p")).toMatchObject({ ok: false, why: expect.stringMatching(/is private: only macbook/) });
    expect(existsSync(f.outputs)).toBe(true);
    expect(await a.agent.remoteOp(id("box"), "outputs-got", { id: "p" })).toEqual({ ok: true, body: {} });
    expect(existsSync(f.outputs)).toBe(false);
  });
});
