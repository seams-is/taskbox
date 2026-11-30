// A model of the box for replaying a day's jobs through the scheduler (scheduler.ts) on a fake
// clock. It stands in for the loop, the VMs and GitHub, and keeps only what the scheduler reads:
// - each VM boots for its kind's boot time, then its runner is ready;
// - GitHub gives a waiting job to a ready runner whose labels hold every label the job asks for, in
//   the order the test says (oldest first, or newest first to model GitHub's own choice);
// - a job runs its minutes, then the VM takes cleanupMs to go, and the slot is free.
import type { Budget, ClassRule, Kind, Timings } from "../src/config.ts";
import { DEFAULT_TIMINGS, MACOS_MAX, runnerDefaults } from "../src/config.ts";
import { decide, type KindHistory, type KindView, type SlotState } from "../src/scheduler.ts";
import type { WaitingItem } from "../src/source.ts";

export interface SimJob {
  name: string;
  kind: Kind;
  labels: string[];
  queuedAt: number; // ms from the start
  minutes: number;
  event?: string; // what the source vouches for, such as merge_group
}

export interface SimRun {
  name: string;
  kind: Kind;
  size?: string;
  slot: number;
  askedAt: number;
  readyAt: number;
  className?: string;
  queuedAt: number;
  startedAt: number;
  endedAt: number;
  wait: number;
}

export interface SimOptions {
  jobs: SimJob[];
  slots: number;
  mode: "source" | "follow";
  labels?: Record<Kind, string[]>;
  classes?: ClassRule[];
  timings?: Partial<Timings>;
  bootMs?: Record<Kind, number>;
  cleanupMs?: number;
  github?: "oldest" | "newest";
  untilMs?: number;
  tickMs?: number;
  // How old the source's snapshot is: a job taken in that time is still listed (the real box reads
  // every 15 s, and GitHub lags too).
  lagMs?: number;
  // Called every tick with the slots, for property checks.
  check?: (vms: SimVm[], now: number) => void;
  // Sizes by label: the kinds with their sizes, and the VMs' budget. Absent: no sizes, no budget.
  kinds?: KindView[];
  budget?: Budget;
}

export interface SimVm {
  className?: string;
  slot: number;
  kind: Kind;
  labels: string[];
  askedAt: number;
  readyAt: number;
  job?: { name: string; endAt: number };
  goneAt?: number; // cleaning up until then
  size?: string;
  memoryMB?: number;
  cpus?: number;
}

export const LABELS: Record<Kind, string[]> = { macos: ["taskbox-macos", "taskbox-macos-merge"], linux: ["taskbox-linux", "taskbox-linux-merge"] };
export const MERGE: ClassRule[] = [{ name: "merge", when: { event: ["merge_group"], label: { endsWith: "-merge" } } }];

