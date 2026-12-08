// Macs talking: pairing with six digits, signed reads every 15 s, grey at 40 s, Offline or Waiting for login at
// 3 min, signed changes, and every way a message that shouldn't count is refused.
import { describe, expect, test } from "bun:test";
import { confirm, FakeClock, installed, mac, Net, OFFERS, proof, settle, testKey, yes, type Mac } from "./shell-kit.ts";
import { seal } from "../src/shell/wire.ts";

async function pairedPair(o: { setup?: boolean } = {}) {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("mac-b", { clock, net });
  await a.agent.start();
  await b.agent.start();
  if (o.setup !== false) {
    installed(a.agent);
    installed(b.agent);
  }
  return { clock, net, a, b };
}

async function pair(a: Mac, b: Mac) {
  const r = await a.agent.pair("mac-b");
  if (!r.ok) throw new Error(r.why);
  const theirs = b.agent.pairing().find((p) => p.peer === "mac-a")!.code;
  expect(theirs).toBe(r.code); // both screens show the same six digits
  expect((await confirm(a, "mac-b", theirs)).ok).toBe(true);
  expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
  await settle();
}

describe("pairing", () => {
  test("the same code on both screens; each pins the other's key; then each reads the other", async () => {
    const { a, b } = await pairedPair();
    await pair(a, b);
    expect(a.agent.model.peers["mac-b"]!.key).toBe(b.key.key);
    expect(b.agent.model.peers["mac-a"]!.key).toBe(a.key.key);
    expect(a.agent.shell.addresses["mac-b"]).toBe("mac-b");
    expect(b.agent.shell.addresses["mac-a"]).toBe("mac-a");
    await a.agent.readPeers();
    const v = a.agent.view().peers.find((p) => p.name === "mac-b")!;
    expect(v.reach).toBe("fresh");
    expect(v.headline?.word).toBe("Ready");
  });

  test("a code typed wrong pairs nothing", async () => {
    const { a, b } = await pairedPair();
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    const wrong = r.code === "000000" ? "111111" : "000000";
    expect((await confirm(a, "mac-b", wrong)).ok).toBe(false); // P3: not paired
    expect(a.agent.model.peers["mac-b"]!.pairing).toBe("not-paired");
    expect(b.agent.model.peers["mac-a"]!.pairing).toBe("pairing");
  });

  test("confirming needs a person's yes on every Mac: the caller's word counts for nothing", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("mac-b", { clock, net });
    for (const m of [a, b]) await m.agent.start(), installed(m.agent);
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    const code = b.agent.pairing()[0]!.code;
    expect(a.agent.confirm("mac-b", code).ok).toBe(false);
    expect(a.agent.confirm("mac-b", code, { person: true } as never).ok).toBe(false);
    const at = clock.now();
    expect(a.agent.confirm("mac-b", code, await proof(a.person!, { mac: "mac-a", on: "mac-a", action: "approve", id: "mac-b", at })).ok).toBe(false);
    expect(a.agent.confirm("mac-b", code, await proof(testKey(1, "taskbox-person"), { mac: "mac-a", on: "mac-a", action: "confirm-code", id: "mac-b", at })).ok).toBe(false);
    expect(a.agent.model.peers["mac-b"]!.pairing).toBe("pairing");
    expect(a.agent.confirm("mac-b", code, await proof(a.person!, { mac: "mac-a", on: "mac-a", action: "confirm-code", id: "mac-b", at })).ok).toBe(true);
    // mac-b's own socket stands for nobody either: it needs its own person's yes. It pins mac-a's person key.
    expect(b.agent.confirm("mac-a", r.code).ok).toBe(false);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    expect(b.agent.model.peers["mac-a"]).toMatchObject({ pairing: "paired", key: a.key.key, personKey: a.person!.key });
  });

  test("a Mac not set up yet can't pair, and says so", async () => {
    const { a } = await pairedPair({ setup: false });
    const r = await a.agent.pair("mac-b");
    expect(r.ok).toBe(false);
  });

  test("a pair-ask that names a key it isn't signed by is refused", async () => {
    const { a, b, net } = await pairedPair();
    const mallory = testKey();
    net.tamper = (e) => {
      const m = JSON.parse(e.m);
      if (m.kind !== "pair-ask") return e;
      m.key = mallory.key;
      return { m: JSON.stringify(m), s: "" };
    };
    const r = await a.agent.pair("mac-b");
    expect(r.ok).toBe(false);
    expect(b.agent.pairing()).toHaveLength(0);
  });
});

