// Two agents over real HTTP on this Mac's loopback: hello, pairing, a signed read and a signed change.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { realClock } from "../src/shell/clock.ts";
import { DOWN_READS, httpTransport, peerListener, serve } from "../src/shell/net.ts";
import { isTailscaleAddress } from "../src/shell/tailnet.ts";
import { confirm, fakeApp, FakeClock, installed, mac, settle, id } from "./shell-kit.ts";


// These Macs share loopback, so they let it in; a real one answers and sends only on the tailnet.
const loopback = (ip: string) => ip === "127.0.0.1";

test("pair, read and pause over HTTP, every body signed", async () => {
  const clock = new FakeClock();
  const a = mac("mac-a", { clock });
  const b = mac("mac-b", { clock });
  for (const m of [a, b]) (m.agent.d as { transport: unknown }).transport = httpTransport(realClock, loopback);
  await a.agent.start({ loop: false });
  await b.agent.start({ loop: false });
  installed(a.agent);
  installed(b.agent);
  const sb = serve(b.agent, { port: 0, hostname: "127.0.0.1", allow: loopback });
  try {
    const at = `127.0.0.1:${sb.port}`;
    expect(await httpTransport(realClock, loopback).hello(at, 5_000)).toMatchObject({ taskbox: 1, name: "mac-b", install: "installed" });
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair(at);
    if (!r.ok) throw new Error(r.why);
    expect((await confirm(a, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    await a.agent.readPeers();
    expect(a.agent.view().peers[0]!.headline?.word).toBe("Ready");
    expect((await a.agent.remote(id("mac-b"), { type: "pause" })).ok).toBe(true);
    expect(b.agent.model.admission.state).toBe("paused");
    await settle();
    // Anything but a signed body is turned away.
    const junk = await fetch(`http://${at}/v1`, { method: "POST", body: "{nope" });
    expect(junk.status).toBe(400);
    const other = await fetch(`http://${at}/admin`);
    expect(other.status).toBe(404);
  } finally {
    void sb.stop(true);
  }
});

test("off the tailnet nothing is answered or sent: a request from outside it is refused, and so is a LAN address", async () => {
  const a = mac("mac-a", { clock: new FakeClock() });
  await a.agent.start({ loop: false });
  const s = serve(a.agent, { port: 0, hostname: "127.0.0.1", allow: isTailscaleAddress });
  try {
    expect((await fetch(`http://127.0.0.1:${s.port}/v1/hello`)).status).toBe(403);
    expect(httpTransport(realClock, isTailscaleAddress).hello(`127.0.0.1:${s.port}`, 5_000)).rejects.toThrow(/taskbox doesn.t talk to/);
  } finally {
    void s.stop(true);
  }
});

test("the listener follows the tailnet address: none while Tailscale is down, then only on that address, and one failed read doesn't close it", async () => {
  const a = mac("mac-a", { clock: new FakeClock() });
  await a.agent.start({ loop: false });
  let at: string | undefined;
  const logs: string[] = [];
  const l = peerListener(a.agent, () => (at ? [at] : []), { port: 0, allow: loopback, log: (x) => void logs.push(x) });
  try {
    l.sync();
    expect(l.port).toBeUndefined();
    expect(logs).toEqual(["not answering other Macs: Tailscale isn't up on this Mac"]);
    at = "127.0.0.1";
    l.sync();
    const port = l.port!;
    expect(((await (await fetch(`http://127.0.0.1:${port}/v1/hello`)).json()) as { name: string }).name).toBe("mac-a");
    l.sync();
    expect(l.port).toBe(port); // the same address: the same listener
    // One read of Tailscale that failed isn't Tailscale down: other Macs' log follows and transfers on this
    // listener go on. Only DOWN_READS in a row without the address stop it, said once in the log.
    at = undefined;
    for (let i = 1; i < DOWN_READS; i++) l.sync();
    expect(l.port).toBe(port);
    expect(((await (await fetch(`http://127.0.0.1:${port}/v1/hello`)).json()) as { name: string }).name).toBe("mac-a");
    at = "127.0.0.1"; // back: the count starts again
    l.sync();
    at = undefined;
    for (let i = 1; i < DOWN_READS; i++) l.sync();
    expect(l.port).toBe(port);
    l.sync();
    expect(l.port).toBeUndefined();
    expect(fetch(`http://127.0.0.1:${port}/v1/hello`)).rejects.toThrow();
    l.sync();
    expect(logs.slice(2)).toEqual([`not answering other Macs: Tailscale wasn't up on this Mac for ${DOWN_READS} checks in a row`]);
  } finally {
    l.stop();
  }
});

test("the CLI over the real local socket: setup, status and a job", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { listen, ask, request } = await import("../src/shell/socket.ts");
  const { localHandler } = await import("../src/shell/service.ts");
  const { fileBinding } = await import("../src/shell/setup.ts");
  const { main } = await import("../src/shell/main.ts");
  const dir = mkdtempSync("/tmp/tbe-");
  try {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    const h = {
      macos: async () => 26,
      account: async () => ({ uid: 501, guid: "11111111-2222-3333-4444-555555555555", name: "builder" }),
      accountGone: async () => false,
      accounts: async () => [{ uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" }],
      openUsers: async () => {},
      checks: async () => ({ failed: [], shown: [] }),
      tailscale: async () => "up" as const,
      tools: async () => ({ state: "done" as const, detail: "" }),
      github: async () => ({ state: "done" as const, detail: "GitHub" }),
    };
    const path = join(dir, "agent.sock");
    const srv = listen(path, process.getuid!(), localHandler(a.agent, h, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0"), () => {});
    // Taskbox.app here answers the setup's ask with the person's yes.
    const app = fakeApp(path, a.person!, "box", () => clock.now());
    const out: string[] = [];
    const io = { call: (r: Record<string, unknown>) => ask(path, r), stream: (r: Record<string, unknown>, f: (v: Record<string, unknown>) => boolean | void) => request(path, r, f), out: (l: string) => void out.push(l), tty: false, prompt: async () => "", sleep: async () => {} };
    expect(await main(["setup", "--offer", "vm", "--yes"], io, () => clock.now())).toBe(0);
    expect(await main(["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "e2e", "--detach", "--", "true"], io, () => clock.now())).toBe(0);
    await settle();
    expect(await main(["status"], io, () => clock.now())).toBe(0);
    expect(out.some((l) => /^box +Running: 1 job$/.test(l))).toBe(true);
    app.stop();
    srv.stop(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.serial("a job's code streams to the box over HTTP, and its log and outputs come back, each checked against what was signed", async () => {
  const { JobExecutor } = await import("./cli-kit.ts");
  const { sha256 } = await import("../src/shell/work/order.ts");
  const clock = new FakeClock();
  const a = mac("mac-a", { clock });
  const b = mac("mac-b", { clock, exec: new JobExecutor() });
  for (const m of [a, b]) (m.agent.d as { transport: unknown }).transport = httpTransport(realClock, loopback);
  for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
  const sb = serve(b.agent, { port: 0, hostname: "127.0.0.1", allow: loopback });
  try {
    const at = `127.0.0.1:${sb.port}`;
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair(at);
    if (!r.ok) throw new Error(r.why);
    (await confirm(a, "mac-b", b.agent.pairing()[0]!.code));
    (await confirm(b, "mac-a", r.code));
    const bytes = Buffer.alloc(5 * 1024 * 1024, 3);
    const inc = a.agent.incoming(id("mac-a"), bytes.length, sha256(bytes));
    if (typeof inc === "string") throw new Error(inc);
    inc.write(bytes);
    expect(inc.finish()).toBeUndefined();
    expect(await a.agent.forward(id("mac-b"), sha256(bytes), bytes.length)).toEqual({ ok: true });
    const placed = await a.agent.remote(id("mac-b"), { type: "submit", item: { id: "j", kind: "linux", shape: "job", memoryGB: 2 } }, undefined, { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["true"], source: { size: bytes.length, sha256: sha256(bytes) }, outputs: ["out"] });
    expect(placed.ok).toBe(true);
    await settle();
    await new Promise((r) => setTimeout(r, 200));
    expect(b.agent.model.items.j!.state).toBe("done");
    expect(await a.agent.remoteLog(id("mac-b"), "j", 0)).toMatchObject({ ok: true, text: "code: sent\nrunning true\n", state: "done", final: true });
    const got = await a.agent.fetchOutputs(id("mac-b"), "j");
    if (!got.ok) throw new Error(got.why);
    expect((await Bun.file(got.file).bytes()).length).toBeGreaterThan(0);
    // A private job's outputs leave the box once the Mac that placed it says they arrived, not as they are sent.
    expect((await a.agent.remote(id("mac-b"), { type: "submit", item: { id: "p", kind: "linux", shape: "job", memoryGB: 2, private: true } }, undefined, { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["true"], outputs: ["out"] })).ok).toBe(true);
    await settle();
    await new Promise((r) => setTimeout(r, 200));
    const kept = join(b.agent.d.paths.items, "p", "outputs.tar");
    expect(existsSync(kept)).toBe(true);
    const mine = await a.agent.fetchOutputs(id("mac-b"), "p");
    if (!mine.ok) throw new Error(mine.why);
    expect(mine.private).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(kept)).toBe(true);
    expect(await a.agent.remoteOp(id("mac-b"), "outputs-got", { id: "p" })).toEqual({ ok: true, body: {} });
    expect(existsSync(kept)).toBe(false);
    // A plain message over its limit is refused before it is read whole.
    const big = await fetch(`http://${at}/v1`, { method: "POST", body: "x".repeat(300 * 1024) });
    expect(big.status).toBe(413);
    const unsigned = await fetch(`http://${at}/v1/upload`, { method: "POST", body: "code" });
    expect(unsigned.status).toBe(400);
  } finally {
    void sb.stop(true);
  }
});
