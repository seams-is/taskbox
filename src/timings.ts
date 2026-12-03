// taskbox job timings, from each job's phases, per kind, over its last 50 jobs: the median and 90th percentile of VM ready, job wait, run and cleanup, beside each timing
// setting and what the numbers suggest. It only suggests: the box never changes its own settings, so what it does stays predictable and in git.
import { type Config, type Kind, KIND_WORD, kindsOf, timingsOf, type Timings, vmsAtMostOf } from "./config.ts";
import type { JobRecord } from "./jobs.ts";
import { labelUsage, labelUsageLines } from "./usage.ts";
import { LAST_CLASS } from "./classes.ts";
import type { RateLook } from "./sourcerate.ts";
import { status } from "./copy/index.ts";

export const TIMINGS_JOBS = 50;

export interface Spread {
  n: number;
  median: number; // ms
  p90: number;
}

export interface KindTimings {
  kind: Kind;
  jobs: number;
  boot?: Spread; // asked to runnerStarted: the VM's start, guest, seal and runner
  wait?: Spread; // queued to jobStarted, with a source; runnerStarted to jobStarted, without
  ready?: Spread; // runnerStarted to jobStarted, always: how soon a ready VM took a job
  run?: Spread;
  cleanup?: Spread;
}

export function spread(xs: number[]): Spread | undefined {
  const v = xs.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!v.length) return undefined;
  const at = (q: number) => v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)]!;
  return { n: v.length, median: at(0.5), p90: at(0.9) };
}

export function kindTimings(jobs: JobRecord[], kind: Kind): KindTimings {
  const mine = jobs.filter((j) => (j.vmKind ?? "macos") === kind && j.phases && j.phases.jobStarted !== undefined).slice(0, TIMINGS_JOBS);
  const d = (f: (p: NonNullable<JobRecord["phases"]>) => number | undefined) => spread(mine.map((j) => f(j.phases!)).filter((x): x is number => x !== undefined));
  const sub = (a?: number, b?: number) => (a !== undefined && b !== undefined ? a - b : undefined);
  return {
    kind,
    jobs: mine.length,
    boot: d((p) => p.runnerStarted),
    // Only with a job source. GitHub may give the VM another job of the same labels, so this is near enough.
    wait: d((p) => sub(p.jobStarted, p.queued)),
    ready: d((p) => sub(p.jobStarted, p.runnerStarted)),
    run: d((p) => sub(p.jobDone, p.jobStarted)),
    cleanup: d((p) => sub(p.deleted, p.jobDone)),
  };
}

export interface Suggestion {
  setting: keyof Timings;
  now: number;
  suggests?: number;
  from: string;
}

const MIN_JOBS = 10;
const MIN_BURST_WAITS = 5;
const MIN_LOOKS = 20;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export interface MeasureFrom {
  jobs?: JobRecord[];
  rate?: RateLook[];
}

// A re-run repeats a run's jobs later, so each job of a run counts once, its first; a gap past the setting's highest is no burst's, and is left out.
export const GAP_MAX_MS = 240 * 60_000;
export function pushGaps(jobs: JobRecord[]): number[] {
  const by = new Map<string, number[]>();
  const seen = new Set<string>();
  for (const j of [...jobs].sort((a, b) => (a.jobAt ?? 0) - (b.jobAt ?? 0))) {
    if (!j.commit || j.jobAt === undefined) continue;
    if (j.githubRun !== undefined && j.job !== undefined) {
      const once = `${j.githubRun} ${j.job}`;
      if (seen.has(once)) continue;
      seen.add(once);
    }
    const k = `${j.commit} ${j.event ?? ""} ${j.vmKind ?? "macos"}`;
    by.set(k, [...(by.get(k) ?? []), j.jobAt]);
  }
  return [...by.values()].flatMap((ts) => {
    const v = [...ts].sort((a, b) => a - b);
    return v.slice(1).map((t, i) => t - v[i]!).filter((g) => g > 0 && g <= GAP_MAX_MS);
  });
}

export function burstWindows(ran: JobRecord[]): { from: number; to: number }[] {
  const linux = ran.filter((j) => j.vmKind === "linux" && j.jobAt !== undefined).sort((a, b) => a.jobAt! - b.jobAt!);
  const out: { from: number; to: number }[] = [];
  for (let i = 0; i < linux.length; ) {
    const s0 = linux[i]!.jobAt!;
    const inBurst = linux.filter((j) => j.jobAt! >= s0 && j.jobAt! < s0 + BURST_MS);
    if (inBurst.length < BURST_JOBS) {
      i++;
      continue;
    }
    out.push({ from: s0, to: Math.max(...inBurst.map((j) => j.endedAt)) });
    i += inBurst.length;
  }
  return out;
}

