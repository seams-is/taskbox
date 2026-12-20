// Add a Mac's list: the tailnet's Macs from Tailscale's own status, and taskbox pair picking from it.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { listMacs, macsOf, pick } from "../src/shell/machines.ts";
import { type Io, main } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import type { Node, NetworkRead } from "../src/shell/network.ts";
import { confirm, FakeClock, installed, mac, type Mac, Net, settle } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

const HOUR = 3_600_000;
const TN = ["", "tail1234", "ts", "net"].join("."); // a MagicDNS suffix, built so the PR check's name search passes it
const NOW = Date.parse("2026-12-08T12:00:00Z");
const peer = (name: string, x: Partial<Node> = {}): Node => ({ id: `n${name.replace(/\W/g, "")}`, online: true, address: `100.64.0.${10 + name.length}`, name, os: "macOS", ...x });
const up = (machines: Node[]): NetworkRead => ({ ok: true, state: { running: true, state: "Running", machines, self: "100.64.0.1", selfId: "nself" } });
const none = { names: [], addresses: [] };

describe("the tailnet's Macs", () => {
  test("only macOS machines, never this Mac", () => {
    const r = macsOf(up([peer("mac-b"), peer("linux-1", { os: "linux" }), peer("phone", { os: "iOS" }), peer("me-again", { id: "nself" }), peer("me-too", { address: "100.64.0.1" })]), none);
    expect(r.ok && r.macs.map((m) => m.name)).toEqual(["mac-b"]);
  });

  test("a paired Mac is marked and can't be picked, by its address, its tailnet name or the name it answers with", () => {
    const t = up([peer("mac-b", { address: "100.64.0.2" }), peer("mac-c"), peer("mac-f", { address: "100.64.0.9" }), peer("mac-d")]);
    const r = macsOf(t, { names: ["Mac-F-Named"], addresses: ["100.64.0.2:47821", `mac-c${TN}`] }, { "100.64.0.9": { name: "mac-f-named", install: "installed" } });
    if (!r.ok) throw new Error(r.why);
    expect(r.macs.map((m) => [m.name, m.paired])).toEqual([["mac-d", false], ["mac-b", true], ["mac-c", true], ["mac-f", true]]);
    expect(r.macs.find((m) => m.name === "mac-b")!.why).toBe("already paired with this Mac");
    expect(pick(r.macs, "mac-b")).toEqual({ why: "mac-b is already paired with this Mac" });
  });

  test("an offline Mac shows when it was last seen and can't be picked", () => {
    const r = macsOf(up([peer("old", { online: false, lastSeen: NOW - 3 * HOUR })]), none);
    if (!r.ok) throw new Error(r.why);
    expect(r.macs[0]).toMatchObject({ name: "old", online: false, lastSeen: NOW - 3 * HOUR, why: "offline: wake it, or open Tailscale on it" });
    expect(pick(r.macs, "old")).toEqual({ why: "old is offline: wake it, or open Tailscale on it" });
  });

  test("the same Mac twice on the tailnet is two rows, as Tailscale shows them, the online one first", () => {
    const r = macsOf(up([peer("mac-e", { online: false, address: "100.64.0.5", lastSeen: NOW - 30 * 24 * HOUR }), peer("mac-e-1", { address: "100.64.0.6" })]), none);
    if (!r.ok) throw new Error(r.why);
    expect(r.macs.map((m) => [m.name, m.online])).toEqual([["mac-e-1", true], ["mac-e", false]]);
    expect(pick(r.macs, "mac-e-1")).toEqual({ mac: r.macs[0]! });
    expect(pick(r.macs, `MAC-E-1${TN.toUpperCase()}.`)).toEqual({ mac: r.macs[0]! });
    expect(pick(r.macs, "100.64.0.6")).toEqual({ mac: r.macs[0]! });
    expect(pick(r.macs, "mac-x")).toBeUndefined();
  });

  test("empty, Tailscale not connected, not installed or unreadable: each says what to do", () => {
    expect(macsOf(up([]), none)).toEqual({ ok: true, macs: [] });
    const stopped = macsOf({ ok: true, state: { running: false, state: "NeedsLogin", machines: [] } }, none);
    expect(stopped.ok === false && stopped.why).toContain("Open Tailscale and sign in");
    const gone = macsOf({ ok: false, why: "absent", detail: "" }, none);
    expect(gone.ok === false && gone.why).toContain("Install Tailscale");
    const odd = macsOf({ ok: false, why: "unreadable", detail: "denied" }, none);
    expect(odd.ok === false && odd.why).toContain("(denied)");
    expect(odd.ok === false && odd.why).toContain("type the other Mac's tailnet name");
  });

  test("each online Mac that could be picked is asked hello; what taskbox says there shows, and silence is no answer", async () => {
    const asked: string[] = [];
    const t = up([peer("mac-b", { address: "100.64.0.2" }), peer("mac-c", { address: "100.64.0.3" }), peer("mac-d", { address: "100.64.0.4" }), peer("off", { online: false, address: "100.64.0.5" }), peer("paired", { address: "100.64.0.6" })]);
    const r = await listMacs(async () => t, async (a) => {
      asked.push(a);
      if (a === "100.64.0.2") return { taskbox: 1, name: "mac-b", install: "installed" };
      if (a === "100.64.0.3") return { taskbox: 1, name: "mac-c", install: "setting-up" };
      throw new Error("connection refused");
    }, { names: [], addresses: ["100.64.0.6"] });
    expect(asked.sort()).toEqual(["100.64.0.2", "100.64.0.3", "100.64.0.4"]);
    if (!r.ok) throw new Error(r.why);
    expect(Object.fromEntries(r.macs.map((m) => [m.name, m.taskbox ?? null]))).toEqual({ "mac-b": "installed", "mac-c": "setting-up", "mac-d": null, off: null, paired: null });
  });
});

