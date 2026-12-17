// The direct network (direct.ts) and its TLS (tls.ts): this machine's addresses, a certificate bound to the device
// key, pinning, pairing over TLS on loopback, and job VMs kept off the listener.
import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { realClock } from "../src/shell/clock.ts";
import type { Transport } from "../src/shell/agent.ts";
import { answersIn, directNetwork, isDirectAddress, lanOf } from "../src/shell/direct.ts";
import { merged } from "../src/shell/host.ts";
import { host, PAIR_WINDOW_MS, unreachedWhy } from "../src/shell/peer.ts";
import { PEER_NS } from "../src/shell/keys.ts";
import { httpTransport, serve } from "../src/shell/net.ts";
import { networkOf, VM_BLOCK } from "../src/shell/network.ts";
import { tailscaleNetwork, TAILNET_RANGE } from "../src/shell/tailnet.ts";
import { boundKey, makeIdentity, peek, Pinned, pinnedSession, statementOf, TLS_NS, tlsIdentity, TlsUnreadable } from "../src/shell/tls.ts";
import { boxAddresses, netArgs } from "../src/shell/work/tart.ts";
import { confirm, FakeClock, installed, type Mac, mac, testKey } from "./shell-kit.ts";
import { SOFTNET, TART } from "./work-fake.ts";

