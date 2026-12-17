// The Tailscale network provider (network.ts): this Mac's Tailscale, read through the Tailscale app's own CLI by its
// fixed path: whether it is up, this Mac's tailnet address, and its peers. Reads only; taskbox never changes Tailscale.
// Its WireGuard encrypts every hop between Macs.
import { existsSync } from "node:fs";
import type { Runner } from "./run.ts";
import { say } from "../copy/copy.ts";
import type { Health, Look, Machine, Network, NetworkRead, NetworkState, Whois } from "./network.ts";

export const TAILSCALE_APP = "/Applications/Tailscale.app";
// The tailnet's addresses: once tailscaled runs the box routes them, and a VM must reach none (work/tart.ts).
export const TAILNET_RANGE = "100.64.0.0/10";
export const TAILSCALE_VM_BLOCK = [TAILNET_RANGE] as const;

export interface TailnetDeps {
  run: Runner;
  app?: string;
  exists?: (path: string) => boolean;
}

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

// A tailnet machine, by Tailscale's StableNodeID: its tailnet name (MagicDNS's first label, which Tailscale keeps
// unique), its OS as Tailscale reports it, when it was last seen, and the account it is signed in as (its LoginName).
function peerOf(p: Record<string, unknown>, users: Record<string, unknown> = {}): Machine | undefined {
  if (typeof p.ID !== "string" || !/^[A-Za-z0-9]{2,64}$/.test(p.ID)) return undefined;
  const ips = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : [];
  const name = scrub(p.DNSName, 253).split(".")[0] || scrub(p.HostName, 63);
  const seen = typeof p.LastSeen === "string" ? Date.parse(p.LastSeen) : NaN;
  // Go's zero time (year 1) means never.
  const lastSeen = Number.isFinite(seen) && seen > 0 ? seen : undefined;
  const user = users[String(p.UserID)];
  const owner = user && typeof user === "object" ? scrub((user as Record<string, unknown>).LoginName, 100) : "";
  return { id: p.ID, online: p.Online === true, address: (ips.find(isTailscaleAddress) as string | undefined) ?? null, name, os: scrub(p.OS, 30), ...(lastSeen ? { lastSeen } : {}), ...(owner ? { owner } : {}) };
}

// Tailscale's own health warnings that mean it has no working network: no relay, no coordination server, the
// network down, or a network that wants a browser sign-in first.
const CUT_OFF = /DERP|relay server|coordination server|network is down|network down|no network|captive|log in using your web browser/i;

export async function readTailnet(d: TailnetDeps): Promise<NetworkRead> {
  if (!(d.exists ?? existsSync)(cli(d))) return { ok: false, why: "absent", detail: "" };
  const r = await d.run([cli(d), "status", "--json"], { limitMs: 10_000, maxBytes: 8_000_000 });
  if (r.timedOut) return { ok: false, why: "timeout", detail: "" };
  if (r.code !== 0) return { ok: false, why: "unreadable", detail: scrub(r.stderr, 160) };
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(r.stdout) as Record<string, unknown>;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(say("tailnet.not-object"));
  } catch {
    return { ok: false, why: "not-json", detail: "" };
  }
  const backendState = typeof v.BackendState === "string" ? scrub(v.BackendState, 30) : "";
  const peers: Machine[] = [];
  const map = v.Peer && typeof v.Peer === "object" && !Array.isArray(v.Peer) ? Object.values(v.Peer as Record<string, unknown>) : [];
  const users = v.User && typeof v.User === "object" && !Array.isArray(v.User) ? (v.User as Record<string, unknown>) : {};
  for (const p of map.slice(0, 10_000)) {
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const peer = peerOf(p as Record<string, unknown>, users);
    if (peer) peers.push(peer);
  }
  const meRec = v.Self && typeof v.Self === "object" && !Array.isArray(v.Self) ? (v.Self as Record<string, unknown>) : undefined;
  const me = meRec?.TailscaleIPs;
  const self = Array.isArray(me) ? (me.find(isTailscaleAddress) as string | undefined) : undefined;
  const health = Array.isArray(v.Health) ? v.Health.map((h) => scrub(h, 300)) : [];
  const linked = meRec?.Online !== false && !health.some((h) => CUT_OFF.test(h));
  const selfNode = typeof meRec?.ID === "string" && /^[A-Za-z0-9]{2,64}$/.test(meRec.ID) ? meRec.ID : undefined;
  return { ok: true, state: { running: backendState === "Running", ...(linked ? {} : { linked: false as const }), state: backendState, machines: peers, ...(self ? { self } : {}), ...(selfNode ? { selfId: selfNode } : {}) } };
}

