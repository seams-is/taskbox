// The direct network (direct.ts) and its TLS (tls.ts): this machine's addresses, a certificate bound to the device
// key, pinning, pairing over TLS on loopback, and job VMs kept off the listener.
import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { realClock } from "../src/shell/clock.ts";
import { directNetwork, isDirectAddress, lanOf } from "../src/shell/direct.ts";
import { merged } from "../src/shell/host.ts";
import { PEER_NS } from "../src/shell/keys.ts";
import { httpTransport, serve } from "../src/shell/net.ts";
import { networkOf, VM_BLOCK } from "../src/shell/network.ts";
import { tailscaleNetwork, TAILNET_RANGE } from "../src/shell/tailnet.ts";
import { boundKey, makeIdentity, peek, Pinned, statementOf, TLS_NS, tlsIdentity } from "../src/shell/tls.ts";
import { boxAddresses, netArgs } from "../src/shell/work/tart.ts";
import { confirm, FakeClock, installed, mac, testKey } from "./shell-kit.ts";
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

  test("allows a machine's address on any network it can route to, never Tailscale's, loopback, multicast or a VM's", () => {
    const n = directNetwork({ interfaces: () => IFS });
    for (const ip of ["192.168.1.30", "10.1.2.3", "172.16.0.9", "169.254.1.2", "203.0.113.7"]) expect([ip, n.allows(ip)]).toEqual([ip, true]);
    for (const ip of ["100.64.0.2", "100.127.255.1", "127.0.0.1", "0.0.0.0", "224.0.0.251", "255.255.255.255", "192.168.64.5", "192.168.1.020", "fe80::1", "mac-b"]) expect([ip, n.allows(ip)]).toEqual([ip, false]);
    // No two providers take one address: each address has one network, so one wire.
    const ts = tailscaleNetwork({ run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false }), now: () => 0, exists: () => false });
    for (const ip of ["100.64.0.2", "192.168.1.30"]) expect(networkOf([ts, n], ip)?.provider).toBe(ip.startsWith("100.") ? "tailscale" : "direct");
    expect(isDirectAddress("100.63.255.255")).toBe(true);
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

  test("paired over Tailscale with it down: the tailscale check and offline, as before", () => {
    expect(merged(nets, [look(false), look(true)], ["100.64.0.2"])).toMatchObject({ up: false, tailscaleDown: true });
    expect(merged(nets, [look(false), look(true)], ["mac-b"])).toMatchObject({ up: false, tailscaleDown: true }); // a MagicDNS name
  });

  test("paired only directly: Tailscale is never asked for, and no address means not linked", () => {
    expect(merged(nets, [look(false), look(true)], ["192.168.1.30"])).toEqual({ up: true, online: {}, tailscaleDown: false });
    expect(merged(nets, [look(false), look(true, false)], ["192.168.1.30"])).toEqual({ up: true, linked: false, online: {}, tailscaleDown: false });
  });

  test("paired both ways: on the network while either is up, and the check still says Tailscale is down", () => {
    expect(merged(nets, [look(false), look(true)], ["100.64.0.2", "192.168.1.30"])).toMatchObject({ up: true, tailscaleDown: true });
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

  test("kept in a 0600 file and read back the same; a damaged one is made again", () => {
    const dir = mkdtempSync("/tmp/tb-tls-");
    try {
      const file = join(dir, "key", "tls.pem");
      const a = tlsIdentity(file, Date.now());
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(tlsIdentity(file, Date.now())).toEqual(a);
      writeFileSync(file, readFileSync(file, "utf8").replace(/BEGIN CERTIFICATE-----\n.{8}/, "BEGIN CERTIFICATE-----\nAAAAAAAA"));
      const logs: string[] = [];
      const b = tlsIdentity(file, Date.now(), (l) => void logs.push(l));
      expect([b.der !== a.der, logs.length, existsSync(`${file}.${process.pid}.tmp`)]).toEqual([true, 1, false]);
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
    const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: other.key, cert: other.cert }, fetch: () => Response.json(b.agent.hello()) });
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