const nic = (address: string, internal = false, netmask = "255.255.255.0") => [{ family: "IPv4", address, netmask, internal, mac: "00:00:00:00:00:00", cidr: `${address}/24` }] as NetworkInterfaceInfo[];
// A Mac on Wi-Fi and Ethernet, with loopback, Tailscale's tunnel, a VM bridge, AWDL and an IPv6-only link.
const IFS = {
  lo0: nic("127.0.0.1", true),
  en0: nic("192.168.1.20"),
  en1: nic("10.0.0.5"),
  utun4: nic("100.64.0.1"),
  bridge100: nic("192.168.64.1"),
  awdl0: nic("169.254.9.9"),
  en5: [{ family: "IPv6", address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", internal: false, mac: "00:00:00:00:00:00", cidr: "fe80::1/64", scopeid: 5 }] as NetworkInterfaceInfo[],
};

describe("the direct network", () => {
  test("listens on the LAN addresses only: never loopback, a tunnel, a VM bridge or a peer-to-peer link", () => {
    const n = directNetwork({ interfaces: () => IFS });
    expect(n.listen()).toEqual(["192.168.1.20", "10.0.0.5"]);
    expect([n.provider, n.tls, n.encrypts]).toEqual(["direct", true, true]);
  });

  test("dials a machine's address on a network it can route to, never Tailscale's, loopback, multicast or a VM's", () => {
    const n = directNetwork({ interfaces: () => IFS });
    for (const ip of ["192.168.1.30", "10.1.2.3", "172.16.0.9", "169.254.1.2"]) expect([ip, n.allows(ip)]).toEqual([ip, true]);
    for (const ip of ["100.64.0.2", "100.127.255.1", "127.0.0.1", "0.0.0.0", "224.0.0.251", "255.255.255.255", "192.168.64.5", "192.168.1.020", "fe80::1", "mac-b"]) expect([ip, n.allows(ip)]).toEqual([ip, false]);
    // No two providers take one address: each address has one network, so one wire.
    const ts = tailscaleNetwork({ run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false }), now: () => 0, exists: () => false });
    for (const ip of ["100.64.0.2", "192.168.1.30"]) expect(networkOf([ts, n], ip)?.provider).toBe(ip.startsWith("100.") ? "tailscale" : "direct");
    expect(isDirectAddress("100.63.255.255")).toBe(true);
  });

  test("answers only another machine on a network this one is directly on: never a routed or public source, itself or a VM", () => {
    const n = directNetwork({ interfaces: () => IFS });
    for (const ip of ["192.168.1.30", "192.168.1.254", "10.0.0.9"]) expect([ip, n.answers!(ip)]).toEqual([ip, true]);
    // Public, another private network it routes to, this Mac's own addresses, Tailscale, a VM bridge, AWDL, loopback.
    for (const ip of ["203.0.113.7", "8.8.8.8", "172.16.0.9", "10.1.2.3", "192.168.2.30", "192.168.1.20", "10.0.0.5", "100.64.0.2", "192.168.64.5", "169.254.9.10", "127.0.0.1"]) expect([ip, n.answers!(ip)]).toEqual([ip, false]);
    // A network joined later is answered at once: the interfaces are read for each request.
    let ifs: NodeJS.Dict<NetworkInterfaceInfo[]> = { ...IFS };
    const m = directNetwork({ interfaces: () => ifs });
    expect(m.answers!("172.20.0.9")).toBe(false);
    ifs = { ...IFS, en7: nic("172.20.0.2") };
    expect(m.answers!("172.20.0.9")).toBe(true);
    expect(answersIn(lanOf({ en0: nic("203.0.113.2", false, "255.255.255.252") }), "203.0.113.1")).toBe(true); // a /30 uplink: its one other end
    expect(answersIn(lanOf({ en0: nic("203.0.113.2", false, "255.255.255.252") }), "203.0.113.7")).toBe(false);
  });

  test("finds nobody by itself (Add a machine takes a typed address); always up, and not linked with no address", async () => {
    const n = directNetwork({ interfaces: () => IFS });
    expect(await n.nearby()).toEqual({ ok: true, state: { running: true, state: "direct", machines: [], self: "192.168.1.20" } });
    expect(await n.look()).toEqual({ up: true, online: {} });
    const off = directNetwork({ interfaces: () => ({ lo0: nic("127.0.0.1", true) }) });
    expect([await off.look(), off.listen(), await off.health()]).toEqual([{ up: true, linked: false, online: {} }, [], "not-up"]);
  });

  test("job VMs stay off the listener: every address it binds is blocked in the VM, with @host, and a VM bridge is refused", () => {
    const n = directNetwork({ interfaces: () => IFS });
    const args = netArgs({ bin: TART, home: "/h", softnet: SOFTNET }, boxAddresses(IFS));
    const blocked = args[1]!.replace("--net-softnet-block=", "").split(",");
    for (const at of n.listen()) expect(blocked).toContain(`${at}/32`);
    expect(blocked).toContain("@host");
    expect(blocked).toContain(TAILNET_RANGE);
    expect(VM_BLOCK).toEqual([TAILNET_RANGE]); // the direct path adds no range: Softnet passes only global addresses
    // A VM's source address (vmnet's bridge subnet) is never answered, even if a public LAN address appeared on
    // this machine after the VM started and so isn't in its block list.
    expect(lanOf(IFS).bridges).toEqual([{ address: "192.168.64.1", netmask: "255.255.255.0" }]);
    expect(n.allows("192.168.64.2")).toBe(false);
  });
});

describe("which network a paired machine needs", () => {
  const look = (up: boolean, linked?: false) => ({ up, ...(linked === false ? { linked } : {}), online: {} });
  const nets = [tailscaleNetwork({ run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false }), now: () => 0, exists: () => false }), directNetwork({ interfaces: () => IFS })];

  const ts = (address: string) => ({ address, direct: false });
  const lan = (address: string) => ({ address, direct: true });

  test("paired over Tailscale with it down: the tailscale check and offline, as before", () => {
    expect(merged(nets, [look(false), look(true)], [ts("100.64.0.2")])).toMatchObject({ up: false, tailscaleDown: true });
    expect(merged(nets, [look(false), look(true)], [ts("mac-b")])).toMatchObject({ up: false, tailscaleDown: true }); // a MagicDNS name
  });

  test("paired only directly: Tailscale is never asked for, whatever the address; no address means not linked", () => {
    expect(merged(nets, [look(false), look(true)], [lan("192.168.1.30")])).toEqual({ up: true, online: {}, tailscaleDown: false });
    expect(merged(nets, [look(false), look(true, false)], [lan("192.168.1.30")])).toEqual({ up: true, linked: false, online: {}, tailscaleDown: false });
    // Its certificate was pinned at pairing: a name, or an address in Tailscale's range, is still the direct path.
    for (const at of ["studio.local", "studio", "100.64.1.1"]) expect([at, merged(nets, [look(false), look(true)], [lan(at)])]).toEqual([at, { up: true, online: {}, tailscaleDown: false }]);
  });

  test("paired both ways: on the network while either is up, and the check still says Tailscale is down", () => {
    expect(merged(nets, [look(false), look(true)], [ts("100.64.0.2"), lan("192.168.1.30")])).toMatchObject({ up: true, tailscaleDown: true });
  });
});

