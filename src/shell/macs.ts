// The Macs on this tailnet, to pick one to pair with: Tailscale's own list (tailnet.ts), macOS machines only,
// never this Mac, each marked paired or not, and asked /v1/hello where it is online. Shown as Tailscale shows
// them: two machines with one name (an old node and a new one) are two rows, never merged.
import { isTailscaleAddress, type StatusRead } from "./tailnet.ts";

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

export type MacList = { ok: true; macs: MacRow[] } | { ok: false; why: string };

// What this Mac knows of its paired Macs: their names, and the addresses (or names) they answer at.
export interface Known {
  names: string[];
  addresses: string[];
}

export type Hello = { name?: unknown; install?: unknown } | undefined;

export const EMPTY_HINT = "No other Macs on this tailnet yet. On the other Mac: install Tailscale and sign in to the same tailnet as this Mac, then install taskbox and open it.";

// "100.64.0.2:47821", "mac-b.tail1234.ts.net." or "mac-b" to what it names on the tailnet: an address or a first label.
const label = (a: string): string => {
  const h = a.trim().toLowerCase().replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([^:]+):\d+$/, "$1").replace(/\.$/, "");
  const ip: boolean = isTailscaleAddress(h);
  return ip ? h : h.split(".")[0]!;
};

const taskboxOf = (h: Hello): MacRow["taskbox"] => (h === undefined ? undefined : h.install === "installed" ? "installed" : h.install === "setting-up" ? "setting-up" : "not-set-up");

// Tailscale's read to rows. Pure: hello answers come in by address.
export function macsOf(t: StatusRead, known: Known, answers: Record<string, Hello> = {}): MacList {
  if (!t.ok) {
    if (t.why === "no-app") return { ok: false, why: "Tailscale isn't installed on this Mac, so taskbox can't list the tailnet's Macs. Install Tailscale and sign in, or type the other Mac's tailnet name." };
    return { ok: false, why: `taskbox couldn't read Tailscale's list of Macs${t.detail ? ` (${t.detail})` : ""}. Open Tailscale and check it's signed in, or type the other Mac's tailnet name.` };
  }
  if (!t.state.running) return { ok: false, why: `Tailscale isn't connected on this Mac${t.state.backendState ? ` (${t.state.backendState})` : ""}. Open Tailscale and sign in, then the tailnet's Macs show here.` };
  const addrs = new Set(known.addresses.map(label));
  const names = new Set(known.names.map((n) => n.toLowerCase()));
  const rows: MacRow[] = [];
  for (const p of t.state.peers) {
    if (p.os !== "macOS" || !p.name) continue;
    if (p.node === t.state.selfNode || (p.address && p.address === t.state.self)) continue;
    const said = p.address ? answers[p.address] : undefined;
    const paired = (p.address !== null && addrs.has(p.address)) || addrs.has(p.name.toLowerCase()) || (typeof said?.name === "string" && names.has(said.name.toLowerCase()));
    const taskbox = taskboxOf(said);
    const why = paired ? "already paired with this Mac" : !p.online ? "offline: wake it, or open Tailscale on it" : !p.address ? "Tailscale gives it no IPv4 address" : undefined;
    rows.push({ name: p.name, address: p.address, online: p.online, ...(p.lastSeen ? { lastSeen: p.lastSeen } : {}), paired, ...(taskbox ? { taskbox } : {}), ...(why ? { why } : {}) });
  }
  // Ones to pick first, then offline ones, then paired; by name, online before offline within a name.
  const rank = (r: MacRow) => (r.paired ? 2 : r.why ? 1 : 0);
  rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || Number(b.online) - Number(a.online));
  return { ok: true, macs: rows };
}

// A typed name (or tailnet name, or address) to its row: the Mac, why it can't be picked, or nothing by that name.
export function pick(macs: MacRow[], typed: string): { mac: MacRow } | { why: string } | undefined {
  const t = label(typed);
  if (!t) return undefined;
  const hits = macs.filter((m) => m.address === t || m.name.toLowerCase() === t);
  const m = hits.find((x) => !x.why) ?? hits[0];
  if (!m) return undefined;
  return m.why ? { why: `${m.name} is ${m.why}` } : { mac: m };
}

// Each Mac's line, for the CLI: "mac-b        online, taskbox set up".
export function rowLine(m: MacRow, now: number, width = 14): string {
  const where = m.online ? "online" : `offline${m.lastSeen ? `, last seen ${since(now, m.lastSeen)}` : ""}`;
  const tb = m.taskbox === "installed" ? "taskbox set up" : m.taskbox === "setting-up" ? "taskbox setting up" : m.taskbox === "not-set-up" ? "taskbox not set up yet" : m.online && !m.paired ? "taskbox not answering" : "";
  return `${m.name.padEnd(width)} ${m.paired ? "paired" : [where, tb].filter(Boolean).join(", ")}`;
}

export function since(now: number, t: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 90) return "just now";
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// The one read with side effects: Tailscale's list, then hello to each Mac that could be picked, at once and briefly.
export async function listMacs(read: () => Promise<StatusRead>, hello: (address: string) => Promise<unknown>, known: Known): Promise<MacList> {
  const t = await read();
  const first = macsOf(t, known);
  if (!first.ok) return first;
  const ask = first.macs.filter((m) => !m.paired && m.online && m.address).map((m) => m.address!);
  const answers: Record<string, Hello> = {};
  await Promise.all(
    ask.map(async (a) => {
      try {
        const h = (await hello(a)) as Record<string, unknown> | undefined;
        if (h && h.taskbox === 1) answers[a] = { name: h.name, install: h.install };
      } catch {}
    }),
  );
  return macsOf(t, known, answers);
}
