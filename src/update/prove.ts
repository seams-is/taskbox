import { update } from "../copy/index.ts";
// What proves a release, pure: taskbox's own signals only (beats, check, selftest, test job).
// Every job is untrusted and controls its own guest, so a real job's result never proves or fails a release.
export const BEATS_MS = 5 * 60_000;
// The new guard repairs at its start what the old release left: Softnet's folder (TART_KIT.settle), and a key keeper
// that isn't running. So the keeper's beat, and a check row that passed before, get this long after the swap.
export const REPAIR_MS = 15 * 60_000;
export const WATCH_ROOM_MS = 10 * 60_000;
export const BEATS = ["guard", "keeper", "loop"] as const;
export type BeatName = (typeof BEATS)[number];
export const BEAT_WORDS: Record<BeatName, string> = { guard: update.beatGuard, keeper: update.beatKeeper, loop: update.beatLoop };

export interface Signals {
  beats: Partial<Record<BeatName, boolean>>;
  rows?: Record<string, string>;
  details?: Record<string, string>;
  selftest: "passed" | "failed" | "running" | "none";
  testJob?: { conclusion: "success" | "failure" | "cancelled" | "other" };
  jobs?: { name: string; outcome: string }[];
}

export interface ProveInput {
  swappedAt: number;
  now: number;
  need: BeatName[];
  before: Record<string, string>;
  proveMs: number;
  watchDeadline?: number;
  testJob: boolean;
  paused?: string;
  s: Signals;
}

export type Proof = { kind: "wait"; text: string } | { kind: "pass"; text: string; evidence: string[]; waived?: string[] } | { kind: "fail"; why: string; evidence: string[] };

const evidenceOf = (s: Signals) => (s.jobs ?? []).filter((j) => j.outcome !== "succeeded").map((j) => `${j.name.replace(/[^\x20-\x7e]/g, " ").slice(0, 60)}: ${j.outcome.replace(/[^\x20-\x7e]/g, " ").slice(0, 30)}`).slice(0, 20);

export function judge(o: ProveInput): Proof {
  const since = o.now - o.swappedAt;
  const evidence = evidenceOf(o.s);
  const missing = o.need.filter((b) => !o.s.beats[b]);
  if (missing.length) {
    const late = missing.find((b) => since >= (b === "keeper" ? REPAIR_MS : BEATS_MS));
    if (late) return { kind: "fail", why: update.proveBeatMissing(BEAT_WORDS[late], late === "keeper" ? REPAIR_MS / 60_000 : BEATS_MS / 60_000), evidence };
    return { kind: "wait", text: update.proveWaitingForBeats(missing.map((b) => BEAT_WORDS[b]).join(", ")) };
  }
  if (!o.s.rows) return { kind: "wait", text: update.proveRunningCheck };
  const lost = Object.entries(o.before).filter(([name, was]) => was === "OK" && o.s.rows![name] !== "OK").map(([name]) => name);
  if (lost.length && since < REPAIR_MS) return { kind: "wait", text: update.proveWaitingForRow(lost[0]!.replace(/[^\x20-\x7e]/g, " ").slice(0, 60)) };
  if (lost.length) {
    const detail = o.s.details?.[lost[0]!]?.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 100);
    return { kind: "fail", why: update.proveRowLost(lost[0]!.replace(/[^\x20-\x7e]/g, " ").slice(0, 60), detail || update.proveNoDetail), evidence };
  }
  if (o.s.selftest === "failed") return { kind: "fail", why: update.proveSelftestFailed, evidence };
  if (o.paused) {
    if (o.s.testJob && o.s.testJob.conclusion !== "success") return { kind: "fail", why: update.proveTestJobEnded(o.s.testJob.conclusion), evidence };
    const ran = [update.proveWordBeats, update.proveWordCheck, ...(o.s.selftest === "passed" ? [update.proveWordSelftest] : []), ...(o.s.testJob ? [update.proveWordTestJob] : [])];
    const waived = [...(o.s.selftest === "passed" || o.s.selftest === "none" ? [] : [update.proveWordSelftest]), ...(o.testJob && !o.s.testJob ? [update.proveWordTestJob] : [])];
    if (!waived.length) return { kind: "pass", text: update.provePassed(and(ran)), evidence };
    const w = and(waived);
    return { kind: "pass", text: update.provePausedPassed(o.paused, and(ran), `${w[0]!.toUpperCase()}${w.slice(1)}`, waived.length === 1 ? update.proveRuns : update.proveRun), evidence, waived };
  }
  if (o.s.selftest === "running") return { kind: "wait", text: update.proveSelftestRunning };
  const alone = o.s.selftest === "none" ? update.proveAloneOwn : update.proveWordSelftest;
  if (o.testJob) {
    if (o.s.testJob) {
      if (o.s.testJob.conclusion === "success") return { kind: "pass", text: update.proveAllPassed, evidence };
      return { kind: "fail", why: update.proveTestJobEnded(o.s.testJob.conclusion), evidence };
    }
    const until = Math.min(o.swappedAt + o.proveMs, o.watchDeadline === undefined ? Infinity : o.watchDeadline - WATCH_ROOM_MS);
    if (o.now < until) return { kind: "wait", text: update.proveWaitTestJob };
    return { kind: "pass", text: update.proveNoTestJobRan(alone), evidence };
  }
  return { kind: "pass", text: update.proveNoTestJobRepo(alone), evidence };
}

const and = (l: string[]) => (l.length < 2 ? (l[0] ?? "") : `${l.slice(0, -1).join(", ")} and ${l.at(-1)}`);
