// This Mac's Tailscale, read through the app's CLI: whether it is up, its own address, and its peers.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realRun, type Runner } from "../src/shell/run.ts";
import { VM_BLOCK } from "../src/shell/network.ts";
import { isTailscaleAddress, readTailnet, tailscaleNetwork } from "../src/shell/tailnet.ts";

const APP = "/Applications/Tailscale.app";
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });

function tailscale(status: unknown): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (argv) => (calls.push(argv), ok(JSON.stringify(status))) };
}
const peer = (x: Record<string, unknown> = {}) => ({ ID: "nAbc123", Online: true, TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"], HostName: "Mac B", DNSName: `mac-b${["", "tail1234", "ts", "net"].join(".")}.`, OS: "macOS", LastSeen: "0001-01-01T00:00:00Z", ...x });

describe("reading Tailscale", () => {
  test("runs the CLI inside the app, and only reads status", async () => {
    const t = tailscale({ BackendState: "Running", Peer: {} });
    await readTailnet({ run: t.run, app: APP, exists: () => true });
    expect(t.calls).toEqual([[`${APP}/Contents/MacOS/Tailscale`, "status", "--json"]]);
  });

  test("this Mac's address and its peers; a peer with an odd ID is dropped, and only Tailscale addresses count", async () => {
    const t = tailscale({ BackendState: "Running", Self: { ID: "nSelf01", TailscaleIPs: ["fd7a::2", "100.64.0.7"] }, Peer: { a: peer(), b: peer({ ID: "bad id!" }), c: peer({ ID: "nOther1", Online: false, TailscaleIPs: ["192.168.1.2", "100.128.0.1"], DNSName: "", HostName: "old\u202ename", OS: "linux", LastSeen: "2026-12-01T10:00:00Z" }) } });
    const r = await readTailnet({ run: t.run, app: APP, exists: () => true });
    expect(r).toEqual({ ok: true, state: { running: true, state: "Running", self: "100.64.0.7", selfId: "nSelf01", machines: [{ id: "nAbc123", online: true, address: "100.101.102.103", name: "mac-b", os: "macOS" }, { id: "nOther1", online: false, address: null, name: "old name", os: "linux", lastSeen: Date.parse("2026-12-01T10:00:00Z") }] } });
  });

  test("no app is absent, not a failure; a failed or odd answer says so", async () => {
    expect(await readTailnet({ run: tailscale({}).run, app: APP, exists: () => false })).toEqual({ ok: false, why: "absent", detail: "" });
    expect(await readTailnet({ run: async () => ({ ...ok(""), code: 1, stderr: "denied\u001b[31m" }), app: APP, exists: () => true })).toEqual({ ok: false, why: "unreadable", detail: "denied [31m" });
    expect(await readTailnet({ run: async () => ({ ...ok(""), code: null, timedOut: true }), app: APP, exists: () => true })).toEqual({ ok: false, why: "timeout", detail: "" });
    expect(await readTailnet({ run: async () => ok("[]"), app: APP, exists: () => true })).toEqual({ ok: false, why: "not-json", detail: "" });
  });

  test("Running with no working network under it (no relay, no coordination server, a captive portal) isn't linked", async () => {
    const read = async (s: unknown) => {
      const r = await readTailnet({ run: tailscale(s).run, app: APP, exists: () => true });
      return r.ok ? r.state : undefined;
    };
    expect(await read({ BackendState: "Running", Self: { Online: true }, Health: [] })).not.toHaveProperty("linked");
    expect(await read({ BackendState: "Running", Self: { Online: true }, Health: ["some update is available"] })).not.toHaveProperty("linked");
    expect(await read({ BackendState: "Running", Self: { Online: false } })).toMatchObject({ running: true, linked: false });
    for (const h of ["not connected to home DERP region 1", "Unable to connect to the Tailscale coordination server to synchronize the state of your tailnet.", "Tailscale cannot connect because the network is down.", "This network requires you to log in using your web browser."])
      expect(await read({ BackendState: "Running", Self: { Online: true }, Health: [h] })).toMatchObject({ running: true, linked: false });
  });

  test("a Tailscale address is 100.64.0.0/10, written plainly", () => {
    expect(isTailscaleAddress("100.64.0.1")).toBe(true);
    expect(isTailscaleAddress("100.127.255.254")).toBe(true);
    for (const a of ["100.63.0.1", "100.128.0.1", "10.0.0.1", "100.64.0.01", "100.64.0.256", "fd7a::1", "the-box", 7]) expect(isTailscaleAddress(a)).toBe(false);
  });

  test("the CLI as a real process, run from inside the app with status --json", async () => {
    const app = mkdtempSync(join(process.env.HOME!, "app-"));
    mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
    const cli = join(app, "Contents", "MacOS", "Tailscale");
    writeFileSync(cli, `#!/bin/sh\n[ "$*" = "status --json" ] || exit 3\necho '{"BackendState":"Running","Peer":{}}'\n`);
    chmodSync(cli, 0o755);
    expect(await readTailnet({ run: realRun, app })).toEqual({ ok: true, state: { running: true, state: "Running", machines: [] } });
  });
});

describe("Tailscale as the network", () => {
  test("encrypts, blocks the tailnet in VMs, and allows only tailnet addresses", () => {
    const n = tailscaleNetwork({ run: tailscale({}).run, now: () => 0, app: APP, exists: () => true });
    expect([n.provider, n.encrypts, n.vmBlock, VM_BLOCK]).toEqual(["tailscale", true, ["100.64.0.0/10"], ["100.64.0.0/10"]]);
    expect([n.allows("100.64.0.2"), n.allows("192.168.1.2"), n.allows("127.0.0.1")]).toEqual([true, false, false]);
  });

  test("no app is absent, not an error: health says so and setup says what to do", async () => {
    const n = tailscaleNetwork({ run: tailscale({}).run, now: () => 0, app: APP, exists: () => false });
    expect(await n.health()).toBe("absent");
    expect(await n.nearby()).toEqual({ ok: false, why: "absent", detail: "" });
    expect(await n.setup()).toMatch(/Tailscale/);
  });

  test("a look: where this Mac listens, each address online or not, each name's one address, and who is at an address", async () => {
    const t = tailscale({ BackendState: "Running", Self: { ID: "nSelf01", TailscaleIPs: ["100.64.0.7"] }, Peer: { a: peer(), b: peer({ ID: "nOff", Online: false, TailscaleIPs: ["100.64.0.9"], DNSName: "old." }) } });
    const n = tailscaleNetwork({ run: t.run, now: () => 0, app: APP, exists: () => true });
    expect(await n.look()).toEqual({ up: true, online: { "100.101.102.103": true, "100.64.0.9": false }, names: { "mac-b": "100.101.102.103", old: "100.64.0.9" } });
    expect([n.listen(), n.reads(), await n.health()]).toEqual([["100.64.0.7"], 1, "up"]);
    expect(await n.whois!("100.101.102.103")).toEqual({ name: "mac-b" });
    expect(await n.whois!("100.64.0.99")).toBeUndefined();
  });
});
