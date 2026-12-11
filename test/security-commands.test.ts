// Commands are commands: a paired Mac, or any process of this user at the agent's socket, may send only the
// commands SENDERS lets it. Engine facts (what this Mac's own observers report) are refused from both, whatever
// they say, and nothing changes; another Mac's job or service is never stopped through vm-stop; and no Mac pairs
// under a name taskbox keeps for its own senders.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { confirm, FakeClock, installed, mac, Net, OFFERS, replyOf, settle, testKey, type Mac } from "./shell-kit.ts";
import { seal } from "../src/shell/wire.ts";
import { ask, listen } from "../src/shell/socket.ts";
import { localHandler } from "../src/shell/service.ts";
import { type Command, type Fact, SENDERS, type StatusAnswer, stored } from "../src/engine/index.ts";


async function pair(x: Mac, y: Mac) {
  const r = await x.agent.pair(y.agent.model.self.name);
  if (!r.ok) throw new Error(r.why);
  const code = y.agent.pairing().find((p) => p.peer === x.agent.model.self.name)!.code;
  expect((await confirm(x, y.agent.model.self.name, code)).ok).toBe(true);
  expect((await confirm(y, x.agent.model.self.name, r.code)).ok).toBe(true);
  await settle();
}

// mac-a and mac-c are both paired with the box the-box; mac-a has a job running there.
async function three() {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("the-box", { clock, net });
  const c = mac("mac-c", { clock, net });
  for (const m of [a, b, c]) await m.agent.start({ loop: false }), installed(m.agent, OFFERS);
  await pair(a, b);
  await pair(c, b);
  const sub = await a.agent.remote("the-box", { type: "submit", item: { id: "job-a1", kind: "linux", shape: "job", memoryGB: 4, image: "ghcr.io/cirruslabs/ubuntu:latest", private: true } } as never, undefined, { command: ["true"] });
  if (!sub.ok) throw new Error(sub.why);
  await settle();
  expect(b.agent.model.items["job-a1"]!.state).toBe("running");
  return { clock, net, a, b, c };
}

// One of every engine fact, each aimed at what an attacker would want: mac-a's job, mac-a's pairing, the install.
const status: StatusAnswer = { name: "mac-a", account: "x", version: "4.0.0", protocol: 1, sleeps: false, install: "installed", admission: "open", generation: 0, health: "ok", failing: [], capacity: "idle", fullKinds: [], outsideVms: 0, items: [] };
const spec = { id: "job-gh", kind: "linux", shape: "job", memoryGB: 4 } as const;
const FACTS: { [T in Fact["type"]]: Extract<Fact, { type: T }> } = {
  tick: { type: "tick" },
  facts: { type: "facts", facts: { failing: ["clock"] } },
  "pkg-installed": { type: "pkg-installed", version: "9.0.0", macos: 26 },
  "setup-step": { type: "setup-step", step: "agent", state: "failed" },
  requirement: { type: "requirement", need: "tools", state: "failed" },
  "connect-back": { type: "connect-back", attempt: 1 },
  "connect-made": { type: "connect-made", attempt: 1, slug: "forged-app" },
  "connect-failed": { type: "connect-failed", attempt: 1, reason: "timeout" },
  "account-read": { type: "account-read", account: { uid: 502, guid: "g", name: "other" } },
  "removal-done": { type: "removal-done" },
  "removal-step": { type: "removal-step", text: "deleting" },
  "agent-started": { type: "agent-started", version: "4.0.0", alive: [] },
  woke: { type: "woke", slept: 24 * 3600_000 },
  "item-up": { type: "item-up", id: "job-a1" },
  "item-start-failed": { type: "item-start-failed", id: "job-a1", reason: "vm" },
  "item-no-room": { type: "item-no-room", id: "job-a1" },
  "item-finished": { type: "item-finished", id: "job-a1", result: "forged" },
  "item-over-limit": { type: "item-over-limit", id: "job-a1", reason: "memory" },
  "item-lost": { type: "item-lost", id: "job-a1", reason: "vm" },
  "item-beat": { type: "item-beat", id: "job-a1", until: Date.UTC(2030, 0, 1) },
  "item-progress": { type: "item-progress", id: "job-a1", progress: { steps: [{ name: "forged", state: "doing", at: 0 }] } },
  "cleaned-up": { type: "cleaned-up", id: "job-a1" },
  "service-live": { type: "service-live", id: "web", url: "https://evil.example" },
  "service-check": { type: "service-check", id: "web", ok: false },
  "service-start-failed": { type: "service-start-failed", id: "web", reason: "x" },
  "service-beat": { type: "service-beat", id: "web", until: Date.UTC(2030, 0, 1) },
  "service-lost": { type: "service-lost", id: "web", reason: "vm" },
  "service-closed": { type: "service-closed", id: "web" },
  "warm-wanted": { type: "warm-wanted", vm: "tb-warm-x", kind: "linux", memoryGB: 4 },
  "warm-gone": { type: "warm-gone", vm: "tb-warm-x" },
  "warm-took-job": { type: "warm-took-job", vm: "tb-warm-x", item: spec },
  "pair-asked": { type: "pair-asked", peer: "mac-z", code: "123456", key: testKey().key },
  "peer-answered": { type: "peer-answered", peer: "mac-a", key: testKey().key, protocol: 1, status },
  "peer-removed": { type: "peer-removed", peer: "mac-a" },
  "peer-told": { type: "peer-told", peer: "mac-a", id: "job-a1", text: "done" },
  "handover-due": { type: "handover-due", peer: "mac-a", lost: true },
  "handover-taken": { type: "handover-taken", peer: "mac-a" },
  "storage-closed": { type: "storage-closed" },
  "bucket-gone": { type: "bucket-gone", name: "art" },
};

