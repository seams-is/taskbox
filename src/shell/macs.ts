// The Macs on this network, to pick one to pair with: the network's own list (network.ts nearby), macOS machines
// only, never this Mac, each marked paired or not, and asked /v1/hello where it is online. Shown as the network
// shows them: two machines with one name (an old node and a new one) are two rows, never merged.
import { isIP } from "node:net";
import type { NetworkRead } from "./network.ts";
import { BONJOUR_OS } from "./bonjour.ts";
import { say } from "../copy/copy.ts";

export interface MacRow {
  name: string; // its tailnet name
  address: string | null; // its tailnet IPv4 address: what pairing talks to
  online: boolean;
  lastSeen?: number;
  paired: boolean;
  // What its taskbox said to hello: set up, setting up, or not set up yet. Absent: it didn't answer (or wasn't asked).
  taskbox?: "installed" | "setting-up" | "not-set-up";
  why?: string; // why it can't be picked
}

// here: this Mac's address on the direct path, to type on the other Mac (service.ts macs). local: the Macs found
// nearby (Bonjour), not a whole network's. lan: why macOS will ask for Local Network access (lan.ts).
export type MacList = ({ ok: true; macs: MacRow[]; local?: true } | { ok: false; why: string }) & { here?: string; lan?: string };

// What this Mac knows of its paired Macs: their names, and the addresses (or names) they answer at.
export interface Known {
  names: string[];
  addresses: string[];
}

export type Hello = { name?: unknown; install?: unknown } | undefined;

export const EMPTY_HINT = say("app.add.empty");

// "100.64.0.2:47821", a full MagicDNS name, or "mac-b" to what it names on the tailnet: an address or a first label.
const label = (a: string): string => {
  const h = a.trim().toLowerCase().replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([^:]+):\d+$/, "$1").replace(/\.$/, "");
  const ip = isIP(h) !== 0;
  return ip ? h : h.split(".")[0]!;
};

// A typed address ("192.168.1.20", "192.168.1.20:47821"), not a name: tried as it is when no row has it.
export const isAddress = (typed: string): boolean => isIP(label(typed)) !== 0;

const taskboxOf = (h: Hello): MacRow["taskbox"] => (h === undefined ? undefined : h.install === "installed" ? "installed" : h.install === "setting-up" ? "setting-up" : "not-set-up");

// The network's read to rows. Pure: hello answers come in by address.
export function macsOf(t: NetworkRead, known: Known, answers: Record<string, Hello> = {}): MacList {
  if (!t.ok) {
    if (t.why === "absent") return { ok: false, why: say("macs.no-tailscale") };
    return { ok: false, why: t.detail ? say("macs.unread-why", { why: t.detail }) : say("macs.unread") };
  }
  if (!t.state.running) return { ok: false, why: t.state.state ? say("macs.not-connected-why", { state: t.state.state }) : say("macs.not-connected") };
  const addrs = new Set(known.addresses.map(label));
  const names = new Set(known.names.map((n) => n.toLowerCase()));
  const rows: MacRow[] = [];
  for (const p of t.state.machines) {
    if ((p.os !== "macOS" && p.os !== BONJOUR_OS) || !p.name) continue;
    if (p.id === t.state.selfId || (p.address && p.address === t.state.self)) continue;
    const said = p.address ? answers[p.address] : undefined;
    // Found nearby, it answers to the name it advertised, or it isn't listed: a look-alike advert is no row.
    if (t.state.local && typeof said?.name === "string" && said.name.toLowerCase() !== p.name.toLowerCase()) continue;
    const paired = (p.address !== null && addrs.has(p.address)) || addrs.has(p.name.toLowerCase()) || (typeof said?.name === "string" && names.has(said.name.toLowerCase()));
    const taskbox = taskboxOf(said);
    const why = paired ? say("macs.paired") : !p.online ? say("macs.offline") : !p.address ? say("macs.no-ipv4") : undefined;
    rows.push({ name: p.name, address: p.address, online: p.online, ...(p.lastSeen ? { lastSeen: p.lastSeen } : {}), paired, ...(taskbox ? { taskbox } : {}), ...(why ? { why } : {}) });
  }
  // Ones to pick first, then offline ones, then paired; by name, online before offline within a name.
  const rank = (r: MacRow) => (r.paired ? 2 : r.why ? 1 : 0);
  rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || Number(b.online) - Number(a.online));
  return { ok: true, macs: rows, ...(t.state.local ? { local: true as const } : {}) };
}

