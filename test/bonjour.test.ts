// Bonjour on the direct path (src/shell/bonjour.ts), with a fake helper: no Bonjour, no Local Network, nothing on
// this Mac's network. What the helper says becomes Add a Mac's rows; it runs only while wanted; it holds a bounded
// number; it never lists this Mac, a look-alike name, a VM bridge's address or one off this Mac's networks; each
// row's hello is kept a while; and with no helper, or with Tailscale installed, everything works as before.
import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { Bonjour, BONJOUR_ARG, BONJOUR_MAX, BONJOUR_RETRY_MS, BONJOUR_SERVICE, eventOf, type Helper, isInstanceName, type SpawnHelper } from "../src/shell/bonjour.ts";
import { directNetwork } from "../src/shell/direct.ts";
import { realHost } from "../src/shell/host.ts";
import { HELLO_AT_ONCE, HELLO_KEPT_MS, keptHello, listMacs, macsOf, rowLine } from "../src/shell/macs.ts";
import type { Machine, Network, NetworkRead } from "../src/shell/network.ts";
import { PEER_PORT } from "../src/shell/wire.ts";

const nic = (address: string, netmask = "255.255.255.0") => [{ family: "IPv4", address, netmask, internal: false, mac: "00:00:00:00:00:00", cidr: `${address}/24` }] as NetworkInterfaceInfo[];
const IFS = { lo0: [{ ...nic("127.0.0.1")[0]!, internal: true }], en0: nic("192.168.1.20"), en1: nic("10.0.0.5"), bridge100: nic("192.168.64.1"), utun4: nic("100.64.0.1") };
const APP = "/Applications/Taskbox.app";

// A fake helper: the argv it was started with, lines it "writes", and its end.
function fakeSpawn() {
  const runs: { argv: string[]; say(l: string): void; end(code?: number): void; killed: boolean }[] = [];
  const spawn = (argv: string[], onLine: (l: string) => void): Helper => {
    let end!: (code: number | null) => void;
    const exited = new Promise<number | null>((r) => (end = r));
    const run = { argv, say: onLine, end: (code = 0) => end(code), killed: false };
    runs.push(run);
    return { kill: () => ((run.killed = true), end(null)), exited };
  };
  return { runs, spawn };
}

function bonjour(o: { app?: string; spawn?: SpawnHelper } = {}) {
  const f = fakeSpawn();
  let t = 0;
  const logs: string[] = [];
  const b = new Bonjour({ app: o.app ?? APP, spawn: o.spawn ?? f.spawn, now: () => t, log: (l) => void logs.push(l) });
  return { b, runs: f.runs, logs, tick: (ms: number) => void (t += ms) };
}
const ADVERT = { name: "mac-a", port: PEER_PORT, interfaces: ["en0", "en1"] };
const settle = () => new Promise((r) => setTimeout(r, 0));
const all = () => true;

