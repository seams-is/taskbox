// The guard restarts a loop whose beats stopped moving (a frozen loop can't run its own check). It can end jobs, so it acts only on one
// constant label in ci's launchd domain, a beat stale past the loop's bound on two passes, launchd saying it runs, no endingAt, and no recent kick.
// ci's file is read as root the safe way: no link followed, a regular file of ci's, opened without blocking, at most LOOP_STATE_MAX bytes.
import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Beat, DEFAULT_GRACE_MS } from "./beat.ts";
import { monoNow } from "./core/boot.ts";
import { AGENT_LABEL, type Paths, readStateJson } from "./config.ts";
import type { Sys } from "./sys.ts";
import { loopFrom } from "./watch.ts";
import { readOwnedText } from "./core/rootfile.ts";

export const LOOP_WATCH_EXTRA_MS = 3 * 60_000;
export const LOOP_KICK_GAP_MS = 15 * 60_000;
export const LOOP_STATE_MAX = 1_048_576;
export const LOOP_WATCH_GAP_MS = 3 * 60_000;
export const LOOP_LAUNCHCTL_MS = 10_000;

// Every time here is on the box's monotonic clock (core/boot.ts), so no wall clock step makes a stale beat look fresh or the reverse.
export interface LoopWatch {
  lastPass: number | null;
  kickedAt: number | null;
  seen: string | null;
  firstSeen: Map<string, number>; // each beat, by slot and time, and the mono it was first seen at
}
export const newLoopWatch = (): LoopWatch => ({ lastPass: null, kickedAt: null, seen: null, firstSeen: new Map() });

export function staleOnMono(loop: { slots?: Record<string, { beat?: Beat }>; slotCount?: number; beatGraceMs?: number }, mono: number, firstSeen: Map<string, number>): { slot: string; beat: Beat } | undefined {
  const grace = Number.isSafeInteger(loop.beatGraceMs) && (loop.beatGraceMs as number) >= 0 ? (loop.beatGraceMs as number) : DEFAULT_GRACE_MS;
  const count = loop.slotCount ?? 1;
  const now = new Set<string>();
  let stale: { slot: string; beat: Beat } | undefined;
  for (const [slot, s] of Object.entries(loop.slots ?? {})) {
    if (Number(slot) > count || !s.beat) continue;
    const key = `${slot}@${s.beat.at}`;
    now.add(key);
    if (!firstSeen.has(key)) firstSeen.set(key, mono);
    const lasts = Math.max(0, s.beat.until - s.beat.at) + grace + LOOP_WATCH_EXTRA_MS;
    if (!stale && mono - firstSeen.get(key)! > lasts) stale = { slot, beat: s.beat };
  }
  for (const k of [...firstSeen.keys()]) if (!now.has(k)) firstSeen.delete(k);
  return stale;
}

export interface KickRecord {
  at: number;
  slot: string;
  phase: string;
  beatAt: number;
  ok: boolean;
}

export function readOwnedJson(file: string, uid: number, max = LOOP_STATE_MAX): unknown {
  const f = readOwnedText(file, { owner: uid, max, closed: 0, lossy: true });
  if (f.kind !== "ok") return undefined;
  try {
    return JSON.parse(f.text);
  } catch {
    return undefined;
  }
}

async function uidOf(sys: Sys, user: string): Promise<number | undefined> {
  const r = await sys.run("/usr/bin/id", ["-u", user], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  const n = Number(r.stdout.trim());
  return r.code === 0 && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function runningNow(print: string): boolean {
  return /^\tstate = running$/m.test(print) && /^\tpid = \d+$/m.test(print);
}

const PHASE = /^[A-Za-z ]{1,40}$/;

export async function watchLoop(sys: Sys, p: Paths, w: LoopWatch): Promise<string | undefined> {
  const mono = await monoNow(sys);
  if (mono === undefined) return undefined;
  const now = sys.now(); // a label in the kick's record only
  const gap = w.lastPass === null ? 0 : mono - w.lastPass;
  w.lastPass = mono;
  // A sleep (mono counts it) or a counter that went back: judge on the next pass.
  if (gap > LOOP_WATCH_GAP_MS || gap < 0) {
    if (gap < 0) w.kickedAt = null;
    w.seen = null;
    w.firstSeen.clear();
    return undefined;
  }
  if (w.kickedAt !== null && mono - w.kickedAt < LOOP_KICK_GAP_MS) return undefined;
  const ci = await uidOf(sys, p.service);
  if (ci === undefined) return undefined;
  const loop = loopFrom(readOwnedJson(p.loopState, ci));
  if (loop.endingAt !== undefined) return undefined;
  const st = staleOnMono(loop, mono, w.firstSeen);
  const key = st ? `${st.slot}@${st.beat.at}` : null;
  const before = w.seen;
  w.seen = key;
  if (!st || !PHASE.test(st.beat.phase)) return undefined;
  // The same stale beat on two passes: a loop that has only now started writes its own beat first.
  if (before !== key) return undefined;
  const target = `gui/${ci}/${AGENT_LABEL}`;
  const print = await sys.run("/bin/launchctl", ["print", target], { timeoutMs: LOOP_LAUNCHCTL_MS }).catch(() => ({ code: 1, stdout: "" }));
  if (print.code !== 0 || !runningNow(print.stdout)) return undefined;
  const kick = await sys.run("/bin/launchctl", ["kickstart", "-k", target], { timeoutMs: LOOP_LAUNCHCTL_MS }).catch(() => ({ code: 1, stdout: "" }));
  w.kickedAt = mono;
  const rec: KickRecord = { at: now, slot: st.slot, phase: st.beat.phase, beatAt: st.beat.at, ok: kick.code === 0 };
  writeKick(p, rec);
  return `restarted the loop: slot ${rec.slot} hadn't moved since its beat (${rec.phase})${rec.ok ? "" : ", but launchctl refused"}`;
}

const STARTING = ["waiting for the start gate", "starting a VM", "proving Linux"];
export async function vmStarting(sys: Sys, p: Paths): Promise<boolean> {
  const service = await uidOf(sys, p.service);
  const slots = service === undefined ? {} : (loopFrom(readOwnedJson(p.loopState, service)).slots ?? {});
  return Object.values(slots).some((s) => s.beat !== undefined && STARTING.includes(s.beat.phase) && s.beat.until >= sys.now());
}

export function writeKick(p: Paths, r: KickRecord): void {
  mkdirSync(dirname(p.loopWatchState), { recursive: true });
  const tmp = `${p.loopWatchState}.new`;
  writeFileSync(tmp, JSON.stringify(r), { mode: 0o644 });
  renameSync(tmp, p.loopWatchState);
}

// Only a root-owned record that only root can change counts.
export function readKick(p: Paths, rootUid = 0): KickRecord | undefined {
  try {
    const st = lstatSync(p.loopWatchState);
    if (!st.isFile() || st.uid !== rootUid || (st.mode & 0o022) !== 0) return undefined;
  } catch {
    return undefined;
  }
  const r = readStateJson<Record<string, unknown>>(p.loopWatchState);
  if (!r || !Number.isSafeInteger(r.at) || !Number.isSafeInteger(r.beatAt) || typeof r.slot !== "string" || !/^\d{1,2}$/.test(r.slot) || typeof r.phase !== "string" || !PHASE.test(r.phase) || typeof r.ok !== "boolean") return undefined;
  return r as unknown as KickRecord;
}