export function simulate(o: SimOptions): { runs: SimRun[]; starts: { at: number; slot: number; kind: Kind; why: string }[]; giveWays: number } {
  const tick = o.tickMs ?? 5_000;
  const boot = o.bootMs ?? { macos: 150_000, linux: 60_000 };
  const cleanup = o.cleanupMs ?? 10_000;
  const labels = o.labels ?? LABELS;
  const timings = { ...DEFAULT_TIMINGS, ...(o.timings ?? {}) };
  const kinds: KindView[] = o.kinds ?? (["macos", "linux"] as Kind[]).map((k) => ({ kind: k, labels: labels[k], defaults: runnerDefaults(k), cap: k === "macos" ? Math.min(MACOS_MAX, o.slots) : o.slots, open: true }));
  const sizeEnds = new Map<string, number>();
  const vms: SimVm[] = [];
  const done: SimRun[] = [];
  const waiting = new Set(o.jobs.map((j) => j.name));
  const byName = new Map(o.jobs.map((j) => [j.name, j]));
  const history: Partial<Record<Kind, KindHistory>> = { macos: { noVmSince: 0 }, linux: { noVmSince: 0 } };
  const startsMade: { at: number; slot: number; kind: Kind; why: string }[] = [];
  let giveWays = 0;
  const vmLabels = new Map<string, string[]>();
  const until = o.untilMs ?? 24 * 3600_000;
  for (let now = 0; now <= until; now += tick) {
    // Jobs end; VMs that ended are gone after their cleanup.
    for (const v of vms) if (v.job && now >= v.job.endAt && v.goneAt === undefined) v.goneAt = now + cleanup;
    for (let i = vms.length - 1; i >= 0; i--) {
      const v = vms[i]!;
      if (v.goneAt !== undefined && now >= v.goneAt) {
        vms.splice(i, 1);
        if (!vms.some((x) => x.kind === v.kind)) history[v.kind] = { ...history[v.kind], noVmSince: now };
        if (!vms.some((x) => x.kind === v.kind && x.size === v.size)) sizeEnds.set(`${v.kind}/${v.size}`, now);
      }
    }
    // GitHub gives waiting jobs to ready runners.
    const queued = () => [...waiting].map((n) => byName.get(n)!).filter((j) => j.queuedAt <= now).sort((a, b) => (o.github === "newest" ? b.queuedAt - a.queuedAt : a.queuedAt - b.queuedAt));
    for (const v of vms.filter((x) => !x.job && x.goneAt === undefined && x.readyAt <= now).sort((a, b) => a.slot - b.slot)) {
      const j = queued().find((q) => q.labels.every((l) => v.labels.includes(l)));
      if (!j) continue;
      waiting.delete(j.name);
      v.job = { name: j.name, endAt: now + j.minutes * 60_000 };
      vmLabels.set(j.name, v.labels);
      done.push({ name: j.name, kind: v.kind, ...(v.size ? { size: v.size } : {}), slot: v.slot, askedAt: v.askedAt, readyAt: v.readyAt, ...(v.className ? { className: v.className } : {}), queuedAt: j.queuedAt, startedAt: now, endedAt: now + j.minutes * 60_000, wait: now - j.queuedAt });
      if (now - v.readyAt <= timings.busyWithinSeconds * 1000) history[v.kind] = { ...history[v.kind], fastAt: now };
    }
    if (!waiting.size && !vms.some((v) => v.job && v.goneAt === undefined)) break;
    o.check?.(vms, now);
    // The scheduler.
    const slotStates: SlotState[] = vms.map((v) => ({ slot: v.slot, kind: v.kind, labels: v.labels, state: v.job || v.goneAt !== undefined ? "busy" : "waiting", since: v.askedAt, ...(v.readyAt <= now ? { readySince: v.readyAt } : {}), ...(v.size ? { size: v.size, memoryMB: v.memoryMB, cpus: v.cpus } : {}), ...(v.goneAt !== undefined && !v.job ? { going: v.goneAt - cleanup } : {}) }));
    // With a lag, the snapshot still lists jobs that started in the last lagMs.
    const lag = o.lagMs ?? 0;
    const listed = [...queued(), ...done.filter((r) => now - r.startedAt < lag).map((r) => byName.get(r.name)!)];
    const items: WaitingItem[] = listed.map((j) => ({ key: j.name, labels: j.labels, queuedAt: j.queuedAt, origin: j.event ? { event: j.event, trusted: true } : { trusted: false } }));
    const starts = (k: Kind) => done.filter((r) => r.kind === k && now - r.startedAt < 5 * 60_000).map((r) => ({ at: r.startedAt, labels: vmLabels.get(r.name) ?? [] }));
    const sizesHist = (k: Kind) => Object.fromEntries((kinds.find((x) => x.kind === k)?.sizes ?? []).map((z) => [z.name, vms.some((v) => v.kind === k && v.size === z.name) ? {} : { noVmSince: sizeEnds.get(`${k}/${z.name}`) ?? 0 }]));
    const hist = Object.fromEntries((["macos", "linux"] as Kind[]).map((k) => [k, { ...(vms.some((v) => v.kind === k) ? { fastAt: history[k]?.fastAt, gaveWayAt: history[k]?.gaveWayAt } : history[k]), jobStarts: starts(k), sizes: sizesHist(k) }]));
    const ds = decide({ now, slots: o.slots, kinds, slotStates, snapshot: o.mode === "source" ? { known: true, at: now, items } : { known: false, at: now, why: "no source" }, classes: o.classes ?? [], timings, history: hist, ...(o.budget ? { budget: o.budget } : {}) });
    for (const d of ds) {
      if (d.do === "start") {
        if (vms.some((v) => v.slot === d.slot)) throw new Error(`slot ${d.slot} started twice`);
        const z = kinds.find((k) => k.kind === d.kind)?.sizes?.find((x) => x.name === d.size);
        vms.push({ slot: d.slot, kind: d.kind, labels: d.labels, askedAt: now, readyAt: now + boot[d.kind], ...(d.item ? { className: d.item.className } : {}), ...(z ? { size: z.name, memoryMB: z.memoryMB, cpus: z.cpus } : {}) });
        startsMade.push({ at: now, slot: d.slot, kind: d.kind, why: d.why });
      } else if (d.do === "give-way") {
        const v = vms.find((x) => x.slot === d.slot)!;
        if (v.job) throw new Error(`slot ${d.slot} gave way with a job`);
        v.goneAt = now + cleanup;
        giveWays++;
        history[v.kind] = { ...history[v.kind], gaveWayAt: now };
      }
    }
  }
  return { runs: done, starts: startsMade, giveWays };
}

// A small seeded random source, so a property test that fails fails the same way again.
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}