describe("reading each other", () => {
  test("15 s reads keep it fresh; silence greys it at 40 s; at 3 min Waiting for login or Offline by what Tailscale says", async () => {
    const { clock, net, a, b } = await pairedPair();
    await pair(a, b);
    await clock.advance(15_000);
    expect(a.agent.view().peers[0]!.reach).toBe("fresh");
    net.down.add("mac-b");
    await clock.advance(40_000);
    const grey = a.agent.view().peers[0]!;
    expect(grey.reach).toBe("stale");
    expect(grey.headline?.grey).toBe(true);
    expect(grey.headline?.word).toBe("Ready"); // its last word, greyed
    a.host.f.addresses = { "mac-b": true };
    await clock.advance(3 * 60_000);
    expect(a.agent.view().peers[0]!.headline?.word).toBe("Waiting for login");
    a.host.f.addresses = { "mac-b": false };
    await clock.advance(5_000);
    expect(a.agent.view().peers[0]!.headline?.word).toBe("Offline");
    net.down.delete("mac-b");
    await clock.advance(15_000);
    expect(a.agent.view().peers[0]!.headline?.word).toBe("Ready");
  });

  test("a Mac that isn't paired reads nothing", async () => {
    const { clock, net, a, b } = await pairedPair();
    const c = mac("mac-c", { clock, net });
    await c.agent.start();
    installed(c.agent);
    await pair(a, b);
    c.agent.shell.addresses["mac-b"] = "mac-b";
    c.agent.model.peers["mac-b"] = { name: "mac-b", pairing: "paired", key: b.key.key, watchingSince: clock.now(), pendingCancels: [] };
    const r = await c.agent.send("mac-b", "status", {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toMatch(/isn't paired with mac-b/);
  });
});

describe("signed changes", () => {
  test("a pause from a paired Mac applies, signed by it; a resume carries the generation it saw", async () => {
    const { a, b } = await pairedPair();
    await pair(a, b);
    const p = await a.agent.remote("mac-b", { type: "pause" });
    expect(p.ok).toBe(true);
    expect(b.agent.model.admission.state).toBe("paused");
    expect(b.agent.model.admission.by).toBe("mac-a");
    await a.agent.readPeers();
    const seen = a.agent.model.peers["mac-b"]!.read!.status.generation;
    b.agent.local({ type: "pause-now" }); // someone paused again since
    const stale = await a.agent.remote("mac-b", { type: "resume", generation: seen });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.why).toMatch(/paused again/);
    const ok = await a.agent.remote("mac-b", { type: "resume", generation: b.agent.model.admission.generation });
    expect(ok.ok).toBe(true);
  });

  test("a message changed after signing, replayed, aimed at another Mac, or 5 min old is refused", async () => {
    const { clock, net, a, b } = await pairedPair();
    await pair(a, b);
    const recv = (e: unknown) => b.agent.receive(e, "mac-a").then((r) => JSON.parse(r.m).body.refused as string | undefined);
    const env = await seal(a.key, { kind: "command", from: "mac-a", to: "mac-b", at: clock.now(), body: { event: { type: "pause" }, person: true } });
    const changed = { ...env, m: env.m.replace('"pause"', '"pause-now"') };
    expect(await recv(changed)).toMatch(/signature doesn't check/);
    expect(await recv(env)).toBeUndefined();
    expect(await recv(env)).toMatch(/already used/);
    const other = await seal(a.key, { kind: "status", from: "mac-a", to: "mac-c", at: clock.now(), body: {} });
    expect(await recv(other)).toMatch(/not a taskbox message for this Mac/);
    const old = await seal(a.key, { kind: "status", from: "mac-a", to: "mac-b", at: clock.now() - 6 * 60_000, body: {} });
    expect(await recv(old)).toMatch(/5 min/);
    expect(net.sent.length).toBeGreaterThan(0);
  });

  test("an answer signed by a new key turns the pairing to Key changed: nothing from it is trusted", async () => {
    const { clock, net, a, b } = await pairedPair();
    await pair(a, b);
    // mac-b is reinstalled: same name, a new Secure Enclave key.
    const b2 = mac("mac-b", { clock, net, key: testKey() });
    await b2.agent.start({ loop: false });
    installed(b2.agent);
    b2.agent.model.peers["mac-a"] = { ...b.agent.model.peers["mac-a"]!, key: a.key.key };
    await a.agent.readPeers();
    expect(a.agent.model.peers["mac-b"]!.pairing).toBe("key-changed");
    expect(a.agent.view().peers[0]!.headline?.word).toBe("Needs you");
    const r = await a.agent.remote("mac-b", { type: "pause" });
    expect(r.ok).toBe(false);
  });

  test("unpaired on one side: the other's next read gets its signed word and forgets it too", async () => {
    const { a, b } = await pairedPair();
    await pair(a, b);
    expect(b.agent.local({ type: "unpair", peer: "mac-a" }).ok).toBe(true);
    await a.agent.readPeers();
    expect(a.agent.model.peers["mac-b"]!.pairing).toBe("not-paired");
  });

  test("a removed Mac tells its peers", async () => {
    const { a, b } = await pairedPair();
    await pair(a, b);
    expect(b.agent.local({ type: "remove" }, await yes(b, "remove", "mac-b")).ok).toBe(true);
    await settle();
    await settle();
    expect(a.agent.model.peers["mac-b"]!.pairing).toBe("not-paired");
  });
});

describe("placing work", () => {
  test("a lost reply is retried with the same id: the job exists once", async () => {
    const { clock, net, a, b } = await pairedPair();
    await pair(a, b);
    net.loseReplies = 1;
    const p = a.agent.remote("mac-b", { type: "submit", item: { id: "j1", kind: "linux", shape: "job", memoryGB: 4 } }, undefined, { command: ["make"] });
    await settle();
    await clock.advance(5_000);
    const r = await p;
    expect(r.ok).toBe(true);
    expect(Object.keys(b.agent.model.items)).toEqual(["j1"]);
    expect(b.agent.model.items.j1!.from).toBe("mac-a");
    expect(b.exec.ctx!.payload("j1")).toEqual({ command: ["make"] });
  });

  test("a box that doesn't answer for 2 min: not sure it got it, and says how to look", async () => {
    const { clock, net, a, b } = await pairedPair();
    await pair(a, b);
    net.down.add("mac-b");
    const p = a.agent.remote("mac-b", { type: "submit", item: { id: "j2", kind: "linux", shape: "job", memoryGB: 4 } });
    await clock.advance(2 * 60_000 + 5_000);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toMatch(/Not sure mac-b got j2: taskbox job show j2 mac-b/);
  });

  test("host work from a peer starts with no person; a box that asks first asks its person", async () => {
    const { a, b } = await pairedPair();
    await pair(a, b);
    expect((await a.agent.remote("mac-b", { type: "submit", item: { id: "h0", kind: "host", shape: "job", memoryGB: 4 } })).ok).toBe(true);
    expect(b.agent.model.items.h0!.state).not.toBe("asking");
    expect(b.agent.local({ type: "set-offers", offers: { ...OFFERS, ask: true } }).ok).toBe(true);
    const r = await a.agent.remote("mac-b", { type: "submit", item: { id: "h1", kind: "host", shape: "job", memoryGB: 4 } });
    expect(r.ok).toBe(true);
    expect(b.agent.model.items.h1!.state).toBe("asking");
    // The request shows in "Needs you", with its id for Approve and Deny, at the box and on the Mac that placed it.
    expect(b.agent.view().needsYou).toContainEqual({ mac: "mac-b", text: "h1 from mac-a asks to run", action: "Approve or Deny", id: "h1" });
    await a.agent.readPeers();
    expect(a.agent.view().needsYou).toContainEqual({ mac: "mac-b", text: "h1 from mac-a asks to run", action: "Approve or Deny", id: "h1" });
  });
});
