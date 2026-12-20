// A paired Mac the network lists online but whose taskbox port never answers: said plainly (a firewall or network
// access rule), as a reason on Reach's Waiting for login state. Taskbox not running there (refused), a sleeping Mac,
// a short blip and a Mac that quit stay as they were.
import { describe, expect, test } from "bun:test";
import { view } from "../src/engine/view.ts";
import { PEER_PORT } from "../src/shell/wire.ts";
import { KEY_B, M, MAC_B, NAME_B, NAME_C, S, answer, installed, paired } from "./engine-kit.ts";
import { confirm, FakeClock, installed as shellInstalled, mac, Net, settle } from "./shell-kit.ts";

const WORDS = `mac-b is on the network but taskbox's port ${PEER_PORT} doesn't answer: a firewall or network access rule (for example a tailnet policy) blocks it. Allow TCP ${PEER_PORT} between your Macs`;

describe("engine: the reason on not-answering", () => {
  function silent(blocked: boolean) {
    const b = paired(installed(undefined, undefined, NAME_C), [[NAME_B, KEY_B]]);
    const facts = (dt: number) => b.at(dt).ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [MAC_B]: true }, ...(blocked ? { blocked: { [MAC_B]: PEER_PORT } } : {}) } } });
    facts(0);
    return { b, facts };
  }
  test("online and blocked for 3 min: Needs you, with the plain words; the same without blocked is Waiting for login", () => {
    const x = silent(true);
    x.facts(M * 3 + S);
    const p = view(x.b.m, x.b.now).peers[0]!;
    expect(p.reach).toBe("not-answering");
    expect(p.headline).toMatchObject({ word: "Needs you", detail: WORDS.replace("mac-b", p.name) });
    expect(view(x.b.m, x.b.now).needsYou.map((n) => n.text)).toContain(p.headline!.detail);
    const y = silent(false);
    y.facts(M * 3 + S);
    expect(view(y.b.m, y.b.now).peers[0]!.headline!.word).toBe("Waiting for login");
  });
  test("a blip never says it: before 3 min it is greyed, as ever; when the network says offline it is Offline; a quit Mac is Stopped", () => {
    const x = silent(true);
    x.facts(M);
    expect(view(x.b.m, x.b.now).peers[0]!.headline!.word).not.toBe("Needs you");
    x.b.at(0).ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [MAC_B]: false }, blocked: { [MAC_B]: PEER_PORT } } } });
    x.b.at(M * 3).ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [MAC_B]: false }, blocked: { [MAC_B]: PEER_PORT } } } });
    expect(view(x.b.m, x.b.now).peers[0]!.headline!.word).toBe("Offline");
    const z = silent(true);
    answer(z.b, MAC_B, { stopped: true });
    z.facts(M * 4);
    expect(view(z.b.m, z.b.now).peers[0]!.headline!.word).toBe("Stopped");
  });
});

describe("shell: a fake network that lists the Mac online", () => {
  async function two() {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("mac-b", { clock, net });
    for (const m of [a, b]) await m.agent.start(), shellInstalled(m.agent);
    b.agent.peers.openToPairing();
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "mac-b", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    await settle();
    await a.agent.readPeers();
    a.host.f.addresses = { "mac-b": true };
    return { clock, net, a };
  }
  // Both ways blocked: its own messages stop reaching here too (else they would keep it fresh).
  const block = (net: Net) => (net.silent.add("mac-b"), net.down.add("mac-b"));
  const unblock = (net: Net) => (net.silent.delete("mac-b"), net.down.delete("mac-b"));
  const word = (a: Awaited<ReturnType<typeof two>>["a"]) => a.agent.view().peers[0]!.headline?.word;

  test("connects that time out turn after turn say the port is blocked, in the view and in taskbox check", async () => {
    const { clock, net, a } = await two();
    block(net);
    await clock.advance(M * 2);
    expect(word(a)).not.toBe("Needs you"); // not 3 min yet
    await clock.advance(M * 2);
    expect(a.agent.view().peers[0]!.headline).toMatchObject({ word: "Needs you", detail: WORDS });
    expect(await a.agent.readPeer(a.agent.view().peers[0]!.id)).toBe(WORDS);
    unblock(net);
    await clock.advance(20 * S);
    expect(word(a)).toBe("Ready");
  });

  test("a Mac that answers refusal (taskbox not running), one that may sleep, and one the network lists offline are not blocked", async () => {
    const { clock, net, a } = await two();
    net.down.add("mac-b"); // refused
    await clock.advance(M * 5);
    expect(word(a)).toBe("Waiting for login");
    net.down.delete("mac-b");
    await clock.advance(20 * S);
    a.agent.model.machines[a.agent.view().peers[0]!.id]!.read!.status.sleeps = true;
    block(net);
    await clock.advance(M * 5);
    expect(word(a)).toBe("Waiting for login");
    a.host.f.addresses = { "mac-b": false };
    await clock.advance(20 * S);
    expect(word(a)).toBe("Offline");
  });
});
