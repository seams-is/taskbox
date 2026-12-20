// Machines: the one a command names, by id or name; and the Macs on this network, to pick one to pair with: the
// network's own list (network.ts nearby), macOS machines only, never this Mac, each marked paired or not, and asked
// /v1/hello where it is online. Shown as the network shows them: two machines with one name are two rows, never merged.
import { isIP } from "node:net";
import { type Model } from "../engine/index.ts";
import type { NetworkRead } from "./network.ts";
import { advertBase, BONJOUR_MAX, BONJOUR_OS } from "./bonjour.ts";
import { say } from "../copy/copy.ts";

// The machine typed names: this one or a ready one, by id, or by name when only one has it. A name two machines
// share (a machine whose key changed, say, beside its old row) is said with each one's id to type instead.
export function resolve(m: Pick<Model, "self" | "machines">, typed: string): { id: string; name: string } | { why: string } {
  const hits = named(m.self, Object.values(m.machines).filter((p) => p.state === "ready"), typed);
  if (hits.length === 1) return { id: hits[0]!.id, name: hits[0]!.name };
  return { why: hits.length ? sameName(typed, hits) : say("cli.no-mac", { mac: typed.trim() }) };
}
// Every machine typed matches: this one alone when it is this one; by id, or by name in any case.
export function named<T extends { id: string; name: string }>(self: { id: string; name: string }, ready: T[], typed: string): (T | { id: string; name: string })[] {
  const t = typed.trim();
  if (t === self.id || t.toLowerCase() === self.name.toLowerCase()) return [self];
  return ready.filter((p) => p.id === t || p.name.toLowerCase() === t.toLowerCase());
}
export const sameName = (typed: string, hits: { id: string }[]) => say("machines.same-name", { name: typed.trim(), ids: hits.map((p) => p.id).join(", ") });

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

// The network's read to rows. Pure: hello answers come in by address; none yet (undefined) lists every one, to ask.
export function macsOf(t: NetworkRead, known: Known, answers?: Record<string, Hello>): MacList {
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
    const said = p.address ? answers?.[p.address] : undefined;
    const name = t.state.local ? advertBase(p.name) : p.name;
    const paired = (p.address !== null && addrs.has(p.address)) || addrs.has(name.toLowerCase()) || (typeof said?.name === "string" && names.has(said.name.toLowerCase()));
    // Found nearby, it is listed once its hello answered with the name it advertised: a look-alike advert, or one
    // at an address that stays silent, is no row.
    if (t.state.local && answers && !paired && (typeof said?.name !== "string" || said.name.toLowerCase() !== name.toLowerCase())) continue;
    const taskbox = taskboxOf(said);
    const why = paired ? say("macs.paired") : !p.online ? say("macs.offline") : !p.address ? say("macs.no-ipv4") : undefined;
    rows.push({ name, address: p.address, online: p.online, ...(p.lastSeen ? { lastSeen: p.lastSeen } : {}), paired, ...(taskbox ? { taskbox } : {}), ...(why ? { why } : {}) });
  }
  // Ones to pick first, then offline ones, then paired; by name, online before offline within a name.
  const rank = (r: MacRow) => (r.paired ? 2 : r.why ? 1 : 0);
  rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || Number(b.online) - Number(a.online));
  if (t.state.local) return { ok: true, macs: answers ? rows.slice(0, BONJOUR_MAX) : rows, local: true };
  return { ok: true, macs: rows };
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

// The one read with side effects: the network's list, then hello to each Mac that could be picked, in the
// network's order (the direct path's: newest advert first), HELLO_AT_ONCE at a time, until wait (the caller's cap on
// the whole read): one not answered by then shows as not answering, and its answer, kept by the caller
// (keptHello), shows at the next read.
export const HELLO_AT_ONCE = 8;
export async function listMacs(read: () => Promise<NetworkRead>, hello: (address: string) => Promise<unknown>, known: Known, wait?: Promise<unknown>): Promise<MacList> {
  const t = await read();
  const first = macsOf(t, known);
  if (!first.ok || !t.ok) return first;
  const open = new Set(first.macs.filter((m) => !m.paired && m.online && m.address).map((m) => m.address!));
  const ask = [...new Set(t.state.machines.map((m) => m.address).filter((a): a is string => a !== null && open.has(a)))];
  const answers: Record<string, Hello> = {};
  let late = false;
  const over = wait?.then(() => void (late = true), () => void (late = true));
  const one = async (a: string) => {
    try {
      const h = (await (over ? Promise.race([hello(a), over.then(() => undefined)]) : hello(a))) as Record<string, unknown> | undefined;
      if (h && h.taskbox === 1) answers[a] = { name: h.name, install: h.install };
    } catch {}
  };
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(HELLO_AT_ONCE, ask.length) }, async () => {
      while (!late && next < ask.length) await one(ask[next++]!);
    }),
  );
  return macsOf(t, known, answers);
}

// Each address's hello kept a while, so Add a Mac's read every 5 s dials each seldom: an answer HELLO_KEPT_MS, a
// failure (no answer, or not taskbox's) only HELLO_FAILED_KEPT_MS, so a Mac that opens Add a Mac just after shows
// at the next read.
export const HELLO_KEPT_MS = 30_000;
export const HELLO_FAILED_KEPT_MS = 4_000;
export function keptHello(hello: (address: string) => Promise<unknown>, now: () => number): (address: string) => Promise<unknown> {
  const kept = new Map<string, { until: number; got: Promise<unknown> }>();
  return (address) => {
    const t = now();
    for (const [a, k] of kept) if (t >= k.until) kept.delete(a);
    const k = kept.get(address);
    if (k) return k.got;
    const got = hello(address);
    const entry = { until: t + HELLO_KEPT_MS, got };
    const failed = () => void (entry.until = Math.min(entry.until, now() + HELLO_FAILED_KEPT_MS));
    got.then((h) => ((h as { taskbox?: unknown } | undefined)?.taskbox === 1 ? undefined : failed()), failed);
    kept.set(address, entry);
    return got;
  };
}