describe("the helper's lines", () => {
  test("found, lost, denied and failed are read; anything else, and addresses that aren't a direct IPv4, are dropped", () => {
    expect(eventOf(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30", "fe80::1", "100.64.0.2", "127.0.0.1", "mac-c"], port: 47821 }))).toEqual({ found: "mac-b", addresses: ["192.168.1.30"], port: 47821 });
    expect(eventOf(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30"], port: 99999 }))).toEqual({ found: "mac-b", addresses: ["192.168.1.30"], port: PEER_PORT });
    expect(eventOf('{"lost":"mac-b"}')).toEqual({ lost: "mac-b" });
    expect(eventOf('{"denied":true}')).toEqual({ denied: true });
    expect(eventOf('{"failed":"dns_sd -65537"}')).toEqual({ failed: "dns_sd -65537" });
    for (const l of ["", "not json", "[]", "{}", '{"found":""}', '{"found":"a"}', '{"lost":1}']) expect([l, eventOf(l)]).toEqual([l, undefined]);
  });

  test("only a LocalHostName-shaped name is taken, never rewritten: a look-alike can't become or remove a real Mac", () => {
    for (const n of ["mac-b", "Mac-Studio", "a", "x".repeat(63)]) expect([n, isInstanceName(n)]).toEqual([n, true]);
    for (const n of ["Mac-Studio​", "Mac‑Studio", "Mаc-Studio", "mac b", "-mac", "mac-", "x".repeat(64), "mac.b", "", "Mac-Studio\u0007"]) expect([n, isInstanceName(n)]).toEqual([n, false]);
    expect(eventOf(JSON.stringify({ found: "Mac-Studio​", addresses: ["192.168.1.66"] }))).toBeUndefined();
    expect(eventOf(JSON.stringify({ lost: "Mac-Studio​" }))).toBeUndefined();
    const x = bonjour();
    x.b.want(ADVERT);
    x.runs[0]!.say(JSON.stringify({ found: "Mac-Studio", addresses: ["192.168.1.30"] }));
    x.runs[0]!.say(JSON.stringify({ found: "Mac-Studio​", addresses: ["192.168.1.66"] }));
    x.runs[0]!.say(JSON.stringify({ lost: "Mac-Studio﻿" }));
    expect(x.b.machines("mac-a", all).map((m) => m.address)).toEqual(["192.168.1.30"]);
  });

  test("the service type is a valid DNS-SD one, and in the app's Info.plist", async () => {
    expect(BONJOUR_SERVICE).toMatch(/^_[a-z0-9-]{1,15}\._tcp$/);
    const plist = await Bun.file(new URL("../app/Info.plist", import.meta.url)).text();
    expect(plist).toContain(`<key>NSBonjourServices</key><array><string>${BONJOUR_SERVICE}</string></array>`);
    expect(plist).toMatch(/<key>NSLocalNetworkUsageDescription<\/key><string>[^<]{20,}<\/string>/);
  });
});

describe("the helper, while wanted", () => {
  test("starts Taskbox.app's binary with the name, port and LAN interfaces; a change starts it afresh; undefined stops it", () => {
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
    expect([none.runs.length, none.b.on, none.b.machines("mac-a", all)]).toEqual([0, false, []]);
    const fails = bonjour({ spawn: () => undefined });
    fails.b.want(ADVERT);
    expect(fails.b.on).toBe(false);
  });

  test("a helper that ends by itself isn't started again for a while, what it found goes, and a failing exit is logged", async () => {
    const x = bonjour();
    x.b.want(ADVERT);
    x.runs[0]!.say(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30"], port: PEER_PORT }));
    x.runs[0]!.end(1);
    await settle();
    expect([x.b.on, x.b.machines("mac-a", all)]).toEqual([false, []]);
    expect(x.logs).toEqual(["Add a Mac's search for Macs on this network stopped (exit 1); it starts again within a minute while Add a Mac is open. Meanwhile, type the other Mac's address."]);
    x.b.want(ADVERT);
    expect(x.runs.length).toBe(1);
    x.tick(BONJOUR_RETRY_MS);
    x.b.want(ADVERT);
    x.runs[1]!.end(0);
    await settle();
    expect(x.logs.length).toBe(1);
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
    say({ found: "mac-b", addresses: [] });
    expect(x.b.machines("mac-a", keep)).toEqual([]);
  });

  test("a flood holds at most BONJOUR_MAX, and a Mac already held is still updated", () => {
    const x = bonjour();
    x.b.want(ADVERT);
    for (let i = 0; i < 200; i++) x.runs[0]!.say(JSON.stringify({ found: `fake-${i}`, addresses: [`192.168.1.${(i % 200) + 30}`] }));
    expect(x.b.machines("mac-a", all).length).toBe(BONJOUR_MAX);
    x.runs[0]!.say(JSON.stringify({ found: "fake-0", addresses: ["192.168.1.250"] }));
    expect(x.b.machines("mac-a", all).find((m) => m.name === "fake-0")!.address).toBe("192.168.1.250");
  });

  test("Local Network denied is logged once; failures are logged once a run, however many come", () => {
    const x = bonjour();
    x.b.want(ADVERT);
    for (let i = 0; i < 3; i++) x.runs[0]!.say('{"denied":true}');
    for (let i = 0; i < 100; i++) x.runs[0]!.say(`{"failed":"dns_sd -${65537 + i}"}`);
    expect(x.b.denied).toBe(true);
    expect(x.logs).toEqual([
      "Add a Mac can't list Macs on this network: macOS's Local Network permission is off for taskbox. Turn it on in System Settings > Privacy & Security > Local Network, or type the other Mac's address.",
      "Add a Mac can't list Macs on this network just now (dns_sd -65537): type the other Mac's address.",
    ]);
    x.runs[0]!.say(JSON.stringify({ found: "mac-b", addresses: ["192.168.1.30"] }));
    expect(x.b.denied).toBe(false);
  });
});

describe("Add a Mac's list, with Bonjour", () => {
  const found = (): Machine[] => [{ id: "bonjour:mac-b", online: true, address: "192.168.1.30", name: "mac-b", os: "taskbox" }, { id: "bonjour:vm", online: true, address: "192.168.64.9", name: "vm", os: "taskbox" }, { id: "bonjour:far", online: true, address: "172.16.0.9", name: "far", os: "taskbox" }];
  const local = (machines: Machine[]): NetworkRead => ({ ok: true, state: { running: true, state: "direct", machines, local: true, self: "192.168.1.20" } });

  test("the direct network lists the Macs found on a network it is directly on: never behind a VM bridge or routed", async () => {
    const n = directNetwork({ interfaces: () => IFS, found: (keep) => found().filter((m) => keep(m.address!)) });
    const r = await n.nearby();
    expect(r.ok && r.state.machines.map((m) => m.name)).toEqual(["mac-b"]);
    expect(r.ok && r.state.local).toBe(true);
    expect(n.interfaces()).toEqual(["en0", "en1"]);
  });

  test("rows: picked like any, marked local, shown with their address; a row whose Mac answers to another name isn't listed", () => {
    const read = local([found()[0]!, { ...found()[0]!, id: "bonjour:fake", name: "fake", address: "192.168.1.66" }]);
    const r = macsOf(read, { names: [], addresses: [] }, { "192.168.1.66": { name: "mac-b", install: "installed" }, "192.168.1.30": { name: "mac-b", install: "installed" } });
    expect(r).toEqual({ ok: true, local: true, macs: [{ name: "mac-b", address: "192.168.1.30", online: true, paired: false, taskbox: "installed" }] });
    if (!r.ok) throw new Error(r.why);
    expect(rowLine(r.macs[0]!, 0, 14, true)).toBe("mac-b          online, taskbox set up, 192.168.1.30");
  });

  test("hellos: at most HELLO_AT_ONCE at a time, and each address at most once per HELLO_KEPT_MS", async () => {
    const many = Array.from({ length: 30 }, (_, i): Machine => ({ id: `bonjour:m${i}`, online: true, address: `192.168.1.${100 + i}`, name: `m${i}`, os: "taskbox" }));
    let open = 0;
    let most = 0;
    let dials = 0;
    let t = 0;
    const hello = keptHello(async () => {
      dials++;
      most = Math.max(most, ++open);
      await settle();
      open--;
      return { taskbox: 1, install: "installed" };
    }, () => t);
    await listMacs(async () => local(many), hello, { names: [], addresses: [] });
    expect([dials, most]).toEqual([30, HELLO_AT_ONCE]);
    t += 5_000;
    await listMacs(async () => local(many), hello, { names: [], addresses: [] });
    expect(dials).toBe(30);
    t += HELLO_KEPT_MS;
    await listMacs(async () => local(many), hello, { names: [], addresses: [] });
    expect(dials).toBe(60);
  });

  // Tailscale's read and the direct path's, in turn.
  const net = (provider: string, r: NetworkRead): Network => ({ provider, nearby: async () => r }) as unknown as Network;
  const direct = (n: number): NetworkRead => local(found().slice(0, n));
  const nearbyOf = async (o: { withoutTailscale?: boolean }, ...nets: Network[]) => realHost((async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, tooBig: false })) as never, "/tmp", () => ({}) as never, () => [], () => 0, () => true, undefined, nets).nearby!(o);
  test("Tailscale installed: its read, up or not; the Macs found nearby only with no Tailscale, or once Without Tailscale was chosen", async () => {
    const tsUp: NetworkRead = { ok: true, state: { running: true, state: "Running", machines: [] } };
    const tsOff: NetworkRead = { ok: true, state: { running: false, state: "Stopped", machines: [] } };
    const tsSignedOut: NetworkRead = { ok: false, why: "unreadable", detail: "logged out" };
    const absent: NetworkRead = { ok: false, why: "absent", detail: "" };
    expect(await nearbyOf({}, net("tailscale", tsUp), net("direct", direct(1)))).toBe(tsUp);
    expect(await nearbyOf({ withoutTailscale: true }, net("tailscale", tsUp), net("direct", direct(1)))).toBe(tsUp);
    expect(await nearbyOf({}, net("tailscale", tsOff), net("direct", direct(1)))).toBe(tsOff);
    expect(await nearbyOf({}, net("tailscale", tsSignedOut), net("direct", direct(1)))).toBe(tsSignedOut);
    expect(await nearbyOf({ withoutTailscale: true }, net("tailscale", tsOff), net("direct", direct(1)))).toEqual(direct(1));
    expect(await nearbyOf({}, net("tailscale", absent), net("direct", direct(0)))).toEqual(direct(0));
  });
});