// The box's whole state, stored and observed, for "nothing changed".
const state = (m: Mac) => JSON.stringify({ ...stored(m.agent.model), facts: m.agent.model.facts });

describe("a paired Mac sends only commands", () => {
  test("every engine fact, sent as a command, is refused and changes nothing", async () => {
    const { clock, b, c } = await three();
    for (const f of Object.values(FACTS)) {
      const before = state(b);
      const env = await seal(c.key, { kind: "command", from: "mac-c", to: "the-box", at: clock.now(), body: { event: f } });
      const r = replyOf(await b.agent.receive(env, "100.64.0.3")).body;
      expect([f.type, r.refused]).toEqual([f.type, expect.stringMatching(/isn't a request taskbox takes: the-box works that out for itself\. This is a bug to report/)]);
      await settle();
      expect([f.type, state(b)]).toEqual([f.type, before]);
    }
    expect(b.agent.model.peers["mac-a"]!.pairing).toBe("paired");
    expect(b.agent.model.install.state).toBe("installed");
    expect(b.agent.model.items["job-a1"]!.state).toBe("running");
  });

  test("a command done only at the box itself is refused from a paired Mac, and says where to do it", async () => {
    const { b, c } = await three();
    const here = (Object.keys(SENDERS) as Command["type"][]).filter((t) => SENDERS[t] === "here");
    expect(here.sort()).toEqual(["approve", "cancel-pairing", "cancel-setup", "confirm-code", "connect-github", "deny", "forget", "pair", "quit", "remove", "set-offers", "set-up-again", "set-whole-mac", "storage-cancel", "storage-close", "storage-delete"]);
    for (const type of here) {
      const before = state(b);
      const r = await c.agent.remote("the-box", { type, peer: "mac-a", id: "job-a1", org: "an-org", offers: { ...OFFERS, ask: true }, code: "000000", key: testKey().key } as never);
      expect(r.ok).toBe(false);
      // A person's action is first refused for want of that person's yes, before it reaches the engine.
      if (!["approve", "confirm-code", "deny", "remove", "set-up-again", "set-whole-mac"].includes(type)) expect([type, !r.ok && r.why]).toEqual([type, expect.stringMatching(/^to .+ on the-box, use Taskbox's menu or taskbox on the-box itself: another Mac can't ask for it$/)]);
      await settle();
      expect([type, state(b)]).toEqual([type, before]);
    }
  });

  test("another Mac's job is neither cancelled nor ended, and another Mac can't be unpaired", async () => {
    const { b, c } = await three();
    for (const type of ["cancel", "end"] as const) {
      const r = await c.agent.remote("the-box", { type, id: "job-a1" });
      expect(!r.ok && r.why).toBe(`only mac-a, which placed job-a1, or the-box can ${type} it: ${type} it there`);
    }
    const r = await c.agent.remote("the-box", { type: "unpair", peer: "mac-a" });
    expect(!r.ok && r.why).toBe("only the-box or mac-a itself can unpair mac-a");
    expect(b.agent.model.items["job-a1"]!.state).toBe("running");
    expect(b.agent.model.peers["mac-a"]!.pairing).toBe("paired");
  });

  test("a paired Mac still sends work with no approval: pairing is the consent", async () => {
    const { b, c } = await three();
    expect((await c.agent.remote("the-box", { type: "submit", item: { id: "job-c1", kind: "host", shape: "job", memoryGB: 1 } } as never, undefined, { command: ["true"] })).ok).toBe(true);
    await settle();
    expect(b.agent.model.items["job-c1"]!.state).toBe("running");
    expect((await c.agent.remote("the-box", { type: "cancel", id: "job-c1" })).ok).toBe(true);
  });
});

describe("vm-stop and vm-list from a paired Mac reach only its own work", () => {
  test("another Mac's job VM isn't listed, and stopping it is refused; its own Mac stops it as itself", async () => {
    const { a, b, c } = await three();
    const vm = b.agent.model.items["job-a1"]!.vm!;
    const list = await c.agent.remoteOp("the-box", "vm-list");
    expect(list.ok && (list.body.vms as { name: string }[]).map((v) => v.name)).not.toContain(vm);
    const r = await c.agent.remoteOp("the-box", "vm-stop", { vm });
    expect(!r.ok && r.why).toBe(`${vm} holds another Mac's work, so only that Mac or the-box itself can stop it`);
    await settle();
    expect(b.agent.model.items["job-a1"]!.state).toBe("running");

    const own = await a.agent.remoteOp("the-box", "vm-list");
    expect(own.ok && (own.body.vms as { name: string }[]).map((v) => v.name)).toContain(vm);
    expect((await a.agent.remoteOp("the-box", "vm-stop", { vm })).ok).toBe(true);
    await settle();
    expect(b.agent.model.items["job-a1"]).toMatchObject({ state: "cancelled", reason: "cancelled by mac-a" });
  });

  test("the box itself still stops any VM it holds", async () => {
    const { b } = await three();
    const vm = b.agent.model.items["job-a1"]!.vm!;
    expect((await b.agent.stopVm(vm)).ok).toBe(true);
    await settle();
    expect(b.agent.model.items["job-a1"]).toMatchObject({ state: "cancelled", reason: "cancelled by the-box" });
  });
});

describe("the agent's socket takes only commands", () => {
  test("every engine fact sent over the socket is refused and changes nothing; a command still works", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const short = mkdtempSync("/tmp/tb-sec-"); // short: the socket's path has a length limit
    const sock = join(short, "a.sock");
    const srv = listen(sock, process.getuid!(), localHandler(a.agent, {} as never, {} as never, "x"), () => {});
    try {
      for (const f of Object.values(FACTS)) {
        const before = state(a);
        const r = (await ask(sock, { op: "command", event: f })) as { ok: boolean; why?: string };
        expect([f.type, r.ok, r.why]).toEqual([f.type, false, expect.stringMatching(/^this Mac sent ".+", which isn't a request taskbox takes: box works that out for itself\. This is a bug to report/)]);
        await settle();
        expect([f.type, state(a)]).toEqual([f.type, before]);
      }
      expect(a.agent.model.install.state).toBe("installed");
      expect(((await ask(sock, { op: "command", event: { type: "pause" } })) as { ok: boolean }).ok).toBe(true);
      expect(a.agent.model.admission.state).toBe("paused");
    } finally {
      srv.stop(true);
      rmSync(short, { recursive: true, force: true });
    }
  });
});

describe("names taskbox keeps for itself", () => {
  for (const name of ["github", "GitHub", "taskbox"])
    test(`a Mac named ${name} can't pair, from either side`, async () => {
      const clock = new FakeClock();
      const net = new Net();
      const g = mac(name, { clock, net });
      const b = mac("the-box", { clock, net });
      for (const m of [g, b]) await m.agent.start({ loop: false }), installed(m.agent, OFFERS);
      const r = await g.agent.pair("the-box");
      expect(!r.ok && r.why).toBe(`taskbox keeps the name ${name} for its own use, so it pairs with no Mac of that name. Give that Mac another Local hostname (System Settings > General > Sharing), then pair again`);
      await settle();
      expect(b.agent.model.peers[name]?.pairing ?? "not-paired").toBe("not-paired");
      expect(b.agent.pairing()).toEqual([]);
      // Asked from the box's side, the name it reads is refused the same way.
      const back = await b.agent.pair(name);
      expect(!back.ok && back.why).toMatch(/keeps the name .* for its own use/);
    });
});
