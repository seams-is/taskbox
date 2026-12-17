// macOS's Local Network permission on the direct path (src/shell/lan.ts), with a fake probe, resolver and clock:
// nothing is sent and no alert can show. The alert is brought up only by a dial the person started, after the line
// saying why; a first dial refused while they decide waits for their Allow and is tried once more. Nothing is taken
// as denied: a refusal once the permission is on is the other Mac's, and no Allow in time is said as likely.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ALLOW_POLL_MS, ALLOW_WAIT_MS, blocked, LocalNetwork, MDNS_GROUP } from "../src/shell/lan.ts";
import { type Io, main } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import type { NetworkRead } from "../src/shell/network.ts";
import { installed, mac } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

const refused = () => Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" });
const IP = "192.168.1.30";
const direct = (ip: string) => ip.startsWith("192.168.") || ip === MDNS_GROUP;

// A fake macOS: the alert shows at the first probe; the person answers after `after` polls (or never). The other
// Mac answers once this process may reach it, unless it is closed (Add a Mac not open there).
function world(o: { answer?: "allow"; after?: number; closed?: boolean; names?: Record<string, string>; probeMs?: number } = {}) {
  const w = { probes: [] as string[], slept: 0, alert: false, allowed: false, dials: 0, t: 0 };
  let polls = 0;
  const lan = new LocalNetwork({
    probe: async (ip) => {
      w.probes.push(ip);
      w.alert = true;
      w.t += o.probeMs ?? 0;
      if (o.answer === "allow" && polls >= (o.after ?? 0)) w.allowed = true;
      return w.allowed;
    },
    sleep: async (ms) => void ((w.slept += ms), (w.t += ms), polls++),
    now: () => w.t,
    resolve: async (name) => o.names?.[name],
    direct,
  });
  const dial = async () => {
    w.dials++;
    if (!w.allowed || o.closed) throw refused();
    return { taskbox: 1 };
  };
  return { w, lan, dial };
}

