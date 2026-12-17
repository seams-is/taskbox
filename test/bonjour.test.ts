// Bonjour on the direct path (src/shell/bonjour.ts), with a fake helper: no Bonjour, no Local Network, nothing on
// this Mac's network. What the helper says becomes Add a Mac's rows; it runs only while wanted; it never lists this
// Mac, a VM bridge's address or one off this Mac's networks; and with no helper everything works as before.
import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { Bonjour, BONJOUR_ARG, BONJOUR_RETRY_MS, BONJOUR_SERVICE, eventOf, type Helper, type SpawnHelper } from "../src/shell/bonjour.ts";
import { directNetwork } from "../src/shell/direct.ts";
import { realHost } from "../src/shell/host.ts";
import { macsOf } from "../src/shell/macs.ts";
import type { Network, NetworkRead } from "../src/shell/network.ts";
import { PEER_PORT } from "../src/shell/wire.ts";

const nic = (address: string, netmask = "255.255.255.0") => [{ family: "IPv4", address, netmask, internal: false, mac: "00:00:00:00:00:00", cidr: `${address}/24` }] as NetworkInterfaceInfo[];
const IFS = { lo0: [{ ...nic("127.0.0.1")[0]!, internal: true }], en0: nic("192.168.1.20"), en1: nic("10.0.0.5"), bridge100: nic("192.168.64.1"), utun4: nic("100.64.0.1") };
const APP = "/Applications/Taskbox.app";

// A fake helper: the argv it was started with, lines it "writes", and its end.
function fakeSpawn() {
  const runs: { argv: string[]; say(l: string): void; end(): void; killed: boolean }[] = [];
  const spawn = (argv: string[], onLine: (l: string) => void): Helper => {
    let end!: () => void;
    const exited = new Promise<void>((r) => (end = r));
    const run = { argv, say: onLine, end, killed: false };
    runs.push(run);
    return { kill: () => ((run.killed = true), end()), exited };
  };
  return { runs, spawn };
}

