// The person key's handover (src/shell/handover.ts): after rc.6 moves this Mac's person key into Taskbox's
// protected keychain, the old key's signed statement moves each paired Mac's pin to the new key, with no pairing
// again. Only a statement the pinned old key signed, from the Mac whose device key is pinned, moves a pin; it is
// sent to each paired Mac as it answers, and the old key's files go once every one has taken it. With no
// statement to make, each paired Mac shows plainly that it must be paired again. All with fake keys: nothing here
// touches the Secure Enclave, the keychain or Touch ID.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirm, FakeClock, installed, mac, Net, personKey, settle, type Mac, id } from "./shell-kit.ts";
import { type Handover, HANDOVER_FILES, handoverText } from "../src/shell/handover.ts";
import { say } from "../src/copy/copy.ts";

async function pair(x: Mac, y: Mac) {
  y.agent.peers.openToPairing(); // its person has Add a Mac open
  const r = await x.agent.pair(y.agent.model.self.name);
  if (!r.ok) throw new Error(r.why);
  const code = y.agent.pairing().find((p) => p.name === x.agent.model.self.name)!.code;
  expect((await confirm(x, y.agent.model.self.name, code)).ok).toBe(true);
  expect((await confirm(y, x.agent.model.self.name, r.code)).ok).toBe(true);
  await settle();
}

// mac-a, paired with the-box and mac-c, then updated: its app has a new person key, and says what became of the
// old one (handover). The old key's files are where rc.5 kept them.
async function updated(h: (old: ReturnType<typeof personKey>, next: ReturnType<typeof personKey>) => Handover) {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("the-box", { clock, net });
  const c = mac("mac-c", { clock, net });
  for (const m of [a, b, c]) await m.agent.start({ loop: false }), installed(m.agent);
  await pair(a, b);
  await pair(a, c);
  await pair(c, b);
  const old = a.person as ReturnType<typeof personKey>;
  const next = personKey();
  const dir = a.agent.d.paths.key;
  mkdirSync(dir, { recursive: true });
  for (const f of HANDOVER_FILES) writeFileSync(join(dir, f), "rc.5");
  let said: Handover | undefined = h(old, next);
  Object.assign(a.agent.d, { person: () => next.key, handover: () => (HANDOVER_FILES.some((f) => existsSync(join(dir, f))) ? said : undefined) });
  return { clock, net, a, b, c, old, next, dir, set: (x?: Handover) => void (said = x) };
}

const signed = (by: ReturnType<typeof personKey>, old: string, next: string): Handover => ({ state: "made", old, sig: by.signNow(handoverText(old, next)) });
const kept = (dir: string) => HANDOVER_FILES.filter((f) => existsSync(join(dir, f)));

