// The front door between Macs (src/shell/peer.ts): what a device that isn't paired can make this Mac do, and
// pairing's edges (an ask per address, Tailscale's name, a nonce that ran out, an offline Mac, a moved address).
import { describe, expect, test } from "bun:test";
import { confirm, FakeClock, installed, mac, Net, personKey, replyOf, settle, testKey, type Mac } from "./shell-kit.ts";
import { commit, seal, Seen } from "../src/shell/wire.ts";
import { BUCKET_EVERY_MS, BUCKET_SIZE, Buckets, SignCap } from "../src/shell/peer.ts";
import type { DeviceKey } from "../src/shell/keys.ts";

// A device key that counts what it signs.
function counting(): DeviceKey & { signs: number } {
  const k = testKey();
  const c = { key: k.key, signs: 0, sign: (m: string) => (c.signs++, k.sign(m)) };
  return c;
}

async function two(o: { boxKey?: DeviceKey } = {}) {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("the-box", { clock, net, ...(o.boxKey ? { key: o.boxKey } : {}) });
  for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
  return { clock, net, a, b };
}

async function pair(x: Mac, y: Mac) {
  const r = await x.agent.pair(y.agent.model.self.name);
  if (!r.ok) throw new Error(r.why);
  expect((await confirm(x, y.agent.model.self.name, y.agent.pairing()[0]!.code)).ok).toBe(true);
  expect((await confirm(y, x.agent.model.self.name, r.code)).ok).toBe(true);
  await settle();
}

// A pairing ask from a device that isn't paired, under any name, with its own keys.
async function ask(clock: FakeClock, name: string, to = "the-box") {
  const evil = testKey();
  const person = personKey();
  const nonce = "11".repeat(16);
  const env = await seal(evil, { kind: "pair-ask", from: name, to, at: clock.now(), key: evil.key, body: { commit: commit(`${evil.key}\n${person.key}`, nonce), person: person.key } });
  return { evil, nonce, env };
}