function bonjour(o: { app?: string; spawn?: SpawnHelper } = {}) {
  const f = fakeSpawn();
  let t = 0;
  const logs: string[] = [];
  const said: string[] = [];
  const b = new Bonjour({ app: o.app ?? APP, spawn: o.spawn ?? f.spawn, now: () => t, log: (l) => void logs.push(l), said: (s) => void said.push(s) });
  return { b, runs: f.runs, logs, said, tick: (ms: number) => void (t += ms) };
}
const ADVERT = { name: "mac-a", port: PEER_PORT, interfaces: ["en0", "en1"] };
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the helper's lines", () => {
  test("found, lost, denied and failed are read; anything else, and addresses that aren't a direct IPv4, are dropped", () => {
    expect(eventOf(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30", "fe80::1", "100.64.0.2", "127.0.0.1", "mac-c"], port: 47821 }))).toEqual({ found: "mac-b", addresses: ["192.168.1.30"], port: 47821 });
    expect(eventOf(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30"], port: 99999 }))).toEqual({ found: "mac-b", addresses: ["192.168.1.30"], port: PEER_PORT });
    expect(eventOf('{"lost":"mac-b"}')).toEqual({ lost: "mac-b" });
    expect(eventOf('{"denied":true}')).toEqual({ denied: true });
    expect(eventOf('{"failed":"dns_sd -65537"}')).toEqual({ failed: "dns_sd -65537" });
    // A name from the network is data: control characters out, cut to a DNS label.
    expect(eventOf(JSON.stringify({ found: `mac\u0007-b‮${"x".repeat(80)}`, addresses: [] }))).toEqual({ found: `mac -b ${"x".repeat(56)}`, addresses: [], port: PEER_PORT });
    for (const l of ["", "not json", "[]", "{}", '{"found":""}', '{"found":"a"}', '{"lost":1}']) expect([l, eventOf(l)]).toEqual([l, undefined]);
  });

  test("the service type is a valid DNS-SD one, and in the app's Info.plist", async () => {
    expect(BONJOUR_SERVICE).toMatch(/^_[a-z0-9-]{1,15}\._tcp$/);
    const plist = await Bun.file(new URL("../app/Info.plist", import.meta.url)).text();
    expect(plist).toContain(`<key>NSBonjourServices</key><array><string>${BONJOUR_SERVICE}</string></array>`);
    expect(plist).toMatch(/<key>NSLocalNetworkUsageDescription<\/key><string>[^<]{20,}<\/string>/);
  });
});

describe("the helper, while wanted", () => {
  test("starts Taskbox.app's binary with the name, port and LAN interfaces; a change starts it afresh; undefined stops it", async () => {
    const x = bonjour();
    x.b.want(ADVERT);
    x.b.want(ADVERT);
    expect(x.runs.map((r) => r.argv)).toEqual([[`${APP}/Contents/MacOS/Taskbox`, BONJOUR_ARG, "mac-a", String(PEER_PORT), "en0", "en1"]]);
    expect(x.b.on).toBe(true);
    x.b.want({ ...ADVERT, interfaces: ["en0"] });
    expect(x.runs.map((r) => r.killed)).toEqual([true, false]);
    x.b.want(undefined);
    expect([x.runs[1]!.killed, x.b.on]).toEqual([true, false]);
  });

  test("never started with no app, no LAN interface, or a spawn that fails: Add a Mac works as before", () => {
    const none = bonjour({ app: "" });
    none.b.want(ADVERT);
    none.b.want({ ...ADVERT, interfaces: [] });
    expect([none.runs.length, none.b.on, none.b.machines("mac-a", () => true)]).toEqual([0, false, []]);
    const fails = bonjour({ spawn: () => undefined });
    fails.b.want(ADVERT);
    expect(fails.b.on).toBe(false);
  });

  test("a helper that ends by itself isn't started again for a while, and what it found goes with it", async () => {
    const x = bonjour();
    x.b.want(ADVERT);
    x.runs[0]!.say(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30"], port: PEER_PORT }));
    x.runs[0]!.end();
    await settle();
    expect([x.b.on, x.b.machines("mac-a", () => true)]).toEqual([false, []]);
    x.b.want(ADVERT);
    expect(x.runs.length).toBe(1);
    x.tick(BONJOUR_RETRY_MS);
    x.b.want(ADVERT);
    expect(x.runs.length).toBe(2);
  });

  test("lists what it found, not this Mac, and only at an address kept; lost ones go", () => {
    const x = bonjour();
    x.b.want(ADVERT);
    const say = (v: unknown) => x.runs[0]!.say(JSON.stringify(v));
    say({ found: "mac-b", addresses: ["192.168.64.9", "192.168.1.30"], port: PEER_PORT });
    say({ found: "Mac-A", addresses: ["192.168.1.20"], port: PEER_PORT });
    say({ found: "mac-c", addresses: ["10.0.0.9"], port: 47999 });
    say({ found: "far", addresses: ["172.16.0.9"], port: PEER_PORT });
    const keep = (ip: string) => ip.startsWith("192.168.1.") || ip.startsWith("10.0.0.");
    expect(x.b.machines("mac-a", keep)).toEqual([
      { id: "bonjour:mac-b", online: true, address: "192.168.1.30", name: "mac-b", os: "taskbox" },
      { id: "bonjour:mac-c", online: true, address: "10.0.0.9:47999", name: "mac-c", os: "taskbox" },
    ]);
    say({ lost: "mac-c" });
    expect(x.b.machines("mac-a", keep).map((m) => m.name)).toEqual(["mac-b"]);
    expect(x.said).toEqual(["allowed", "allowed", "allowed", "allowed"]);
  });

  test("Local Network denied is logged once and said; a failure is logged; finding again says allowed", () => {
    const x = bonjour();
    x.b.want(ADVERT);
    x.runs[0]!.say('{"denied":true}');
    x.runs[0]!.say('{"denied":true}');
    x.runs[0]!.say('{"failed":"dns_sd -65537"}');
    expect(x.b.denied).toBe(true);
    expect(x.logs).toEqual([
      "Add a Mac can't list Macs on this network: macOS's Local Network permission is off for taskbox. Turn it on in System Settings > Privacy & Security > Local Network, or type the other Mac's address.",
      "Add a Mac can't list Macs on this network just now (dns_sd -65537): type the other Mac's address.",
    ]);
    x.runs[0]!.say(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30"] }));
    expect([x.b.denied, x.said]).toEqual([false, ["denied", "denied", "allowed"]]);
  });
});

describe("Add a Mac's list, with Bonjour", () => {
  const found = () => [{ id: "bonjour:mac-b", online: true, address: "192.168.1.30", name: "mac-b", os: "taskbox" }, { id: "bonjour:vm", online: true, address: "192.168.64.9", name: "vm", os: "taskbox" }, { id: "bonjour:far", online: true, address: "172.16.0.9", name: "far", os: "taskbox" }];

  test("the direct network lists the Macs found on a network it is directly on: never behind a VM bridge or routed", async () => {
    const n = directNetwork({ interfaces: () => IFS, found: (keep) => found().filter((m) => keep(m.address)) });
    const r = await n.nearby();
    expect(r.ok && r.state.machines.map((m) => m.name)).toEqual(["mac-b"]);
    expect(r.ok && r.state.local).toBe(true);
    expect(n.interfaces()).toEqual(["en0", "en1"]);
  });

  test("rows: a found Mac can be picked, marked local, and paired ones are marked", () => {
    const read: NetworkRead = { ok: true, state: { running: true, state: "direct", machines: [found()[0]!], local: true, self: "192.168.1.20" } };
    const r = macsOf(read, { names: [], addresses: [] });
    expect(r).toEqual({ ok: true, local: true, macs: [{ name: "mac-b", address: "192.168.1.30", online: true, paired: false }] });
    const p = macsOf(read, { names: ["mac-b"], addresses: ["192.168.1.30"] });
    expect(p.ok && p.macs[0]!.paired).toBe(true);
  });

  // Tailscale's read and the direct path's, in turn: the first running one that isn't local wins.
  const net = (provider: string, r: NetworkRead): Network => ({ provider, nearby: async () => r }) as unknown as Network;
  const direct = (n: number): NetworkRead => ({ ok: true, state: { running: true, state: "direct", machines: found().slice(0, n), local: true } });
  const nearbyOf = async (...nets: Network[]) => realHost((async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, tooBig: false })) as never, "/tmp", () => ({}) as never, () => [], () => 0, () => true, undefined, nets).nearby!();
  test("Tailscale up: its list. Tailscale off: the Macs found nearby, else what Tailscale says. No Tailscale: the direct path's", async () => {
    const tsUp: NetworkRead = { ok: true, state: { running: true, state: "Running", machines: [] } };
    const tsOff: NetworkRead = { ok: true, state: { running: false, state: "Stopped", machines: [] } };
    const absent: NetworkRead = { ok: false, why: "absent", detail: "" };
    expect(await nearbyOf(net("tailscale", tsUp), net("direct", direct(1)))).toBe(tsUp);
    expect(await nearbyOf(net("tailscale", tsOff), net("direct", direct(1)))).toEqual(direct(1));
    expect(await nearbyOf(net("tailscale", tsOff), net("direct", direct(0)))).toBe(tsOff);
    expect(await nearbyOf(net("tailscale", absent), net("direct", direct(0)))).toEqual(direct(0));
  });
});
