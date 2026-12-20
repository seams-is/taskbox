// The observed dimension: reach, one Mac's view of a paired Mac, computed from when it last answered. (macOS's
// session isn't one: taskbox runs in its user's session, so while it runs that user is logged in.)
import { compatible, LOST_MS, PROTOCOL, STALE_MS } from "./time.ts";
import type { Cut, Facts, Machine, Model, ReachState } from "./types.ts";

export const REACH_TRANSITIONS = [
  { id: "R1", from: "fresh", to: "stale", trigger: "no answer for 40 s, or this Mac cut off" },
  { id: "R2", from: "stale", to: "fresh", trigger: "answer, or a signed message from it" },
  { id: "R3", from: "stale", to: "offline", trigger: "3 min of this Mac awake and on its network, the network says peer offline or can't say (direct)" },
  { id: "R4", from: "stale", to: "not-answering", trigger: "3 min of this Mac awake and on its network, Tailscale says peer online" },
  { id: "R5", from: "offline", to: "fresh", trigger: "answer" },
  { id: "R6", from: "not-answering", to: "fresh", trigger: "answer" },
  { id: "R7", from: "offline", to: "not-answering", trigger: "Tailscale sees it come online" },
  { id: "R8", from: "not-answering", to: "offline", trigger: "Tailscale sees it go offline" },
  { id: "R9", from: "fresh", to: "version-mismatch", trigger: "answers with an incompatible protocol" },
  { id: "R10", from: "version-mismatch", to: "fresh", trigger: "versions agree after an update" },
  { id: "R11", from: "version-mismatch", to: "stale", trigger: "no answer for 40 s" },
] as const;

// How long this Mac was awake and on the tailnet since t: a paired Mac couldn't answer one that slept (B.woke)
// or was cut off (B.facts).
export const awakeSince = (f: Facts, t: number, now: number) => now - t - [...(f.slept ?? []), ...(f.cutOff ?? [])].reduce((n, s) => n + (s.at > t ? s.ms : 0), 0);

// Whether this Mac is cut off from the tailnet, and why: its Tailscale is down, or Tailscale has no working network
// (Wi-Fi down, a captive portal) and no paired Mac has answered for 40 s. On the direct path it is never signed out,
// only without a network address (not linked: shell host.ts merged). A Mac on a LAN with no internet whose
// paired Macs still answer isn't cut off. Only while it has a paired Mac: alone, there is nobody to reach.
// When a paired Mac was last known to be there: its last answer to a read, or its last signed message to this Mac,
// whichever is later. Before any read, when this Mac began watching it.
export const lastSign = (p: Machine): number => Math.max(p.read?.at ?? p.watchingSince, p.read?.heard ?? 0);

export function cutOff(m: Pick<Model, "facts" | "machines">, now: number): Cut | undefined {
  const paired = Object.values(m.machines).filter((p) => p.state === "ready");
  if (!paired.length) return undefined;
  if (!m.facts.network.selfOnline) return "signed-out";
  if (m.facts.network.linked !== false) return undefined;
  return paired.every((p) => now - lastSign(p) >= STALE_MS) ? "no-network" : undefined;
}

// Reach exists only for a ready machine. While this Mac is itself cut off every peer stays Stale, never Offline: its
// own outage is never blamed on the other Mac. Fresh is judged by the clock, so a read from before a sleep is
// shown greyed with its age; lost by the time this Mac was awake and on the tailnet, so waking or getting back
// never makes a paired Mac look Offline before it had a chance to answer.
export function reach(p: Machine, f: Facts, now: number): ReachState | undefined {
  if (p.state !== "ready") return undefined;
  if (!f.network.selfOnline || f.cut) return "stale";
  const since = lastSign(p);
  if (now - since < STALE_MS && p.read) return compatible(p.read.protocol, PROTOCOL) ? "fresh" : "version-mismatch";
  if (awakeSince(f, since, now) < LOST_MS) return "stale";
  return f.network.peers[p.id] ? "not-answering" : "offline";
}