describe("Local Network, on a dial the person started", () => {
  test("first time: the alert is brought up before the dial; refused while they decide, it waits for Allow and dials once more", async () => {
    const x = world({ answer: "allow", after: 3 });
    expect(x.lan.line()).toBe("To reach Macs on this network directly, taskbox needs macOS's Local Network permission: when macOS asks, choose Allow.");
    expect(await x.lan.dialTo(IP, x.dial)).toEqual({ taskbox: 1 });
    expect([x.w.probes[0], x.w.dials, x.w.slept, x.lan.state, x.lan.line()]).toEqual([IP, 2, 3 * ALLOW_POLL_MS, "allowed", undefined]);
    // Allowed: no probe, no wait, ever again.
    const probes = x.w.probes.length;
    await x.lan.dialTo(`${IP}:47821`, x.dial);
    expect(x.w.probes.length).toBe(probes);
  });

  test("the permission on and the other Mac refusing: says to open Add a Mac there, never that Local Network is off", async () => {
    const x = world({ answer: "allow", closed: true });
    const e = (await x.lan.dialTo(IP, x.dial).catch((e) => e)) as Error & { code: string };
    expect([e.code, e.message]).toEqual(["LOCAL_NETWORK", "192.168.1.30 refused the connection: open Add a Mac on that Mac too (it takes a pairing only while Add a Mac is open there), then try again."]);
    expect([x.w.dials, x.w.slept, x.lan.state]).toEqual([2, ALLOW_POLL_MS, "unknown"]);
  });

  test("no Allow within the wait: says what is likely, and stays unknown, so the next dial asks and waits again", async () => {
    const x = world();
    const e = (await x.lan.dialTo(IP, x.dial).catch((e) => e)) as Error & { code: string };
    expect(e.code).toBe("LOCAL_NETWORK");
    expect(e.message).toBe("192.168.1.30 can't be reached yet, and macOS may not have let taskbox use the local network: if macOS asked, choose Allow; if you chose Don't Allow, turn taskbox on in System Settings > Privacy & Security > Local Network. Then try again.");
    expect([x.w.slept, x.lan.state]).toEqual([ALLOW_WAIT_MS, "unknown"]);
    expect(x.lan.line()).toContain("choose Allow");
    // Allowed later in System Settings: the next dial goes.
    x.w.allowed = true;
    await x.lan.dialTo(IP, x.dial);
    expect(x.lan.state).toBe("allowed");
  });

  test("the wait counts real time: a slow probe doesn't stretch it past ALLOW_WAIT_MS", async () => {
    const x = world({ probeMs: 2_000 });
    await x.lan.dialTo(IP, x.dial).catch(() => {});
    expect(x.w.t).toBeLessThanOrEqual(ALLOW_WAIT_MS + 3_000);
  });

  test("a typed name goes the same way: by the address it resolves to, or a .local that doesn't resolve by mDNS's group", async () => {
    const x = world({ answer: "allow", names: { "studio.local": IP } });
    await x.lan.dialTo("studio.local", x.dial);
    expect(x.w.probes[0]).toBe(IP);
    const y = world({ answer: "allow", after: 1 });
    let n = 0;
    await y.lan.dialTo("studio.local", async () => {
      if (n++ === 0) throw Object.assign(new Error("getaddrinfo ENOTFOUND studio.local"), { code: "ENOTFOUND" });
      return { taskbox: 1 };
    });
    expect([y.w.probes[0], n, y.lan.state]).toEqual([MDNS_GROUP, 2, "allowed"]);
    // A tailnet name or address, or a name that resolves off the direct path, is dialled as it is: no probe.
    const z = world({ names: { "mac-b": "100.64.0.2" } });
    z.w.allowed = true;
    await z.lan.dialTo("mac-b", z.dial);
    await z.lan.dialTo("100.64.0.2", z.dial);
    await z.lan.dialTo("nowhere", z.dial);
    expect(z.w.probes).toEqual([]);
  });

  test("a .local name that never resolves, a typo or a Mac asleep, is said as that, never as a refusal", async () => {
    const enotfound = () => Object.assign(new Error("getaddrinfo ENOTFOUND studoi.local"), { code: "ENOTFOUND" });
    const x = world({ answer: "allow", after: 1 });
    const e = (await x.lan.dialTo("studoi.local", async () => Promise.reject(enotfound())).catch((e) => e)) as Error & { code: string };
    const said = "Nothing on this network answers to studoi.local: check the name, and that the Mac is awake and on this network. Or type the address Add a Mac shows on it.";
    expect([e.code, e.message]).toEqual(["LOCAL_NETWORK", said]);
    // Allowed already: the same words, at once.
    const again = (await x.lan.dialTo("studoi.local", async () => Promise.reject(enotfound())).catch((e) => e)) as Error;
    expect(again.message).toBe(said);
    // It resolved but nothing answered in time: the dial's own words, not a refusal.
    const y = world({ answer: "allow", after: 1 });
    let n = 0;
    const slow = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    const got = await y.lan.dialTo("studio.local", async () => Promise.reject(n++ === 0 ? enotfound() : slow)).catch((e) => e);
    expect(got).toBe(slow);
  });

  test("the wait for Allow stops when the request is closed", async () => {
    const x = world();
    let polls = 0;
    const e = (await x.lan.dialTo(IP, x.dial, () => ++polls > 2).catch((e) => e)) as Error & { code: string };
    expect([e.code, e.message, x.w.slept]).toEqual(["LOCAL_NETWORK", "Stopped waiting to reach 192.168.1.30: the request was closed. Try again from Add a Mac or taskbox pair.", 3 * ALLOW_POLL_MS]);
  });

  test("retried once only; a timeout isn't the permission", async () => {
    const x = world();
    const slow = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    expect(await x.lan.dialTo(IP, async () => Promise.reject(slow)).catch((e) => e)).toBe(slow);
    expect(x.w.slept).toBe(0);
    expect([blocked(refused()), blocked({ code: "EHOSTUNREACH" }), blocked({ message: "connect EPERM 192.168.1.30:47821" }), blocked(slow), blocked(undefined)]).toEqual([true, true, true, false, false]);
  });
});