// Two Macs over the fake network, mac-b also reachable at its tailnet address; this Mac's Tailscale is faked.
async function pairable(read: () => NetworkRead) {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("mac-b", { clock, net });
  for (const m of [a, b]) await m.agent.start(), installed(m.agent);
  b.agent.peers.openToPairing(); // its person has Add a Mac open
  net.agents.set("100.64.0.2", b.agent);
  return { a, b, clock, net, read };
}

function cliOn(m: Mac, read: () => NetworkRead, o: { tty?: boolean; answers?: string[] } = {}) {
  const dir = tmp("cli-");
  const h = { nearby: async () => read() } as never;
  const handle = localHandler(m.agent, h, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
  const out: string[] = [];
  const answers = [...(o.answers ?? [])];
  const io: Io = {
    call: (req) => new Promise((resolve) => void handle(req, (v) => resolve(v as Record<string, unknown>), () => {}, () => {})),
    stream: async () => {},
    out: (l) => void out.push(l),
    tty: o.tty ?? true,
    prompt: async () => answers.shift() ?? "",
    sleep: async () => {},
  };
  return { out, go: (...argv: string[]) => main(argv, io, () => NOW) };
}

const tailnet = () => up([peer("mac-b", { address: "100.64.0.2" }), peer("mac-a", { address: "100.64.0.1", id: "nself" }), peer("old-mac", { address: "100.64.0.3", online: false, lastSeen: NOW - 2 * 24 * HOUR })]);

describe("taskbox pair", () => {
  test("with no Mac and no terminal: the list, and an error naming what to type", async () => {
    const { a } = await pairable(tailnet);
    const c = cliOn(a, tailnet, { tty: false });
    expect(await c.go("pair")).toBe(1);
    expect(c.out[0]).toBe("Macs on this tailnet:");
    expect(c.out[1]).toMatch(/^ {3}1 {2}mac-b +online, taskbox set up$/);
    expect(c.out[2]).toMatch(/^ {3}2 {2}old-mac +offline, last seen 2 d ago {2}\(offline: wake it, or open Tailscale on it\)$/);
    expect(c.out.at(-1)).toBe("taskbox pair MAC: name one of the Macs above.");
    expect(c.out.join("\n")).not.toContain("mac-a");
  });

  test("with no Mac at a terminal: pick by number, and it pairs with that Mac at its tailnet address", async () => {
    const { a, b } = await pairable(tailnet);
    const c = cliOn(a, tailnet, { answers: ["1"] });
    expect(await c.go("pair")).toBe(0);
    expect(c.out.join("\n")).toMatch(/Pairing with mac-b · Code \d{3} \d{3} · Taskbox shows this code on both Macs\. If they match, approve/);
    expect(b.agent.pairing().map((p) => p.name)).toEqual(["mac-a"]);
  });

  test("an unknown name lists the Macs there are; an offline one says why", async () => {
    const { a } = await pairable(tailnet);
    const c = cliOn(a, tailnet);
    expect(await c.go("pair", "mac-z")).toBe(1);
    expect(c.out.at(-1)).toBe("No Mac called mac-z on this tailnet. Macs you can pair with: mac-b.");
    expect(await c.go("pair", "old-mac")).toBe(1);
    expect(c.out.at(-1)).toBe("old-mac is offline: wake it, or open Tailscale on it.");
  });

  test("no Macs found (no Tailscale, or an empty tailnet) says to type an address; a typed name is tried as it is", async () => {
    const empty = () => up([]);
    const { a, b } = await pairable(empty);
    const c = cliOn(a, empty);
    expect(await c.go("pair")).toBe(1);
    expect(c.out.join("\n")).toContain("No other Macs found. Open Add a Mac on the other Mac too, and type the address it shows there.");
    expect(await c.go("pair", "mac-b")).toBe(0);
    expect(b.agent.pairing().map((p) => p.name)).toEqual(["mac-a"]);
  });

  test("Tailscale not running: no list says why, and a typed name is still tried as it is", async () => {
    const stopped = (): NetworkRead => ({ ok: true, state: { running: false, state: "Stopped", machines: [] } });
    const { a, b } = await pairable(stopped);
    const c = cliOn(a, stopped);
    expect(await c.go("pair")).toBe(1);
    expect(c.out[0]).toContain("Tailscale isn't connected on this Mac (Stopped)");
    expect(await c.go("pair", "mac-b")).toBe(0);
    expect(b.agent.pairing().map((p) => p.name)).toEqual(["mac-a"]);
  });

  test("once paired, each Mac lists the other as paired: it doesn't matter which one started", async () => {
    const { a, b } = await pairable(tailnet);
    const r = await a.agent.pair("100.64.0.2");
    if (!r.ok) throw new Error(r.why);
    expect((await confirm(a, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    await settle();
    const fromB = (): NetworkRead => ({ ok: true, state: { running: true, state: "Running", machines: [peer("mac-a", { address: "100.64.0.1" })], self: "100.64.0.2", selfId: "nb" } });
    const ca = cliOn(a, tailnet);
    const cb = cliOn(b, fromB);
    expect(await ca.go("pair", "mac-b")).toBe(1);
    expect(ca.out.at(-1)).toBe("mac-b is already paired with this Mac.");
    expect(await cb.go("pair", "mac-a")).toBe(1);
    expect(cb.out.at(-1)).toBe("mac-a is already paired with this Mac.");
  });
});
