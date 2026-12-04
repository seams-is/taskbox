// Two agents over real HTTP on this Mac's loopback: hello, pairing, a signed read and a signed change.
import { expect, test } from "bun:test";
import { realClock } from "../src/clock.ts";
import { httpTransport, serve } from "../src/shell/net.ts";
import { FakeClock, installed, mac, settle } from "./shell-kit.ts";


test("pair, read and pause over HTTP, every body signed", async () => {
  const clock = new FakeClock();
  const a = mac("mac-a", { clock });
  const b = mac("mac-b", { clock });
  for (const m of [a, b]) (m.agent.d as { transport: unknown }).transport = httpTransport(realClock);
  await a.agent.start({ loop: false });
  await b.agent.start({ loop: false });
  installed(a.agent);
  installed(b.agent);
  const sb = serve(b.agent, { port: 0, hostname: "127.0.0.1" });
  try {
    const at = `127.0.0.1:${sb.port}`;
    expect(await httpTransport(realClock).hello(at, 5_000)).toMatchObject({ taskbox: 1, name: "mac-b", install: "installed" });
    const r = await a.agent.pair(at);
    if (!r.ok) throw new Error(r.why);
    expect(a.agent.confirm("mac-b", b.agent.pairing()[0]!.code, true).ok).toBe(true);
    expect(b.agent.confirm("mac-a", r.code, true).ok).toBe(true);
    await a.agent.readPeers();
    expect(a.agent.view().peers[0]!.headline?.word).toBe("Ready");
    expect((await a.agent.remote("mac-b", { type: "pause" }, true)).ok).toBe(true);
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

test("the CLI over the real local socket: setup, status and a job", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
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
      checks: async () => ({ failed: [], shown: [] }),
      tailscale: async () => "no-app" as const,
      tools: async () => ({ state: "done" as const, detail: "" }),
    };
    const path = join(dir, "agent.sock");
    const srv = listen(path, process.getuid!(), localHandler(a.agent, h, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0"), () => {});
    const out: string[] = [];
    const io = { call: (r: Record<string, unknown>) => ask(path, r), stream: (r: Record<string, unknown>, f: (v: Record<string, unknown>) => boolean | void) => request(path, r, f), out: (l: string) => void out.push(l), tty: false, prompt: async () => "", agent: async () => ({ ok: true }), sleep: async () => {} };
    expect(await main(["setup", "--offer", "vm", "--yes"], io, () => clock.now())).toBe(0);
    expect(await main(["run", "--kind", "linux", "--memory", "2", "--id", "e2e", "--", "true"], io, () => clock.now())).toBe(0);
    await settle();
    expect(await main(["status"], io, () => clock.now())).toBe(0);
    expect(out.some((l) => /^box +Running: 1 job$/.test(l))).toBe(true);
    srv.stop(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