describe("the person key's handover", () => {
  test("each paired Mac takes the new key from the old one's statement; then the old key's files go", async () => {
    const { a, b, c, old, next, dir } = await updated((o, n) => signed(o, o.key, n.key));
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(old.key);
    await a.agent.readPeers();
    await settle();
    for (const m of [b, c]) expect(m.agent.model.machines[id("mac-a")]!.personKey).toBe(next.key);
    expect(Object.values(a.agent.model.machines).map((p) => p.handover)).toEqual([undefined, undefined]);
    expect(kept(dir)).toEqual([]);
    expect(a.agent.shell.handover).toBeUndefined();
    // Nothing for the person to do on either side.
    for (const m of [a, b, c]) expect(m.agent.view().needsYou).toEqual([]);
  });

  test("a Mac that is offline takes it when it answers again; the files stay until then", async () => {
    const { net, a, b, c, next, dir } = await updated((o, n) => signed(o, o.key, n.key));
    net.down.add("mac-c");
    await a.agent.readPeers();
    await settle();
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(next.key);
    expect(a.agent.model.machines[id("mac-c")]!.handover).toBe("due");
    expect(kept(dir)).toEqual([...HANDOVER_FILES]);
    // A restart keeps what is still due, and marks nothing again.
    await a.agent.readPeers();
    expect(a.agent.model.machines[id("the-box")]!.handover).toBeUndefined();
    net.down.delete("mac-c");
    await a.agent.readPeers();
    await settle();
    expect(c.agent.model.machines[id("mac-a")]!.personKey).toBe(next.key);
    await a.agent.readPeers();
    expect(kept(dir)).toEqual([]);
  });

  test("a statement the pinned key didn't sign moves no pin: the Mac that refused it shows it must be paired again", async () => {
    const other = personKey();
    const { a, b, old, dir } = await updated((_o, n) => signed(other, other.key, n.key));
    await a.agent.readPeers();
    await settle();
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(old.key);
    expect(a.agent.model.machines[id("the-box")]!.handover).toBe("lost");
    expect(a.notices.some((n) => n.includes("the-box didn't take this Mac's new approval key"))).toBe(true);
    expect(a.agent.view().needsYou).toContainEqual({ mac: "the-box", text: say("mac.handover-lost", { mac: "the-box" }), action: "" });
    // None can take it, so nothing is kept for it.
    await a.agent.readPeers();
    expect(kept(dir)).toEqual([]);
  });

  test("a signature over another new key moves no pin", async () => {
    const { a, b, old, next } = await updated((o) => signed(o, o.key, personKey().key));
    expect(next.key).not.toBe(old.key);
    await a.agent.readPeers();
    await settle();
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(old.key);
    expect(a.agent.model.machines[id("the-box")]!.handover).toBe("lost");
    expect(a.logs.some((l) => l.includes("handover can't be sent"))).toBe(true);
  });

  test("only a Mac hands over its own key: a third Mac can't move another's pin, signed or not", async () => {
    const { b, c, old } = await updated((o, n) => signed(o, o.key, n.key));
    const mine = personKey();
    const r = await c.agent.remote(id("the-box"), { type: "hand-over", peer: id("mac-a"), old: old.key, new: mine.key, sig: old.signNow(handoverText(old.key, mine.key)) } as never);
    expect(!r.ok && r.why).toBe(say("pair.handover-not-own", { mac: "mac-c", peer: "mac-a" }));
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(old.key);
  });

  test("the engine takes no handover the shell didn't check, and no pin moves any other way", async () => {
    const { a, b, old, next } = await updated((o, n) => signed(o, o.key, n.key));
    const key = b.agent.model.machines[id("mac-a")]!.key!;
    const r = b.agent.apply({ type: "hand-over", peer: id("mac-a"), old: old.key, new: next.key, sig: "", by: { machine: id("mac-a"), key, at: b.agent.now } });
    expect(r.refused?.why).toBe(say("pair.handover-unsigned", { mac: "mac-a" }));
    // A forged signature is refused before the engine sees it.
    const f = await a.agent.remote(id("the-box"), { type: "hand-over", peer: id("mac-a"), old: old.key, new: next.key, sig: next.signNow(handoverText(old.key, next.key)) } as never);
    expect(!f.ok && f.why).toBe(say("handover.bad-sig", { mac: "mac-a" }));
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(old.key);
  });

  test("no statement can be made (the old key is gone or unreadable): each paired Mac shows plainly it must be paired again", async () => {
    const { a, dir } = await updated(() => ({ state: "lost" }));
    await a.agent.readPeers();
    const needs = a.agent.view().needsYou;
    for (const m of ["the-box", "mac-c"]) expect(needs).toContainEqual({ mac: m, text: say("mac.handover-lost", { mac: m }), action: "" });
    expect(kept(dir)).toEqual([]);
    // Unpaired, ready to pair again: it goes.
    a.agent.apply({ type: "peer-removed", peer: id("the-box") });
    expect(a.agent.view().needsYou.some((n) => n.mac === "the-box")).toBe(false);
  });

  test("while the old key hasn't signed yet nothing is sent; with no paired Mac nothing needs signing and the files go", async () => {
    const t = await updated(() => ({ state: "due" }));
    await t.a.agent.readPeers();
    await settle();
    expect(t.b.agent.model.machines[id("mac-a")]!.personKey).toBe(t.old.key);
    expect(kept(t.dir)).toEqual([...HANDOVER_FILES]);
    // Signed: sent at the next read.
    t.set(signed(t.old, t.old.key, t.next.key));
    await t.a.agent.readPeers();
    await settle();
    expect(t.b.agent.model.machines[id("mac-a")]!.personKey).toBe(t.next.key);

    const u = await updated(() => ({ state: "due" }));
    for (const p of ["the-box", "mac-c"]) u.a.agent.apply({ type: "peer-removed", peer: id(p) });
    await u.a.agent.readPeers();
    expect(kept(u.dir)).toEqual([]);
  });

  test("a statement sent again changes nothing; an older one, once the pin has moved on, is refused", async () => {
    const { a, b, old, next } = await updated((o, n) => signed(o, o.key, n.key));
    const first = { type: "hand-over", peer: id("mac-a"), old: old.key, new: next.key, sig: old.signNow(handoverText(old.key, next.key)) };
    await a.agent.readPeers();
    await settle();
    expect((await a.agent.remote(id("the-box"), first as never)).ok).toBe(true);
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(next.key);
    const third = personKey();
    expect((await a.agent.remote(id("the-box"), { type: "hand-over", peer: id("mac-a"), old: next.key, new: third.key, sig: next.signNow(handoverText(next.key, third.key)) } as never)).ok).toBe(true);
    const r = await a.agent.remote(id("the-box"), first as never);
    expect(!r.ok && r.why).toBe(say("pair.handover-other-key", { mac: "mac-a", me: "the-box" }));
    expect(b.agent.model.machines[id("mac-a")]!.personKey).toBe(third.key);
  });
});