// Who Tailscale says is at a tailnet address: its name and owner, or undefined if no machine there.
export function whoisIn(t: NetworkState, address: string): Whois | undefined {
  const p = t.machines.find((x) => x.address === address);
  return p && p.name ? { name: p.name, ...(p.owner ? { owner: p.owner } : {}) } : undefined;
}

// Each tailnet name held by one machine, lower-cased, to its address: where a paired Mac is now.
export function namesIn(t: NetworkState): Record<string, string> {
  const seen = new Map<string, string | null>();
  for (const p of t.machines) if (p.address && p.name) seen.set(p.name.toLowerCase(), seen.has(p.name.toLowerCase()) ? null : p.address);
  return Object.fromEntries([...seen].filter((e): e is [string, string] => e[1] !== null));
}

// Tailscale's status is read this often (one tailscale status --json), not every turn: the turns between keep
// the last read. While a failed read is in doubt (below) it is read every turn instead.
export const TAILSCALE_EVERY_MS = 15_000;
// One read of Tailscale that fails, times out or isn't Running isn't Tailscale down: once it was up, this Mac
// says it's down (the tailscale check, the offline banner) only after this many reads in a row. The reads after
// a failed one come each turn (TURN_MS, 5 s), so this is down after 10 s of failing reads, as when every turn
// read it.
export const TAILSCALE_DOWN_READS = 3;
// doubt: the last read failed but it isn't down yet, so it is read again at the next turn.
export function heldUp(reads = TAILSCALE_DOWN_READS): ((running: boolean) => boolean) & { doubt(): boolean } {
  let down = 0; // reads in a row that found it not up
  let seen = false; // up at some read since this process started
  const up = (running: boolean) => {
    down = running ? 0 : down + 1;
    seen ||= running;
    return running || (seen && down < reads);
  };
  return Object.assign(up, { doubt: () => seen && down > 0 && down < reads });
}

export interface TailscaleDeps extends TailnetDeps {
  now: () => number;
  // Setup's Tailscale step (setup/tailscale.ts): open the app, its checked installer or its App Store page; and,
  // once it is up, drop the installer.
  setup?: { open(): Promise<string>; up(): void };
}

// Tailscale as the network: the only provider today.
export function tailscaleNetwork(d: TailscaleDeps): Network {
  const read = () => readTailnet(d);
  let address: string | undefined;
  const held = heldUp();
  // Each turn's word from Tailscale: read again every TAILSCALE_EVERY_MS, or at once while a failure is in doubt.
  let last: { at: number; t: NetworkRead; up: boolean } | undefined;
  let reads = 0;
  return {
    provider: "tailscale",
    encrypts: true,
    tls: false,
    vmBlock: TAILSCALE_VM_BLOCK,
    allows: isTailscaleAddress,
    // Plain HTTP goes to an address only while Tailscale is up here and lists it (WireGuard carries it); else the
    // default route would.
    carries: (ip) => !!last?.up && last.t.ok && last.t.state.running && last.t.state.machines.some((p) => p.address === ip),
    listen: () => (address ? [address] : []),
    reads: () => reads,
    async look(): Promise<Look> {
      if (!last || d.now() - last.at >= TAILSCALE_EVERY_MS || held.doubt()) {
        const t = await read();
        const running = t.ok && t.state.running;
        address = running ? t.state.self : undefined;
        reads++;
        last = { at: d.now(), t, up: held(running) };
      }
      const { t, up } = last;
      const online: Record<string, boolean> = {};
      if (t.ok) for (const p of t.state.machines) if (p.address) online[p.address] = p.online;
      return { up, ...(t.ok && t.state.running && t.state.linked === false ? { linked: false as const } : {}), online, ...(t.ok ? { names: namesIn(t.state) } : {}) };
    },
    nearby: read,
    // A pairing ask's address, read fresh from Tailscale (asks are few: one per address at a time).
    async whois(ip) {
      const t = await read();
      if (!t.ok) throw new Error(`Tailscale: ${t.why === "absent" ? "no-app" : t.why}${t.detail ? `, ${t.detail}` : ""}`);
      return whoisIn(t.state, ip);
    },
    async health(): Promise<Health> {
      const t = await read();
      const s: Health = t.ok ? (t.state.running ? "up" : "not-up") : t.why === "absent" ? "absent" : "not-up";
      if (s === "up") d.setup?.up();
      return s;
    },
    setup: async () => (d.setup ? d.setup.open() : say("tailscale.install")),
  };
}