describe("Add a Mac and taskbox pair, on the direct path", () => {
  const empty: NetworkRead = { ok: true, state: { running: true, state: "direct", machines: [], local: true, self: "192.168.1.20" } };
  async function cli(o: { denied?: boolean; read?: NetworkRead } = {}) {
    const a = mac("mac-a");
    await a.agent.start();
    installed(a.agent);
    // The direct path is on: this Mac has its certificate statement.
    a.agent.peers.tls = { v: 1 } as never;
    const calls: string[] = [];
    const LINE = "To reach Macs on this network directly, taskbox needs macOS's Local Network permission: when macOS asks, choose Allow.";
    const h = {
      nearby: async (n: { withoutTailscale?: boolean }) => (calls.push(`nearby${n?.withoutTailscale ? " without" : ""}`), o.read ?? empty),
      directAddress: () => "192.168.1.20",
      lan: () => LINE,
      discover: (o: string) => void calls.push(`discover ${o}`),
      undiscover: (o: string) => void calls.push(`undiscover ${o}`),
      dialDirect: async <T>(address: string, go: () => Promise<T>) => {
        calls.push(`dial ${address}`);
        if (o.denied) throw Object.assign(new Error("Local Network is off: turn it on."), { code: "LOCAL_NETWORK" });
        return go();
      },
    } as never;
    const dir = tmp("lan-");
    const handle = localHandler(a.agent, h, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
    const out: string[] = [];
    const call = (req: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve) => void handle(req, (v) => resolve(v as Record<string, unknown>), () => {}, () => {}));
    let sleeps = 0;
    const io: Io = { call, stream: async () => {}, out: (l) => void out.push(l), tty: false, prompt: async () => "", sleep: async () => void (++sleeps > 3 && (() => { throw new Error("stop"); })()) };
    return { a, call, calls, out, LINE, go: (...argv: string[]) => main(argv, io, () => a.agent.now) };
  }

  test("macs carries the line, and Bonjour starts only after that reply", async () => {
    const x = await cli();
    const r = await x.call({ op: "macs" });
    expect([r.ok, r.local, r.lan, r.here]).toEqual([true, true, x.LINE, "192.168.1.20"]);
    expect(x.calls).toEqual(["nearby", "discover "]);
    await x.call({ op: "macs", opener: "app" });
    expect(x.calls.at(-1)).toBe("discover app");
  });

  test("Tailscale's read shown (installed, signed out): no Bonjour; Without Tailscale chosen is passed to the read", async () => {
    const x = await cli({ read: { ok: false, why: "unreadable", detail: "logged out" } });
    const r = await x.call({ op: "macs" });
    expect(r.ok).toBe(false);
    expect(x.calls).toEqual(["nearby"]);
    x.a.agent.model.install.setup.tailscale = { state: "skipped" };
    await x.call({ op: "macs" });
    expect(x.calls.at(-1)).toBe("nearby without");
  });

  test("Add a Mac closed stops Bonjour at once; taskbox pair says so when it ends", async () => {
    const x = await cli();
    expect((await x.call({ op: "macs-closed", opener: "app" })).ok).toBe(true);
    expect(x.calls).toEqual(["undiscover app"]);
    await x.go("pair");
    expect(x.calls.filter((c) => c.startsWith("discover")).at(-1)).toBe(`discover cli-${process.pid}`);
    expect(x.calls.at(-1)).toBe(`undiscover cli-${process.pid}`);
  });

  test("hello on the direct path goes through the permission; refused, it says what to do, with its code", async () => {
    const x = await cli({ denied: true });
    const r = await x.call({ op: "hello", address: "192.168.1.30" });
    expect(r).toMatchObject({ ok: false, why: "Local Network is off: turn it on.", code: "local-network" });
    expect(x.calls).toEqual(["dial 192.168.1.30"]);
  });

  test("taskbox pair ADDRESS shows the line once before dialling, and what to do when it's refused", async () => {
    const x = await cli({ denied: true });
    await x.go("pair", "192.168.1.30").catch(() => {});
    expect(x.out.filter((l) => l.includes("needs macOS's Local Network permission")).length).toBe(1);
    expect(x.out.join("\n")).toContain("Local Network is off: turn it on.");
    // Before any dial.
    expect(x.out.findIndex((l) => l.includes("needs macOS's"))).toBe(0);
  });

  test("taskbox pair with nobody found yet reads again once, as Bonjour starts, and shows the line with the list", async () => {
    const x = await cli();
    expect(await x.go("pair")).toBe(1);
    expect(x.calls.filter((c) => c === "nearby").length).toBe(2);
    expect(x.out.some((l) => l.includes("needs macOS's Local Network permission"))).toBe(true);
  });
});