// A typed name (or tailnet name, or address) to its row: the Mac, why it can't be picked, or nothing by that name.
export function pick(macs: MacRow[], typed: string): { mac: MacRow } | { why: string } | undefined {
  const t = label(typed);
  if (!t) return undefined;
  const hits = macs.filter((m) => m.address === t || m.name.toLowerCase() === t);
  const m = hits.find((x) => !x.why) ?? hits[0];
  if (!m) return undefined;
  return m.why ? { why: say("macs.is", { mac: m.name, why: m.why }) } : { mac: m };
}

// Each Mac's line, for the CLI: "mac-b        online, taskbox set up". One found nearby shows its address too, as
// names on a shared network prove nothing.
export function rowLine(m: MacRow, now: number, width = 14, local = false): string {
  const where = m.online ? say("macs.online") : m.lastSeen ? say("macs.last-seen", { when: since(now, m.lastSeen) }) : say("macs.offline-row");
  const tb = m.taskbox === "installed" ? say("macs.set-up") : m.taskbox === "setting-up" ? say("macs.setting-up") : m.taskbox === "not-set-up" ? say("macs.not-set-up") : m.online && !m.paired ? say("macs.not-answering") : "";
  return `${m.name.padEnd(width)} ${m.paired ? say("macs.paired") : [where, tb, local && m.address ? m.address : ""].filter(Boolean).join(", ")}`;
}

export function since(now: number, t: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 90) return say("time.just-now");
  if (s < 90 * 60) return say("time.min-ago", { n: Math.round(s / 60) });
  if (s < 36 * 3600) return say("time.h-ago", { n: Math.round(s / 3600) });
  return say("time.d-ago", { n: Math.round(s / 86400) });
}

// The one read with side effects: the network's list, then hello to each Mac that could be picked, HELLO_AT_ONCE at
// a time and briefly (the caller keeps each answer a while: service.ts).
export const HELLO_AT_ONCE = 8;
export async function listMacs(read: () => Promise<NetworkRead>, hello: (address: string) => Promise<unknown>, known: Known): Promise<MacList> {
  const t = await read();
  const first = macsOf(t, known);
  if (!first.ok) return first;
  const ask = first.macs.filter((m) => !m.paired && m.online && m.address).map((m) => m.address!);
  const answers: Record<string, Hello> = {};
  for (let i = 0; i < ask.length; i += HELLO_AT_ONCE)
    await Promise.all(
      ask.slice(i, i + HELLO_AT_ONCE).map(async (a) => {
        try {
          const h = (await hello(a)) as Record<string, unknown> | undefined;
          if (h && h.taskbox === 1) answers[a] = { name: h.name, install: h.install };
        } catch {}
      }),
    );
  return macsOf(t, known, answers);
}

// Each address's hello kept for HELLO_KEPT_MS, answer or failure, so Add a Mac's read every 5 s dials each at
// most twice a minute.
export const HELLO_KEPT_MS = 30_000;
export function keptHello(hello: (address: string) => Promise<unknown>, now: () => number): (address: string) => Promise<unknown> {
  const kept = new Map<string, { at: number; got: Promise<unknown> }>();
  return (address) => {
    const t = now();
    for (const [a, k] of kept) if (t - k.at >= HELLO_KEPT_MS) kept.delete(a);
    const k = kept.get(address);
    if (k) return k.got;
    const got = hello(address);
    got.catch(() => {});
    kept.set(address, { at: t, got });
    return got;
  };
}