export function burstWaits(jobs: JobRecord[]): number[] {
  const windows = burstWindows(jobs);
  return jobs.flatMap((j) => {
    const q = queuedAt(j);
    if ((j.vmKind ?? "macos") !== "macos" || q === undefined || j.phases?.jobStarted === undefined || j.phases.queued === undefined) return [];
    return windows.some((w) => q >= w.from && q <= w.to) ? [j.phases.jobStarted - j.phases.queued] : [];
  });
}

export function pollCost(looks: RateLook[]): { looks: number; cost: number; limit: number } | undefined {
  if (looks.length < MIN_LOOKS) return undefined;
  const c = spread(looks.map((l) => l.counted))!;
  return { looks: looks.length, cost: c.p90, limit: looks[looks.length - 1]!.limit };
}

export function suggestions(cfg: Config, all: KindTimings[], m: MeasureFrom = {}): Suggestion[] {
  const t = timingsOf(cfg);
  const enough = (k?: KindTimings) => !!k && k.jobs >= MIN_JOBS;
  const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));
  const out: Suggestion[] = [];
  const boots = all.filter(enough).map((k) => k.boot?.median ?? 0);
  const runs = all.filter(enough).map((k) => k.run?.median ?? Infinity);
  out.push({ setting: "giveWayMinutes", now: t.giveWayMinutes, ...(boots.length ? { suggests: Math.min(60, minutes(Math.max(...boots) + Math.min(...runs))) } : {}), from: status.fromGiveWay });
  // Measured from macOS jobs queued in Linux bursts; never under twice the give-way time, so a VM gives way before the floor.
  const gw = out[0]!.suggests ?? t.giveWayMinutes;
  const waits = spread(burstWaits(m.jobs ?? []));
  if (waits && waits.n >= MIN_BURST_WAITS) {
    const over = waits.p90 / 60_000 - ACCEPT.macosWaitP90Minutes;
    out.push({ setting: "floorMinutes", now: t.floorMinutes, suggests: clamp(t.floorMinutes - Math.ceil(over), 2 * gw, 240), from: status.fromFloor((waits.p90 / 60_000).toFixed(1), waits.n, ACCEPT.macosWaitP90Minutes, over > 0 ? status.floorFall : status.floorRise) });
  } else out.push({ setting: "floorMinutes", now: t.floorMinutes, suggests: Math.max(t.floorMinutes, 2 * gw), from: status.fromFloorUntil(MIN_BURST_WAITS) });
  // Busy: three times the slowest kind's 90th percentile, never under 30 s, since GitHub takes seconds to hand a waiting job to a runner.
  const readies = all.filter(enough).flatMap((k) => (k.ready ? [Math.min(k.ready.p90, 120_000)] : []));
  out.push({ setting: "busyWithinSeconds", now: t.busyWithinSeconds, ...(readies.length ? { suggests: Math.min(600, Math.max(30, Math.ceil((3 * Math.max(...readies)) / 1000))) } : {}), from: status.fromBusyWithin });
  const gaps = spread(pushGaps(m.jobs ?? []));
  out.push({ setting: "busyForMinutes", now: t.busyForMinutes, ...(gaps && gaps.n >= MIN_JOBS ? { suggests: clamp(minutes(gaps.p90), 1, 240) } : {}), from: gaps && gaps.n >= MIN_JOBS ? status.fromBusyFor(fmt(gaps.p90), gaps.n) : status.fromBusyForUntil(MIN_JOBS) });
  // Read no more often than keeps its looks under half the token's hourly limit.
  const poll = pollCost(m.rate ?? []);
  out.push({ setting: "sourcePollSeconds", now: t.sourcePollSeconds, ...(poll ? { suggests: clamp(Math.ceil((3600 * poll.cost) / (poll.limit / 2)), 10, 600) } : {}), from: poll ? status.fromSourcePoll(poll.cost, poll.limit, poll.looks) : status.fromSourcePollUntil(MIN_LOOKS) });
  return out;
}

const fmt = (ms?: number) => {
  if (ms === undefined) return status.timeNotKnown;
  const s = Math.round(ms / 1000);
  return s < 90 ? status.timeSeconds(s) : status.timeMinutes(Math.floor(s / 60), s % 60);
};
const line = (name: string, x?: Spread) => `  ${name.padEnd(9)}${x ? status.timingSpread(fmt(x.median), fmt(x.p90), x.n) : status.notMeasuredYet}`;

