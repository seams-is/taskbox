// Every Tailscale call: the CLI by its fixed path with run.ts's environment, reads only. Tags and StableNodeIDs come from the map Tailscale signs, so a box can't set its own.
// A peer shared in from another tailnet is refused; the controller talks to a box only while its own Tailscale is Running and the box Online.
import { existsSync } from "node:fs";
import { isEd25519, NAME } from "./home.ts";
import type { Runner } from "./run.ts";
import { scrub } from "./scrub.ts";
import { controller } from "../copy/index.ts";

export const TAG = "tag:taskbox";
export const APP = "/Applications/Tailscale.app";
export const CLI = `${APP}/Contents/MacOS/Tailscale`;
const PLUTIL = "/usr/bin/plutil";

// The App Store app lets the user running it read its status. The standalone app lets admin users only.
export type AppKind = "app-store" | "standalone" | "unknown" | "none";
export const APP_NAMES: Record<AppKind, string> = { "app-store": controller.appNameAppStore, standalone: controller.appNameStandalone, unknown: controller.appNameUnknown, none: controller.appNameNone };
const BUNDLES: Record<string, AppKind> = { "io.tailscale.ipn.macos": "app-store", "io.tailscale.ipn.macsys": "standalone" };

export interface TailscaleDeps {
  run: Runner;
  app?: string;
  exists?: (path: string) => boolean;
}

const cli = (d: TailscaleDeps) => (d.app ? `${d.app}/Contents/MacOS/Tailscale` : CLI);

export async function whichApp(d: TailscaleDeps): Promise<AppKind> {
  const app = d.app ?? APP;
  const exists = d.exists ?? existsSync;
  if (!exists(cli(d))) return "none";
  const r = await d.run([PLUTIL, "-extract", "CFBundleIdentifier", "raw", "-o", "-", `${app}/Contents/Info.plist`], { limitMs: 5_000, maxBytes: 4_096 });
  return (r.code === 0 && BUNDLES[r.stdout.trim()]) || "unknown";
}

export interface Peer {
  node: string;
  name: string;
  online: boolean;
  tagged: boolean;
  shared: boolean; // ShareeNode or AltSharerUserID set: shared in from another tailnet
  address: string | null;
  hostKeys: string[];
}

export interface TailnetState {
  running: boolean;
  backendState: string;
  peers: Peer[];
  self?: string; // this Mac's own tailnet IPv4 address
}

export type StatusRead = { ok: true; state: TailnetState } | { ok: false; why: "no-app" | "unreadable" | "timeout" | "not-json"; detail: string };

export function isTailscaleAddress(a: unknown): a is string {
  if (typeof a !== "string") return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return false;
  const n = m.slice(1).map(Number);
  if (n.some((x) => x > 255) || m.slice(1).some((x) => x.length > 1 && x.startsWith("0"))) return false;
  return n[0] === 100 && n[1]! >= 64 && n[1]! <= 127;
}

// The box's name for screens: the first label of its MagicDNS name (Tailscale assigns it), letters, digits and hyphens only.
function nameOf(p: Record<string, unknown>): string {
  const dns = typeof p.DNSName === "string" ? p.DNSName.split(".")[0]! : "";
  const raw = NAME.test(dns) ? dns : scrub(p.HostName, 63).replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+/, "");
  return raw || controller.tailnetUnnamedBox;
}

function ed25519Keys(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const k of v.slice(0, 16)) {
    if (typeof k !== "string") continue;
    const m = /^ssh-ed25519 ([A-Za-z0-9+/=]+)(?: .*)?$/.exec(k.trim());
    if (m && isEd25519(m[1]!)) out.push(m[1]!);
  }
  return out;
}

function peerOf(p: Record<string, unknown>): Peer | undefined {
  if (typeof p.ID !== "string" || !/^[A-Za-z0-9]{2,64}$/.test(p.ID)) return undefined;
  const tags = Array.isArray(p.Tags) ? p.Tags : [];
  const ips = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : [];
  const sharer = p.AltSharerUserID;
  return {
    node: p.ID,
    name: nameOf(p),
    online: p.Online === true,
    tagged: tags.includes(TAG),
    shared: p.ShareeNode === true || (sharer !== undefined && sharer !== null && sharer !== 0 && sharer !== ""),
    address: (ips.find(isTailscaleAddress) as string | undefined) ?? null,
    hostKeys: ed25519Keys(p.sshHostKeys ?? p.SSH_HostKeys),
  };
}

export async function readTailnet(d: TailscaleDeps): Promise<StatusRead> {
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
  const me = v.Self && typeof v.Self === "object" && !Array.isArray(v.Self) ? (v.Self as Record<string, unknown>).TailscaleIPs : undefined;
  const self = Array.isArray(me) ? (me.find(isTailscaleAddress) as string | undefined) : undefined;
  return { ok: true, state: { running: backendState === "Running", backendState, peers, ...(self ? { self } : {}) } };
}

// This Mac's own name in the tailnet, as Tailscale names it; then its ComputerName. Never the DNS host name.
export async function selfName(d: TailscaleDeps): Promise<string | undefined> {
  if ((d.exists ?? existsSync)(cli(d))) {
    const r = await d.run([cli(d), "status", "--json"], { limitMs: 5_000, maxBytes: 8_000_000 }).catch(() => undefined);
    try {
      const self = r && r.code === 0 ? (JSON.parse(r.stdout) as { Self?: unknown }).Self : undefined;
      if (self && typeof self === "object" && !Array.isArray(self)) {
        const name = nameOf(self as Record<string, unknown>);
        if (name !== controller.tailnetUnnamedBox) return name.toLowerCase();
      }
    } catch {}
  }
  const c = await d.run(["/usr/sbin/scutil", "--get", "ComputerName"], { limitMs: 5_000, maxBytes: 4_000 }).catch(() => undefined);
  const name = c && c.code === 0 ? scrub(c.stdout.trim(), 63) : "";
  return name || undefined;
}

export const boxes = (s: TailnetState): Peer[] => s.peers.filter((p) => p.tagged && !p.shared);

export function tailnetProblem(r: Extract<StatusRead, { ok: false }>, app: AppKind): string {
  if (r.why === "no-app") return controller.tailscaleNotInstalled;
  if (r.why === "timeout") return controller.tailscaleTimeout;
  if (r.why === "not-json") return controller.tailscaleNotJson;
  if (app === "standalone") return controller.tailscaleStandaloneAdminOnly;
  return controller.tailscaleUnreadable;
}
