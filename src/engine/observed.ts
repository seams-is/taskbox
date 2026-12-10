// The observed dimension: reach, one Mac's view of a paired Mac, computed from when it last answered. (macOS's
// session isn't one: taskbox runs in its user's session, so while it runs that user is logged in.)
import { compatible, LOST_MS, PROTOCOL, STALE_MS } from "./time.ts";
import type { Facts, Peer, ReachState } from "./types.ts";

export const REACH_TRANSITIONS = [
  { id: "R1", from: "fresh", to: "stale", trigger: "no answer for 40 s" },
  { id: "R2", from: "stale", to: "fresh", trigger: "answer" },
  { id: "R3", from: "stale", to: "offline", trigger: "3 min of this Mac awake, Tailscale says peer offline" },
  { id: "R4", from: "stale", to: "not-answering", trigger: "3 min of this Mac awake, Tailscale says peer online" },
  { id: "R5", from: "offline", to: "fresh", trigger: "answer" },
  { id: "R6", from: "not-answering", to: "fresh", trigger: "answer" },
  { id: "R7", from: "offline", to: "not-answering", trigger: "Tailscale sees it come online" },
  { id: "R8", from: "not-answering", to: "offline", trigger: "Tailscale sees it go offline" },
  { id: "R9", from: "fresh", to: "version-mismatch", trigger: "answers with an incompatible protocol" },
  { id: "R10", from: "version-mismatch", to: "fresh", trigger: "versions agree after an update" },
  { id: "R11", from: "version-mismatch", to: "stale", trigger: "no answer for 40 s" },
] as const;

// How long this Mac was awake since t: a paired Mac couldn't answer one that slept (B.woke).
export const awakeSince = (f: Facts, t: number, now: number) => now - t - (f.slept ?? []).reduce((n, s) => n + (s.at > t ? s.ms : 0), 0);

// Reach exists only for a paired Mac. While this Mac is itself offline every peer stays Stale, never Offline.
// Fresh is judged by the clock, so a read from before a sleep is shown greyed with its age; lost by the time
// this Mac was awake, so waking never makes a paired Mac look Offline before it had a chance to answer.
export function reach(p: Peer, f: Facts, now: number): ReachState | undefined {
  if (p.pairing !== "paired") return undefined;
  if (!f.tailnet.selfOnline) return "stale";
  const since = p.read?.at ?? p.watchingSince;
  if (now - since < STALE_MS && p.read) return compatible(p.read.protocol, PROTOCOL) ? "fresh" : "version-mismatch";
  if (awakeSince(f, since, now) < LOST_MS) return "stale";
  return f.tailnet.peers[p.name] ? "not-answering" : "offline";
}