export function timingsScreen(cfg: Config, jobs: JobRecord[], gaveWay: Partial<Record<Kind, number>> = {}, accept?: Criterion[], rate: RateLook[] = []): string[] {
  const all = kindsOf(cfg).map((k) => kindTimings(jobs, k));
  const out = [status.timingsHead(TIMINGS_JOBS), ""];
  for (const k of all) {
    out.push(status.timingsKind(KIND_WORD[k.kind], k.jobs, gaveWay[k.kind] ? status.timingsGaveWay(gaveWay[k.kind]!) : ""));
    out.push(line(status.timingBoot, k.boot), line(status.timingWait, k.wait), line(status.timingReady, k.ready), line(status.timingRun, k.run), line(status.timingCleanup, k.cleanup), "");
  }
  out.push(status.timingsUsed(TIMINGS_JOBS), ...labelUsageLines(labelUsage(jobs, TIMINGS_JOBS)), "");
  out.push(status.timingsSettings);
  for (const s of suggestions(cfg, all, { jobs, rate })) out.push(`  ${s.setting.padEnd(18)}${String(s.now).padEnd(6)}${s.suggests === undefined ? status.timingsNotEnough(MIN_JOBS) : s.suggests === s.now ? status.timingsKeep : status.timingsSuggests(s.suggests)}: ${s.from}`);
  if (accept) out.push("", ...acceptanceLines(accept));
  return out;
}

export function timingsLine(cfg: Config, jobs: JobRecord[], rate: RateLook[] = []): string {
  const t = timingsOf(cfg);
  const all = kindsOf(cfg).map((k) => kindTimings(jobs, k));
  const sug = suggestions(cfg, all, { jobs, rate }).filter((s) => s.suggests !== undefined && s.suggests !== s.now);
  const measured = all.map((k) => `${KIND_WORD[k.kind]} ${k.jobs}`).join(", ");
  return status.timingsLine(t.giveWayMinutes, t.floorMinutes, t.busyWithinSeconds, t.busyForMinutes, t.sourcePollSeconds, measured, sug.length ? status.timingsLineSuggests(sug.map((s) => s.setting).join(", ")) : "");
}

// A FAIL means: taskbox rollback, then a fix (README).
export const ACCEPT_WINDOW_MS = 48 * 3600_000;
export const ACCEPT = {
  burstSharePercent: 55,
  macosWaitP90Minutes: 12,
  mergeOvertakes: 0,
  giveWaysPerBusyHourWithSource: 3,
  giveWaysPerBusyHourWithout: 8,
  boxFailurePercent: 2,
};
const BURST_JOBS = 4;
const BURST_MS = 15 * 60_000;

export interface Criterion {
  id: string;
  name: string;
  value: string;
  limit: string;
  status: "PASS" | "FAIL" | "NOT MEASURED";
}

const askedAt = (j: JobRecord) => (j.jobAt !== undefined && j.phases?.jobStarted !== undefined ? j.jobAt - j.phases.jobStarted : undefined);
const queuedAt = (j: JobRecord) => {
  const a = askedAt(j);
  return a !== undefined && j.phases?.queued !== undefined ? a + j.phases.queued : undefined;
};