describe("a device that isn't paired", () => {
  test("200 garbage bodies make the Mac sign nothing: each gets a plain refusal", async () => {
    const key = counting();
    const { b } = await two({ boxKey: key });
    const before = key.signs;
    for (let i = 0; i < 200; i++) {
      const r = replyOf(await b.agent.receive(i % 2 ? { m: "x", s: "y" } : { m: JSON.stringify({ v: 1, kind: "status" }), s: "y" }, "100.64.0.66"));
      expect(r.unsigned).toBe(true);
    }
    expect(key.signs - before).toBe(0);
  });

  test("'not paired here' is signed (so an unpaired Mac lets go) only a bucket's worth per address", async () => {
    const key = counting();
    const { clock, b } = await two({ boxKey: key });
    const evil = testKey();
    const forged = await seal(evil, { kind: "status", from: "mac-q", to: "the-box", at: clock.now(), body: {} });
    const before = key.signs;
    for (let i = 0; i < 50; i++) await b.agent.receive({ ...forged, m: forged.m.replace(/"id":"[0-9a-f]+"/, `"id":"${i.toString(16).padStart(32, "0")}"`) }, "100.64.0.66");
    expect(key.signs - before).toBe(BUCKET_SIZE);
    // Another address has its own bucket.
    expect(replyOf(await b.agent.receive(forged, "100.64.0.67")).unsigned).toBeUndefined();
  });

  test("a forged request under a paired Mac's name gets an unsigned refusal", async () => {
    const key = counting();
    const { clock, a, b } = await two({ boxKey: key });
    await pair(a, b);
    const forged = await seal(testKey(), { kind: "status", from: "mac-a", to: "the-box", at: clock.now(), body: {} });
    const before = key.signs;
    const r = replyOf(await b.agent.receive(forged, "100.64.0.66"));
    expect([r.unsigned, r.body.code, key.signs - before]).toEqual([true, "untrusted-key", 0]);
  });

  test("4 asks from one address leave pairing open for everyone else", async () => {
    const { clock, a, b } = await two();
    const said: (string | undefined)[] = [];
    for (const name of ["mac-x", "mac-y", "mac-z", "mac-w"]) {
      const { evil, nonce, env } = await ask(clock, name);
      said.push(replyOf(await b.agent.receive(env, "100.64.0.66")).body.code as string | undefined);
      await b.agent.receive(await seal(evil, { kind: "pair-reveal", from: name, to: "the-box", at: clock.now(), body: { nonce } }), "100.64.0.66");
    }
    expect(said).toEqual([undefined, "pairing-busy", "pairing-busy", "pairing-busy"]);
    expect(b.agent.pairing().map((p) => p.peer)).toEqual(["mac-x"]);
    const real = await a.agent.pair("the-box");
    expect(real.ok).toBe(true);
  });

  test("a stranger's asks never enter the replay cache, which stays bounded", async () => {
    const { clock, b } = await two();
    for (let i = 0; i < 300; i++) await b.agent.receive((await ask(clock, `mac-${i}`)).env, `100.64.1.${i % 250}`);
    expect((b.agent.peers as unknown as { seen: Seen }).seen.size).toBe(0);
    const seen = new Seen(3);
    expect(["a", "b", "c", "d"].map((id) => seen.fresh(id, 0))).toEqual(["fresh", "fresh", "fresh", "full"]);
    expect(seen.fresh("a", 1)).toBe("used");
    expect(seen.fresh("d", 11 * 60_000)).toBe("fresh"); // the old ones aged out
    expect(seen.size).toBe(1);
  });

  test("buckets refill with time, and are bounded in number", () => {
    const b = new Buckets(2, 1000, 3);
    expect([b.take("x", 0), b.take("x", 0), b.take("x", 0)]).toEqual([true, true, false]);
    expect(b.take("x", 1000)).toBe(true);
    for (const ip of ["p", "q", "r", "s"]) b.take(ip, 0);
    expect(b.held).toBe(3);
    expect(BUCKET_EVERY_MS).toBeGreaterThan(0);
  });

  test("at most n signs at once: a known key's waits, a stranger's is dropped", async () => {
    const cap = new SignCap(2);
    let open = 0;
    let most = 0;
    const slow = () => new Promise<string>((r) => (open++, (most = Math.max(most, open)), setTimeout(() => (open--, r("s")), 5)));
    const known = Promise.all([1, 2, 3, 4].map(() => cap.run(slow, true)));
    expect(await cap.run(slow, false)).toBeUndefined();
    expect(await known).toEqual(["s", "s", "s", "s"]);
    expect(most).toBe(2);
  });
});