describe("TLS bound to the device key", () => {
  test("a P-256 certificate of its own, a trust anchor for 100 years from a day back", () => {
    const id = makeIdentity(Date.parse("2026-12-17T00:00:00Z"));
    const x = new X509Certificate(id.cert);
    expect([x.ca, x.publicKey.asymmetricKeyDetails?.namedCurve, x.validFrom, x.validTo]).toEqual([true, "prime256v1", "Dec 16 00:00:00 2026 GMT", "Dec 16 00:00:00 2126 GMT"]);
    expect(x.raw.toString("base64")).toBe(id.der);
    expect(x.verify(x.publicKey)).toBe(true);
  });

  test("made only when there is no file: 0600 in a 0700 folder, and read back the same", () => {
    const dir = mkdtempSync("/tmp/tb-tls-");
    try {
      const file = join(dir, "key", "tls.pem");
      const a = tlsIdentity(file, Date.now());
      expect([statSync(file).mode & 0o777, statSync(join(dir, "key")).mode & 0o777]).toEqual([0o600, 0o700]);
      expect(tlsIdentity(file, Date.now())).toEqual(a);
      expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a damaged or unreadable file is reported, never replaced: peers pinned its certificate", () => {
    const dir = mkdtempSync("/tmp/tb-tls-");
    try {
      const file = join(dir, "tls.pem");
      tlsIdentity(file, Date.now());
      const damaged = readFileSync(file, "utf8").replace(/BEGIN CERTIFICATE-----\n.{8}/, "BEGIN CERTIFICATE-----\nAAAAAAAA");
      writeFileSync(file, damaged);
      expect(() => tlsIdentity(file, Date.now())).toThrow(TlsUnreadable);
      expect(readFileSync(file, "utf8")).toBe(damaged);
      writeFileSync(file, "");
      expect(() => tlsIdentity(file, Date.now())).toThrow(TlsUnreadable);
      chmodSync(file, 0o000);
      expect(() => tlsIdentity(file, Date.now())).toThrow(/couldn't be read/);
      chmodSync(file, 0o600);
      expect(readFileSync(file, "utf8")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a new one is never written through a link at its temp path, and an unusable folder throws", () => {
    const dir = mkdtempSync("/tmp/tb-tls-");
    try {
      const file = join(dir, "key", "tls.pem");
      mkdirSync(join(dir, "key"), { mode: 0o700 });
      const outside = join(dir, "outside");
      writeFileSync(outside, "untouched");
      symlinkSync(outside, `${file}.${process.pid}.tmp`);
      tlsIdentity(file, Date.now());
      expect(readFileSync(outside, "utf8")).toBe("untouched");
      expect(readFileSync(file, "utf8")).toContain("BEGIN PRIVATE KEY");
      // A folder that can't be one (a file is in the way): reported, not made somewhere else.
      expect(() => tlsIdentity(join(outside, "key", "tls.pem"), Date.now())).toThrow(TlsUnreadable);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the statement names this machine and exactly this certificate, under its own namespace", async () => {
    const key = testKey();
    const id = makeIdentity(Date.now());
    const st = await statementOf(key, "mac-b", id.der, 1);
    expect(boundKey(st, "mac-b", id.der)).toBe(key.key);
    expect(boundKey(st, "mac-c", id.der)).toBeUndefined();
    expect(boundKey(st, "mac-b", makeIdentity(Date.now()).der)).toBeUndefined();
    // The same words signed as a message between machines don't count: one signature never serves both.
    expect(boundKey({ m: st.m, s: key.signNow(st.m, PEER_NS) }, "mac-b", id.der)).toBeUndefined();
    expect(boundKey({ m: st.m.replace('"at":1', '"at":2'), s: st.s }, "mac-b", id.der)).toBeUndefined();
    expect(boundKey(undefined, "mac-b", id.der)).toBeUndefined();
    expect(TLS_NS).not.toBe(PEER_NS);
  });

  test("a session trusts only the pinned certificate; first contact reads what is presented", async () => {
    const a = makeIdentity(Date.now());
    const b = makeIdentity(Date.now());
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: a.key, cert: a.cert }, fetch: () => new Response("hi") });
    const p = new Pinned();
    try {
      const url = `https://127.0.0.1:${s.port}/`;
      expect(await (await fetch(url, { session: p.session(a.der) })).text()).toBe("hi");
      await expect(fetch(url, { session: p.session(b.der) })).rejects.toThrow();
      await expect(fetch(url)).rejects.toThrow();
      expect(await peek("127.0.0.1", s.port!, AbortSignal.timeout(5_000))).toBe(a.der);
      // The certificate check runs, not only the trust anchor: anchored on a, wanting b, a is refused.
      const anchored = pinnedSession(a.der, b.der);
      try {
        await expect(fetch(url, { session: anchored })).rejects.toThrow("not the certificate pinned at pairing");
      } finally {
        anchored.close();
      }
    } finally {
      p.close();
      void s.stop(true);
    }
  });
});

describe("pairing over the direct path", () => {
  const loopback = (ip: string) => ip === "127.0.0.1";
  async function two() {
    const clock = new FakeClock();
    const a = mac("mac-a", { clock });
    const b = mac("mac-b", { clock });
    const ids = { a: makeIdentity(Date.now()), b: makeIdentity(Date.now()) };
    for (const [m, id] of [[a, ids.a], [b, ids.b]] as const) {
      (m.agent.d as { transport: unknown }).transport = httpTransport(realClock, loopback, loopback);
      await m.agent.start({ loop: false });
      installed(m.agent);
      m.agent.peers.tls = await statementOf(m.agent.d.key, m.agent.model.self.name, id.der, clock.now());
    }
    b.agent.peers.openToPairing(); // Add a Mac open on mac-b
    const sb = serve(b.agent, { port: 0, hostname: "127.0.0.1", allow: loopback, tls: ids.b });
    return { a, b, ids, sb, at: `127.0.0.1:${sb.port}` };
  }

  test("pairs over TLS, each side pinning the other's certificate; plain HTTP isn't answered", async () => {
    const { a, b, ids, sb, at } = await two();
    try {
      const r = await a.agent.pair(at);
      if (!r.ok) throw new Error(r.why);
      expect((await confirm(a, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
      expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
      expect([a.agent.shell.certs?.["mac-b"], b.agent.shell.certs?.["mac-a"]]).toEqual([ids.b.der, ids.a.der]);
      await a.agent.readPeers();
      expect(a.agent.view().peers[0]!.headline?.word).toBe("Ready");
      await expect(fetch(`http://${at}/v1/hello`)).rejects.toThrow();
      // Another certificate at that address now: nothing is sent to it.
      a.agent.shell.certs!["mac-b"] = ids.a.der;
      expect((await a.agent.remote("mac-b", { type: "pause" })).ok).toBe(false);
      expect(b.agent.model.admission.state).not.toBe("paused");
    } finally {
      void sb.stop(true);
    }
  });

  test("a machine relaying the real hello under its own certificate is refused before anything is asked", async () => {
    const { a, b, sb } = await two();
    const other = makeIdentity(Date.now());
    const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: other.key, cert: other.cert }, fetch: () => Response.json(b.agent.hello(true)) });
    try {
      const r = await a.agent.pair(`127.0.0.1:${relay.port}`);
      expect(r).toEqual({ ok: false, why: "mac-b's certificate isn't vouched for by its own key, so it didn't pair: another Mac may be answering at that address. Check the address, then pair again" });
      expect(b.agent.pairing()).toEqual([]);
    } finally {
      void relay.stop(true);
      void sb.stop(true);
    }
  });

  test("an ask over TLS whose sender doesn't vouch for its certificate isn't taken", async () => {
    const { a, b, sb, at } = await two();
    try {
      a.agent.peers.tls = await statementOf(testKey(), "mac-a", makeIdentity(Date.now()).der, 0); // signed by another key
      const r = await a.agent.pair(at);
      expect(r.ok).toBe(false);
      expect(b.agent.pairing()).toEqual([]);
    } finally {
      void sb.stop(true);
    }
  });
});

describe("a machine with a pinned certificate", () => {
  // 127.0.0.1 stands for an address outside the direct path, as 100.64/10 is: the real direct allows says so.
  const direct = directNetwork({ interfaces: () => IFS });
  const loopback = (ip: string) => ip === "127.0.0.1";

  test("is only ever sent HTTPS pinned to it, even where its name now resolves outside the direct path", async () => {
    expect([direct.allows("127.0.0.1"), direct.allows("100.64.1.1")]).toEqual([false, false]);
    let plain = 0;
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (plain++, Response.json({})) });
    const t = httpTransport(realClock, loopback, direct.allows);
    const e = { m: "{}", s: "" };
    try {
      for (const at of [`127.0.0.1:${s.port}`, `localhost:${s.port}`]) {
        await expect(t.post(at, e, 5_000, makeIdentity(Date.now()).der)).rejects.toThrow();
        await expect(t.upload(at, e, import.meta.path, 5_000, makeIdentity(Date.now()).der)).rejects.toThrow();
        await expect(t.download(at, e, "/dev/null", 5_000, makeIdentity(Date.now()).der)).rejects.toThrow();
      }
      expect(plain).toBe(0);
      // Without one, the same address is Tailscale's wire, plain HTTP, as before.
      await t.post(`127.0.0.1:${s.port}`, e, 5_000);
      expect(plain).toBe(1);
    } finally {
      void s.stop(true);
    }
  });
});