export function acceptance(cfg: Config, jobs: JobRecord[], gaveWayLog: { at: number }[], now: number, withSource: boolean): Criterion[] {
  const recent = jobs.filter((j) => now - j.endedAt <= ACCEPT_WINDOW_MS);
  const ran = recent.filter((j) => j.jobAt !== undefined);
  const out: Criterion[] = [];
  const m = (ms: number) => status.minutesOf((ms / 60_000).toFixed(1));

  // The median burst's share of the slots' time spent running jobs must reach ACCEPT.burstSharePercent.
  const slots = vmsAtMostOf(cfg);
  const linux = ran.filter((j) => j.vmKind === "linux").sort((a, b) => a.jobAt! - b.jobAt!);
  const limit1 = status.percentOf(ACCEPT.burstSharePercent);
  if (slots < 2 || !kindsOf(cfg).includes("linux")) out.push({ id: "linux-burst", name: status.acceptBurst, value: status.acceptBurstOneSlot, limit: limit1, status: "NOT MEASURED" });
  else {
    const shares: number[] = [];
    for (const w of burstWindows(linux)) {
      let busy = 0;
      for (const r of ran) busy += Math.max(0, Math.min(r.endedAt, w.to) - Math.max(r.jobAt!, w.from));
      shares.push((100 * busy) / (slots * Math.max(1, w.to - w.from)));
    }
    const med = [...shares].sort((a, b) => a - b)[Math.floor(shares.length / 2)];
    out.push(shares.length ? { id: "linux-burst", name: status.acceptBurstMedian(shares.length), value: status.percentOf(med!.toFixed(0)), limit: limit1, status: med! >= ACCEPT.burstSharePercent ? "PASS" : "FAIL" } : { id: "linux-burst", name: status.acceptBurst, value: status.acceptNoBurst, limit: limit1, status: "NOT MEASURED" });
  }

  const classed = ran.filter((j) => j.className && j.className !== LAST_CLASS && queuedAt(j) !== undefined);
  if (!withSource || !classed.length) out.push({ id: "merge-first", name: status.acceptMerge, value: withSource ? status.acceptNoRanked : status.acceptNeedsSource, limit: `${ACCEPT.mergeOvertakes}`, status: "NOT MEASURED" });
  else {
    let overtakes = 0;
    for (const c of classed) overtakes += ran.filter((j) => (j.className ?? LAST_CLASS) === LAST_CLASS && (queuedAt(j) ?? -Infinity) > queuedAt(c)! && j.jobAt! < c.jobAt!).length;
    out.push({ id: "merge-first", name: status.acceptMergeRanked(classed.length), value: `${overtakes}`, limit: `${ACCEPT.mergeOvertakes}`, status: overtakes <= ACCEPT.mergeOvertakes ? "PASS" : "FAIL" });
  }

  const macWaits = ran.filter((j) => (j.vmKind ?? "macos") === "macos" && j.phases?.queued !== undefined && j.phases.jobStarted !== undefined).map((j) => j.phases!.jobStarted! - j.phases!.queued!);
  const sp = spread(macWaits);
  if (!sp || sp.n < 5) out.push({ id: "macos-wait", name: status.acceptWait, value: withSource ? status.acceptWaitFew(sp?.n ?? 0) : status.acceptNeedsSource, limit: status.minutesOf(String(ACCEPT.macosWaitP90Minutes)), status: "NOT MEASURED" });
  else out.push({ id: "macos-wait", name: status.acceptWaitJobs(sp.n), value: m(sp.p90), limit: status.minutesOf(String(ACCEPT.macosWaitP90Minutes)), status: sp.p90 <= ACCEPT.macosWaitP90Minutes * 60_000 ? "PASS" : "FAIL" });

  const hours = new Set(ran.map((j) => Math.floor(j.jobAt! / 3600_000))).size;
  const gave = gaveWayLog.filter((g) => now - g.at <= ACCEPT_WINDOW_MS).length;
  const cap = withSource ? ACCEPT.giveWaysPerBusyHourWithSource : ACCEPT.giveWaysPerBusyHourWithout;
  if (!hours) out.push({ id: "give-ways", name: status.acceptGiveWays, value: status.acceptNoBusyHour, limit: `${cap}`, status: "NOT MEASURED" });
  else out.push({ id: "give-ways", name: status.acceptGiveWaysIn(gave, hours), value: (gave / hours).toFixed(1), limit: `${cap}`, status: gave / hours <= cap ? "PASS" : "FAIL" });

  const kept = recent.filter((j) => !j.vmDeleted).length;
  out.push({ id: "vms-deleted", name: status.acceptDeleted(recent.length), value: status.acceptNotDeleted(kept), limit: "0", status: recent.length ? (kept === 0 ? "PASS" : "FAIL") : "NOT MEASURED" });

  const failed = recent.filter((j) => j.result === "box failure").length;
  const pct = recent.length ? (100 * failed) / recent.length : 0;
  out.push({ id: "box-failures", name: status.acceptBoxFailures(failed, recent.length), value: status.percentOf(pct.toFixed(1)), limit: status.percentOf(ACCEPT.boxFailurePercent), status: recent.length ? (pct <= ACCEPT.boxFailurePercent ? "PASS" : "FAIL") : "NOT MEASURED" });
  return out;
}

export function acceptanceLines(c: Criterion[]): string[] {
  return [status.acceptHead, ...c.map((x) => `  ${x.status.padEnd(13)}${status.acceptLine(x.name, x.value, x.id === "linux-burst" ? status.atLeast : status.atMost, x.limit)}`)];
}
