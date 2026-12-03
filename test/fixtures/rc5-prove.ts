// rc.5's proof rules, as released at v3.0.0-rc.5 (src/update/prove.ts). rc.5's updater runs these on a box it updates, so
// a release it installs must pass them. Kept byte for byte below this header; never edit.
// What proves a release, pure: taskbox's own signals only (beats, check, selftest, test job).
// Every job is untrusted and controls its own guest, so a real job's result never proves or fails a release.
export const BEATS_MS = 5 * 60_000;
export const WATCH_ROOM_MS = 10 * 60_000;
export const BEATS = ["guard", "keeper", "loop"] as const;
export type BeatName = (typeof BEATS)[number];
export const BEAT_WORDS: Record<BeatName, string> = { guard: "the guard", keeper: "the GitHub key keeper", loop: "the loop" };

export interface Signals {
  beats: Partial<Record<BeatName, boolean>>;
  rows?: Record<string, string>;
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
    if (since >= BEATS_MS) return { kind: "fail", why: `${BEAT_WORDS[missing[0]!]} didn't beat within 5 minutes of the swap`, evidence };
    return { kind: "wait", text: `waiting for ${missing.map((b) => BEAT_WORDS[b]).join(", ")} to beat` };
  }
  if (!o.s.rows) return { kind: "wait", text: "running check" };
  const lost = Object.entries(o.before).filter(([name, was]) => was === "OK" && o.s.rows![name] !== "OK").map(([name]) => name);
  if (lost.length) return { kind: "fail", why: `check's ${lost[0]!.replace(/[^\x20-\x7e]/g, " ").slice(0, 60)} row passed before the update and doesn't now`, evidence };
  if (o.s.selftest === "failed") return { kind: "fail", why: "the selftest failed", evidence };
  if (o.paused) {
    if (o.s.testJob && o.s.testJob.conclusion !== "success") return { kind: "fail", why: `the test job ended ${o.s.testJob.conclusion}`, evidence };
    const ran = ["the beats", "check", ...(o.s.selftest === "passed" ? ["the selftest"] : []), ...(o.s.testJob ? ["the test job"] : [])];
    const waived = [...(o.s.selftest === "passed" || o.s.selftest === "none" ? [] : ["the selftest"]), ...(o.testJob && !o.s.testJob ? ["the test job"] : [])];
    if (!waived.length) return { kind: "pass", text: `${and(ran)} passed`, evidence };
    const w = and(waived);
    return { kind: "pass", text: `${o.paused}, so it passed on ${and(ran)}. ${w[0]!.toUpperCase()}${w.slice(1)} ${waived.length === 1 ? "runs" : "run"} once the box resumes`, evidence, waived };
  }
  if (o.s.selftest === "running") return { kind: "wait", text: "the selftest is running" };
  const alone = o.s.selftest === "none" ? "its own signals" : "the selftest";
  if (o.testJob) {
    if (o.s.testJob) {
      if (o.s.testJob.conclusion === "success") return { kind: "pass", text: "the beats, check, the selftest and the test job passed", evidence };
      return { kind: "fail", why: `the test job ended ${o.s.testJob.conclusion}`, evidence };
    }
    const until = Math.min(o.swappedAt + o.proveMs, o.watchDeadline === undefined ? Infinity : o.watchDeadline - WATCH_ROOM_MS);
    if (o.now < until) return { kind: "wait", text: "waiting for the test job's next run" };
    return { kind: "pass", text: `no test job ran in time, so it passed on ${alone}`, evidence };
  }
  return { kind: "pass", text: `the jobs repo has no test job, so it passed on ${alone}`, evidence };
}

const and = (l: string[]) => (l.length < 2 ? (l[0] ?? "") : `${l.slice(0, -1).join(", ")} and ${l.at(-1)}`);