describe("Tailscale says who asks", () => {
  test("a name Tailscale doesn't give that address is refused; Tailscale's account shows in the prompt", async () => {
    const { clock, b } = await two();
    b.host.whois = async (ip) => (ip === "100.64.0.5" ? { name: "mac-a", owner: "someone@example.com" } : ip === "100.64.0.6" ? { name: "other" } : undefined);
    const as = async (name: string, ip: string) => replyOf(await b.agent.receive((await ask(clock, name)).env, ip)).body;
    expect((await as("mac-a", "100.64.0.6")).refused).toMatch(/asked to pair as mac-a, but Tailscale calls it other/);
    expect((await as("mac-q", "100.64.0.7")).refused).toMatch(/Tailscale on the-box doesn't know this Mac's address/);
    const { evil, nonce, env } = await ask(clock, "MAC-A");
    expect(replyOf(await b.agent.receive(env, "100.64.0.5")).body.refused).toBeUndefined();
    await b.agent.receive(await seal(evil, { kind: "pair-reveal", from: "MAC-A", to: "the-box", at: clock.now(), body: { nonce } }), "100.64.0.5");
    expect(b.agent.pairing()[0]!.tailnet).toBe("Tailscale says this is mac-a, signed in as someone@example.com");
  });

  test("Tailscale that can't say: the ask is refused, plainly", async () => {
    const { clock, b } = await two();
    b.host.whois = async () => {
      throw new Error("not running");
    };
    expect(replyOf(await b.agent.receive((await ask(clock, "mac-a")).env, "100.64.0.5")).body.refused).toMatch(/couldn't ask Tailscale/);
    expect(b.agent.pairing()).toEqual([]);
  });
});

describe("paired Macs", () => {
  test("an unsigned 'not paired' is shown but changes nothing; a signed one lets go", async () => {
    const { net, a, b } = await two();
    await pair(a, b);
    const real = net.agents.get("the-box")!;
    net.agents.set("the-box", { ...real, receive: async () => ({ refused: "mac-a isn't paired with the-box: pair again", code: "not-paired" }) } as never);
    expect(await a.agent.readPeer("the-box")).toMatch(/isn't paired/);
    expect(a.agent.model.peers["the-box"]!.pairing).toBe("paired");
    net.agents.set("the-box", real);
    b.agent.local({ type: "unpair", peer: "mac-a" });
    await a.agent.readPeer("the-box");
    expect(a.agent.model.peers["the-box"]!.pairing).toBe("not-paired");
  });

  test("a replayed request is refused, unsigned", async () => {
    const { clock, a, b } = await two();
    await pair(a, b);
    const env = await seal(a.key, { kind: "status", from: "mac-a", to: "the-box", at: clock.now(), body: {} });
    expect(replyOf(await b.agent.receive(env, "mac-a")).unsigned).toBeUndefined();
    expect(replyOf(await b.agent.receive(env, "mac-a")).body).toMatchObject({ code: "replayed" });
  });

  test("a command for a Mac Tailscale says is offline fails at once, plainly; nothing is sent or queued", async () => {
    const { net, a, b } = await two();
    await pair(a, b);
    a.agent.shell.addresses["the-box"] = "100.64.0.2";
    a.host.f.addresses = { "100.64.0.2": false };
    await a.agent.turn();
    const sent = net.sent.length;
    const r = await a.agent.remote("the-box", { type: "pause" });
    expect(r).toMatchObject({ ok: false, why: "the-box is offline, Tailscale says, so nothing was sent: wake the-box, or open Tailscale on it, then try again" });
    expect(net.sent.length).toBe(sent);
  });

  test("a paired Mac that moved to a new tailnet address is found there by its name", async () => {
    const { net, a, b } = await two();
    await pair(a, b);
    net.agents.set("100.64.0.9", b.agent);
    a.agent.shell.addresses["the-box"] = "100.64.0.2";
    a.host.f.addresses = { "100.64.0.9": true };
    a.host.f.names = { "the-box": "100.64.0.9" };
    await a.agent.turn();
    await settle();
    expect(a.agent.shell.addresses["the-box"]).toBe("100.64.0.9");
    expect(a.logs).toContain("the-box is at a new tailnet address, 100.64.0.9: Tailscale no longer lists 100.64.0.2");
    expect(await a.agent.readPeer("the-box")).toBeUndefined();
  });

  test("another machine given a paired Mac's name gets only a status read, and the address stays until the real one answers", async () => {
    const { clock, net, a, b } = await two();
    await pair(a, b);
    const key = a.agent.model.peers["the-box"]!.key;
    // Another Workshop Mac, its own keys, called the-box too (shared in from another tailnet, or newly joined).
    const other = mac("the-box", { clock, net: new Net() });
    await other.agent.start({ loop: false });
    installed(other.agent);
    net.agents.set("100.64.0.9", other.agent);
    net.agents.set("100.64.0.2", b.agent);
    a.agent.shell.addresses["the-box"] = "100.64.0.2";
    a.host.f.addresses = { "100.64.0.9": true };
    a.host.f.names = { "the-box": "100.64.0.9" };
    const sent = net.sent.length;
    await a.agent.turn();
    await settle();
    await a.agent.turn();
    await settle();
    expect(a.agent.shell.addresses["the-box"]).toBe("100.64.0.2");
    expect(net.sent.slice(sent).map((e) => JSON.parse(e.m).kind)).toEqual(["status", "status"]);
    expect(a.agent.model.peers["the-box"]).toMatchObject({ pairing: "paired", key });
    expect(a.logs.filter((l) => l.includes("isn't the the-box paired with this Mac"))).toHaveLength(1);
    // A command goes to the address kept, never to the other machine.
    const before = net.sent.length;
    expect((await a.agent.remote("the-box", { type: "pause" })).ok).toBe(true);
    expect(net.sent.length).toBeGreaterThan(before);
    expect(b.agent.model.admission.state).toBe("paused");
    expect(other.agent.model.admission.state).not.toBe("paused");
    // Nothing answers at the new address: it isn't kept either.
    net.down.add("100.64.0.9");
    await a.agent.turn();
    await settle();
    expect(a.agent.shell.addresses["the-box"]).toBe("100.64.0.2");
  });
});

describe("a pairing broken off by a network blip", () => {
  test("the reveal lost on the way: asking again goes ahead at once, not after 5 min", async () => {
    const { net, a, b } = await two();
    net.tamper = (e) => {
      if (JSON.parse(e.m).kind === "pair-reveal") throw new Error("connection reset");
      return e;
    };
    expect((await a.agent.pair("the-box")).ok).toBe(false);
    delete net.tamper;
    const r = await a.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    expect(b.agent.pairing().map((p) => p.peer)).toEqual(["mac-a"]);
    expect((await confirm(a, "the-box", b.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    expect(b.agent.model.peers["mac-a"]).toMatchObject({ pairing: "paired", key: a.key.key });
  });

  test("the reveal landed but its answer was lost: the box's half-done code goes, and the retry's is the one shown", async () => {
    const { net, a, b } = await two();
    net.tamper = (e) => {
      if (JSON.parse(e.m).kind === "pair-reveal") net.loseReplies = 1;
      return e;
    };
    expect((await a.agent.pair("the-box")).ok).toBe(false);
    const stale = b.agent.pairing()[0]!.code;
    delete net.tamper;
    const r = await a.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    expect(b.agent.pairing()).toHaveLength(1);
    expect(b.agent.pairing()[0]!.code).toBe(r.code);
    expect(r.code).not.toBe(stale);
    expect((await confirm(a, "the-box", r.code)).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    expect(b.agent.model.peers["mac-a"]).toMatchObject({ pairing: "paired", key: a.key.key });
  });
});

describe("reading a paired Mac", () => {
  test("one read at a time: a slow Mac isn't read again while a read is under way, and a read asked for then follows it", async () => {
    const { net, a, b } = await two();
    await pair(a, b);
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const receive = b.agent.receive.bind(b.agent);
    b.agent.receive = async (raw, from) => (await gate, receive(raw, from));
    const reads = () => net.sent.filter((e) => JSON.parse(e.m).kind === "status").length;
    const before = reads();
    const round = a.agent.readPeers();
    void a.agent.readPeers();
    void a.agent.readPeers();
    const asked = [a.agent.readPeer("the-box"), a.agent.readPeer("the-box")];
    await settle();
    expect(reads() - before).toBe(1);
    open();
    await round;
    expect(await Promise.all(asked)).toEqual([undefined, undefined]);
    expect(reads() - before).toBe(2);
  });
});

describe("a pairing whose nonce is gone", () => {
  test("a restart ends it, and says so", async () => {
    const { clock, net, a, b } = await two();
    const r = await a.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    const again = mac("the-box", { clock, net, dir: b.dir, key: b.key, host: b.host });
    await again.agent.start({ loop: false });
    expect(again.agent.model.peers["mac-a"]!.pairing).toBe("not-paired");
    await settle();
    expect(again.notices.join("\n")).toContain("the pairing with mac-a ended because Workshop restarted on this Mac: pair again to finish it");
  });

  test("approving after it ran out says so, and ends it", async () => {
    const { a, b } = await two();
    const r = await a.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    (a.agent.peers as unknown as { pending: Map<string, unknown> }).pending.clear();
    const c = await confirm(a, "the-box", b.agent.pairing()[0]!.code);
    expect(c).toMatchObject({ ok: false, why: expect.stringMatching(/^the pairing with the-box ran out/) });
    expect(a.agent.model.peers["the-box"]!.pairing).toBe("not-paired");
  });

  test("a reveal the other Mac no longer expects gets 'ran out', unsigned", async () => {
    const { clock, b } = await two();
    const { evil, nonce } = await ask(clock, "mac-q");
    const back = replyOf(await b.agent.receive(await seal(evil, { kind: "pair-reveal", from: "mac-q", to: "the-box", at: clock.now(), body: { nonce } }), "100.64.0.5"));
    expect(back.unsigned).toBe(true);
    expect(back.body.refused).toMatch(/^the pairing with the-box ran out/);
  });
});