// Macs on one LAN (IFS's 192.168.1.0/24), joined in process at their addresses, with the real direct path's address
// checks: no loopback stand-ins. Each presents its certificate on first contact, as peek reads it.
describe("pairing asks on the direct path", () => {
  const direct = directNetwork({ interfaces: () => IFS });
  async function lan(names: Record<string, string>) {
    const clock = new FakeClock();
    const at = new Map<string, Mac>();
    const ids = new Map<Mac, ReturnType<typeof makeIdentity>>();
    const ip = new Map<Mac, string>();
    const reach = (address: string) => {
      const m = at.get(host(address));
      if (!m) throw new Error("connection refused");
      return m;
    };
    const transportOf = (me: Mac): Transport => ({
      post: async (address, e) => structuredClone(await reach(address).agent.receive(structuredClone(e), ip.get(me)!)),
      hello: async (address, _ms, saw) => {
        const m = reach(address);
        saw?.(ids.get(m)!.der, host(address));
        return m.agent.hello(true);
      },
      upload: async () => {
        throw new Error("not here");
      },
      download: async () => {
        throw new Error("not here");
      },
      tls: (a) => direct.allows(a),
    });
    const macs: Record<string, Mac> = {};
    for (const [addr, name] of Object.entries(names)) {
      const m = mac(name, { clock });
      (m.agent.d as { transport: unknown }).transport = transportOf(m);
      await m.agent.start({ loop: false });
      installed(m.agent);
      const id = makeIdentity(Date.now());
      m.agent.peers.tls = await statementOf(m.agent.d.key, name, id.der, clock.now());
      ids.set(m, id);
      ip.set(m, addr);
      at.set(addr, m);
      macs[addr] = m;
    }
    const move = (m: Mac, to: string) => {
      at.delete(ip.get(m)!);
      at.set(to, m);
      ip.set(m, to);
    };
    return { clock, macs, ids, move };
  }

  test("an ask nobody opened Add a Mac for is refused, and none is shown", async () => {
    const { macs } = await lan({ "192.168.1.30": "mac-a", "192.168.1.40": "mac-b" });
    const a = macs["192.168.1.30"]!;
    const b = macs["192.168.1.40"]!;
    expect(a.agent.peers.directInUse()).toBe(false);
    const r = await a.agent.pair("192.168.1.40");
    expect(r).toEqual({ ok: false, why: "mac-b isn't open to pairing: open Add a Mac in Taskbox on mac-b (or run taskbox pair there), then pair again" });
    expect(b.agent.pairing()).toEqual([]);
    // Unopened, hello names no device key: nothing to pair with, and nothing that follows this Mac about.
    const hi = b.agent.hello(true);
    expect([hi.name, hi.tls, hi.version, hi.ops]).toEqual(["mac-b", undefined, undefined, undefined]);
  });

  test("with Add a Mac open there, it pairs, and the prompt shows the asker's address; the window closes in 5 min", async () => {
    const { clock, macs, ids } = await lan({ "192.168.1.30": "mac-a", "192.168.1.40": "mac-b" });
    const a = macs["192.168.1.30"]!;
    const b = macs["192.168.1.40"]!;
    b.agent.peers.openToPairing();
    expect(b.agent.hello(true).tls).toBeDefined();
    const r = await a.agent.pair("192.168.1.40");
    if (!r.ok) throw new Error(r.why);
    expect(b.agent.pairing()[0]).toMatchObject({ peer: "mac-a", asked: true, tailnet: "Asked from 192.168.1.30: check it is the other Mac's address, as Add a Mac shows it there" });
    expect((await confirm(a, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    // Each keeps the address it found the other at, and the other's certificate: the direct path stays in use.
    expect([a.agent.shell.addresses["mac-b"], b.agent.shell.addresses["mac-a"]]).toEqual(["192.168.1.40", "192.168.1.30"]);
    expect([a.agent.shell.certs?.["mac-b"], b.agent.shell.certs?.["mac-a"]]).toEqual([ids.get(b)!.der, ids.get(a)!.der]);
    await clock.advance(PAIR_WINDOW_MS + 1);
    expect([b.agent.peers.openForPairing, b.agent.peers.directInUse()]).toEqual([false, true]);
  });

  test("another Mac asking under the same name first: neither ask is taken, and both are told", async () => {
    const { macs } = await lan({ "192.168.1.30": "mac-a", "192.168.1.66": "mac-a", "192.168.1.40": "mac-b" });
    const real = macs["192.168.1.30"]!;
    const spoof = macs["192.168.1.66"]!;
    const b = macs["192.168.1.40"]!;
    b.agent.peers.openToPairing();
    const first = await spoof.agent.pair("192.168.1.40");
    expect(first.ok).toBe(true);
    expect(b.agent.pairing()[0]).toMatchObject({ peer: "mac-a", tailnet: expect.stringContaining("192.168.1.66") });
    const second = await real.agent.pair("192.168.1.40");
    expect(second).toEqual({ ok: false, why: "another Mac asked to pair as mac-a at the same time, so neither was taken. Pair again, and check the address shown beside the code" });
    expect(b.agent.pairing()).toEqual([]);
    expect(b.logs.some((l) => l.includes("192.168.1.66") && l.includes("192.168.1.30"))).toBe(true);
    // Asked again, the real one goes ahead.
    expect((await real.agent.pair("192.168.1.40")).ok).toBe(true);
    expect(b.agent.pairing()[0]).toMatchObject({ peer: "mac-a", tailnet: expect.stringContaining("192.168.1.30") });
  });

  test("this Mac's own address is never answered: a job or app here can't ask it to pair", () => {
    for (const own of lanOf(IFS).addresses) expect([own, direct.answers!(own)]).toEqual([own, false]);
  });

  test("a few addresses can't hold every pairing slot: the oldest unshown ask gives way", async () => {
    const asker = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`192.168.1.${50 + i}`, `mac-${i}`]));
    const { macs, clock } = await lan({ ...asker, "192.168.1.40": "mac-b", "192.168.1.30": "mac-a" });
    const b = macs["192.168.1.40"]!;
    b.agent.peers.openToPairing();
    // Asks that never reveal: each holds a slot until its code would expire.
    for (const ip of Object.keys(asker)) {
      const m = macs[ip]!;
      (m.agent.d.transport as { post: Transport["post"] }).post = (() => {
        const real = m.agent.d.transport.post;
        let n = 0;
        return async (address, e, ms, cert) => (n++ === 0 ? real(address, e, ms, cert) : { refused: "gone", code: "busy" });
      })();
      await m.agent.pair("192.168.1.40");
      await clock.advance(1_000);
    }
    expect((await macs["192.168.1.30"]!.agent.pair("192.168.1.40")).ok).toBe(true);
    expect(b.agent.pairing().map((p) => p.peer)).toEqual(["mac-a"]);
  });

  test("a Mac paired directly that moves is followed: its signed request from the new address is proved and kept", async () => {
    const { macs, move } = await lan({ "192.168.1.30": "mac-a", "192.168.1.40": "mac-b", "192.168.1.77": "mac-a" });
    const a = macs["192.168.1.30"]!;
    const b = macs["192.168.1.40"]!;
    b.agent.peers.openToPairing();
    const r = await a.agent.pair("192.168.1.40");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "mac-b", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    move(a, "192.168.1.31"); // a new DHCP lease
    expect((await a.agent.peers.send("mac-b", "status", {})).ok).toBe(true);
    for (let i = 0; i < 20 && b.agent.shell.addresses["mac-a"] !== "192.168.1.31"; i++) await Bun.sleep(5);
    expect(b.agent.shell.addresses["mac-a"]).toBe("192.168.1.31");
    expect(b.logs.some((l) => l.includes("192.168.1.31"))).toBe(true);
    // A machine at another address, under its name but with another key, moves nothing.
    expect((await macs["192.168.1.77"]!.agent.peers.send("mac-b", "status", {}, "192.168.1.40")).ok).toBe(false);
    expect(b.agent.shell.addresses["mac-a"]).toBe("192.168.1.31");
    // An address not on the direct path is never taken this way.
    expect(direct.allows("100.64.0.9")).toBe(false);
  });
});

describe("why a direct dial failed", () => {
  test("refused at once on the direct path points at Local Network and the firewall, not a quit Taskbox", () => {
    const refused = Object.assign(new Error("Unable to connect"), { code: "ECONNREFUSED" });
    expect(unreachedWhy("mac-b", refused, true)).toContain("Privacy & Security > Local Network");
    expect(unreachedWhy("mac-b", refused, true)).not.toContain("quit");
    expect(unreachedWhy("mac-b", refused)).toContain("Taskbox was quit there");
    // The transport marks a failure on the direct path, as for a typed name it resolved there.
    expect(unreachedWhy("studio.local", Object.assign(new Error("Unable to connect"), { code: "ECONNREFUSED", direct: true }))).toContain("Local Network");
    expect(unreachedWhy("mac-b", new Error("not the certificate pinned at pairing"), true)).toBe("mac-b answered with another certificate than the one pinned at pairing, so nothing was sent. If mac-b was reinstalled or its TLS key was replaced, unpair it and pair again");
    expect(unreachedWhy("mac-b", Object.assign(new TypeError("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }), true)).toContain("another certificate");
  });
});
