// macOS's Local Network permission on the direct path (src/shell/lan.ts), with a fake probe and clock: nothing is
// sent and no alert can show. The alert is brought up only by a dial the person started, after the line saying why;
// a first dial refused while they decide waits for their Allow and is tried once more; refused, it says what to do.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ALLOW_POLL_MS, ALLOW_WAIT_MS, blocked, LocalNetwork } from "../src/shell/lan.ts";
import { type Io, main } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import type { NetworkRead } from "../src/shell/network.ts";
import { installed, mac } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

const refused = () => Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" });
const IP = "192.168.1.30";

// A fake macOS: the alert shows at the first probe; the person answers after `after` polls (or never).
function world(o: { answer?: "allow" | "deny"; after?: number; pairedDirect?: boolean } = {}) {
  const w = { probes: 0, slept: 0, alert: false, allowed: false, dials: 0 };
  let polls = 0;
  const lan = new LocalNetwork({
    probe: async (ip) => {
      expect(ip).toBe(IP);
      w.probes++;
      w.alert = true;
      if (o.answer === "allow" && polls >= (o.after ?? 0)) w.allowed = true;
      return w.allowed;
    },
    sleep: async (ms) => void ((w.slept += ms), polls++),
    pairedDirect: () => o.pairedDirect === true,
  });
  // The Mac being added: refused while macOS hasn't allowed this process, then it answers.
  const dial = async () => {
    w.dials++;
    if (!w.allowed) throw refused();
    return { taskbox: 1 };
  };
  return { w, lan, dial };
}

describe("Local Network, on a dial the person started", () => {
  test("first time: the alert is brought up before the dial; refused while they decide, it waits for Allow and dials once more", async () => {
    const x = world({ answer: "allow", after: 3 });
    expect(x.lan.line()).toBe("To reach Macs on this network directly, taskbox needs macOS's Local Network permission: when macOS asks, choose Allow.");
    expect(await x.lan.dial(IP, x.dial)).toEqual({ taskbox: 1 });
    expect([x.w.dials, x.w.slept, x.lan.state, x.lan.line()]).toEqual([2, 3 * ALLOW_POLL_MS, "allowed", undefined]);
    // Allowed: no probe, no wait, ever again.
    const probes = x.w.probes;
    await x.lan.dial(IP, x.dial);
    expect(x.w.probes).toBe(probes);
  });

  test("allowed already (a Mac paired directly, or a dial that went): no probe, so nothing can bring up the alert", async () => {
    const x = world({ pairedDirect: true });
    x.w.allowed = true;
    await x.lan.dial(IP, x.dial);
    expect([x.w.probes, x.w.alert, x.lan.line()]).toEqual([0, false, undefined]);
  });

  test("denied, or no answer within the wait: it says how to turn it on; later dials don't wait again", async () => {
    const x = world({ answer: "deny" });
    const e = await x.lan.dial(IP, x.dial).catch((e) => e);
    expect([e.code, e.message]).toEqual(["LOCAL_NETWORK", "macOS's Local Network permission is off for taskbox, so this Mac can't reach Macs on this network directly: turn it on in System Settings > Privacy & Security > Local Network, then try again. Or set up Tailscale on both Macs."]);
    expect([x.w.slept, x.w.dials, x.lan.state]).toEqual([ALLOW_WAIT_MS, 1, "denied"]);
    expect(x.lan.line()).toBe(e.message);
    const slept = x.w.slept;
    expect((await x.lan.dial(IP, x.dial).catch((e) => e)).code).toBe("LOCAL_NETWORK");
    expect(x.w.slept).toBe(slept);
    // Turned on in System Settings: the next dial goes, and it is allowed.
    x.w.allowed = true;
    await x.lan.dial(IP, x.dial);
    expect(x.lan.state).toBe("allowed");
  });

  test("retried once only: refused again after Allow is the other Mac's refusal, said as it is", async () => {
    const x = world({ answer: "allow" });
    let n = 0;
    const e = await x.lan.dial(IP, async () => {
      n++;
      throw refused();
    }).catch((e) => e);
    expect([n, e.code]).toEqual([2, "ECONNREFUSED"]);
    expect(x.lan.state).toBe("unknown");
  });

  test("a timeout isn't the permission: no wait, the error as it is", async () => {
    const x = world();
    const slow = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    expect(await x.lan.dial(IP, async () => Promise.reject(slow)).catch((e) => e)).toBe(slow);
    expect(x.w.slept).toBe(0);
    expect([blocked(refused()), blocked({ code: "EHOSTUNREACH" }), blocked({ message: "connect EPERM 192.168.1.30:47821" }), blocked(slow), blocked(undefined)]).toEqual([true, true, true, false, false]);
  });

  test("Bonjour's word counts: found is allowed, refused is denied", () => {
    const x = world();
    x.lan.said("denied");
    expect(x.lan.state).toBe("denied");
    x.lan.said("allowed");
    expect(x.lan.line()).toBeUndefined();
  });
});

describe("Add a Mac and taskbox pair, on the direct path", () => {
  const empty: NetworkRead = { ok: true, state: { running: true, state: "direct", machines: [], local: true, self: "192.168.1.20" } };
  async function cli(o: { denied?: boolean } = {}) {
    const a = mac("mac-a");
    await a.agent.start();
    installed(a.agent);
    // The direct path is on: this Mac has its certificate statement.
    a.agent.peers.tls = { v: 1 } as never;
    const calls: string[] = [];
    const LINE = "To reach Macs on this network directly, taskbox needs macOS's Local Network permission: when macOS asks, choose Allow.";
    const h = {
      nearby: async () => (calls.push("nearby"), empty),
      directAddress: () => "192.168.1.20",
      lan: () => LINE,
      discover: () => void calls.push("discover"),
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
    expect(x.calls).toEqual(["nearby", "discover"]);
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
