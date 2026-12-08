// This Mac's Tailscale, read through the Tailscale app's own CLI by its fixed path: whether it is up, this
// Mac's tailnet address, and its peers. Reads only; taskbox never changes Tailscale.
import { existsSync } from "node:fs";
import type { Runner } from "./run.ts";

export const TAILSCALE_APP = "/Applications/Tailscale.app";

export interface TailnetDeps {
  run: Runner;
  app?: string;
  exists?: (path: string) => boolean;
}

// A machine on the tailnet, by Tailscale's StableNodeID: its tailnet name (MagicDNS's first label, which
// Tailscale keeps unique), its OS as Tailscale reports it, and when it was last seen.
export interface Peer {
  node: string;
  online: boolean;
  address: string | null;
  name: string;
  os: string;
  lastSeen?: number;
}

export interface TailnetState {
  running: boolean;
  backendState: string;
  peers: Peer[];
  self?: string; // this Mac's own tailnet IPv4 address
  selfNode?: string; // and its StableNodeID
}

export type StatusRead = { ok: true; state: TailnetState } | { ok: false; why: "no-app" | "unreadable" | "timeout" | "not-json"; detail: string };

const cli = (d: TailnetDeps) => `${d.app ?? TAILSCALE_APP}/Contents/MacOS/Tailscale`;

// Text from Tailscale is data: control, format, bidirectional and separator characters out, spaces squeezed, cut short.
const UNSAFE = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029\\uFFF9-\\uFFFB\\uD800-\\uDFFF]+", "gu");
const scrub = (v: unknown, max = 200): string => (typeof v === "string" ? v.replace(UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

// 100.64.0.0/10, written plainly: no leading zeros, each part 0 to 255.
export function isTailscaleAddress(a: unknown): a is string {
  if (typeof a !== "string") return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return false;
  const n = m.slice(1).map(Number);
  if (n.some((x) => x > 255) || m.slice(1).some((x) => x.length > 1 && x.startsWith("0"))) return false;
  return n[0] === 100 && n[1]! >= 64 && n[1]! <= 127;
}

function peerOf(p: Record<string, unknown>): Peer | undefined {
  if (typeof p.ID !== "string" || !/^[A-Za-z0-9]{2,64}$/.test(p.ID)) return undefined;
  const ips = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : [];
  const name = scrub(p.DNSName, 253).split(".")[0] || scrub(p.HostName, 63);
  const seen = typeof p.LastSeen === "string" ? Date.parse(p.LastSeen) : NaN;
  // Go's zero time (year 1) means never.
  const lastSeen = Number.isFinite(seen) && seen > 0 ? seen : undefined;
  return { node: p.ID, online: p.Online === true, address: (ips.find(isTailscaleAddress) as string | undefined) ?? null, name, os: scrub(p.OS, 30), ...(lastSeen ? { lastSeen } : {}) };
}

export async function readTailnet(d: TailnetDeps): Promise<StatusRead> {
  if (!(d.exists ?? existsSync)(cli(d))) return { ok: false, why: "no-app", detail: "" };
  const r = await d.run([cli(d), "status", "--json"], { limitMs: 10_000, maxBytes: 8_000_000 });
  if (r.timedOut) return { ok: false, why: "timeout", detail: "" };
  if (r.code !== 0) return { ok: false, why: "unreadable", detail: scrub(r.stderr, 160) };
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(r.stdout) as Record<string, unknown>;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
  } catch {
    return { ok: false, why: "not-json", detail: "" };
  }
  const backendState = typeof v.BackendState === "string" ? scrub(v.BackendState, 30) : "";
  const peers: Peer[] = [];
  const map = v.Peer && typeof v.Peer === "object" && !Array.isArray(v.Peer) ? Object.values(v.Peer as Record<string, unknown>) : [];
  for (const p of map.slice(0, 10_000)) {
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const peer = peerOf(p as Record<string, unknown>);
    if (peer) peers.push(peer);
  }
  const meRec = v.Self && typeof v.Self === "object" && !Array.isArray(v.Self) ? (v.Self as Record<string, unknown>) : undefined;
  const me = meRec?.TailscaleIPs;
  const self = Array.isArray(me) ? (me.find(isTailscaleAddress) as string | undefined) : undefined;
  const selfNode = typeof meRec?.ID === "string" && /^[A-Za-z0-9]{2,64}$/.test(meRec.ID) ? meRec.ID : undefined;
  return { ok: true, state: { running: backendState === "Running", backendState, peers, ...(self ? { self } : {}), ...(selfNode ? { selfNode } : {}) } };
}
