// Which kind of VM a free slot starts next. The loop asks schedule() before every VM, which asks the scheduler (scheduler.ts).
import { type Budget, capOf, kindCapOf, type Config, DEFAULT_QUIET_TURN_MINUTES, DEFAULT_TURN_IDLE_MINUTES, type Kind, KIND_WORD, kindsOf, labelsFor, runnerDefaults, sizeOf, sizesOf, timingsOf, warmSizeOf } from "./config.ts";
import { decide, type KindHistory, type KindView, type SchedulerInput, type SlotState } from "./scheduler.ts";
import type { JobSource, Snapshot } from "./source.ts";
import { jobs } from "./copy/index.ts";

export interface Turn {
  kind: Kind;
  labels?: string[];
  size?: string;
  why?: string;
  queuedAt?: number;
  className?: string;
  giveWayAfterMs?: number;
  giveWay?: () => Promise<boolean>;
}

export const QUEUE_POLL_MS = 15_000;

export type KindChooser = (last: { kind: Kind; outcome: string } | undefined, served: Kind[], me?: number) => Promise<Turn | undefined>;

export const MAX_IN_ROW = 3;
export const FAILS_TO_PAUSE = 3;
export const PAUSE_MS = 3600_000;

const KIND_FAILURES = new Set(["no-guest", "failed"]);

export interface TurnEvents {
  now: () => number;
  paused?: (kind: Kind, until: number, why: string) => void;
  resumed?: (kind: Kind) => void;
  mode?: (how: string) => void;
}

function pauses(ev: TurnEvents) {
  const fails = new Map<Kind, number>();
  const pausedUntil = new Map<Kind, number>();
  return (last: { kind: Kind; outcome: string } | undefined, served: Kind[]): Kind[] => {
    const now = ev.now();
    if (last) {
      if (KIND_FAILURES.has(last.outcome)) {
        const n = (fails.get(last.kind) ?? 0) + 1;
        fails.set(last.kind, n);
        if (n >= FAILS_TO_PAUSE) {
          fails.set(last.kind, FAILS_TO_PAUSE - 1);
          pausedUntil.set(last.kind, now + PAUSE_MS);
          ev.paused?.(last.kind, now + PAUSE_MS, jobs.kindsEnded(KIND_WORD[last.kind], n, last.outcome));
        }
      } else if (last.outcome === "done" || last.outcome === "ceiling") {
        fails.set(last.kind, 0);
        if (pausedUntil.delete(last.kind)) ev.resumed?.(last.kind);
      }
    }
    return served.filter((k) => !((pausedUntil.get(k) ?? 0) > now));
  };
}

// Taking turns, the fallback when the queue can't be read. A kind that fails FAILS_TO_PAUSE times in a row is paused for PAUSE_MS, and the box shows Failing.
function turnsAfter(cfg: Config) {
  const shortMs = (cfg.turnIdleMinutes ?? DEFAULT_TURN_IDLE_MINUTES) * 60_000;
  const quietMs = (cfg.quietTurnMinutes ?? DEFAULT_QUIET_TURN_MINUTES) * 60_000;
  let inRow = 0;
  let gaveWayInRow = 0;
  return (last: { kind: Kind; outcome: string } | undefined, open: Kind[]): Turn | undefined => {
    if (!open.length) return undefined;
    if (open.length === 1) return { kind: open[0]! };
    const other = (k: Kind): Kind => open.find((x) => x !== k) ?? k;
    const turn = (kind: Kind): Turn => ({ kind, giveWayAfterMs: gaveWayInRow >= open.length ? quietMs : shortMs });
    if (!last || !open.includes(last.kind)) {
      inRow = 0;
      return turn(open[0]!);
    }
    if (last.outcome === "gave-way") {
      gaveWayInRow++;
      inRow = 0;
      return turn(other(last.kind));
    }
    if (KIND_FAILURES.has(last.outcome)) {
      inRow = 0;
      return turn(other(last.kind));
    }
    if (last.outcome === "done" || last.outcome === "ceiling") {
      gaveWayInRow = 0;
      if (++inRow >= MAX_IN_ROW) {
        inRow = 0;
        return turn(other(last.kind));
      }
      return turn(last.kind);
    }
    return turn(last.kind);
  };
}

export function takeTurns(cfg: Config, ev: TurnEvents): KindChooser {
  const open = pauses(ev);
  const next = turnsAfter(cfg);
  return async (last, served) => next(last, open(last, served));
}

export interface Occupant {
  slot: number;
  kind: Kind;
  labels: string[];
  job: boolean;
  up?: boolean;
  vm?: string;
  // Its VM's name, set before the clone, so the idle cleanup never takes a VM still booting.
  name?: string;
  since?: number;
  readyAt?: number;
  size?: string;
  memoryMB?: number;
  cpus?: number;
  going?: number;
}

// One slot with no view of the queue takes turns.
export interface ScheduleDeps {
  cfg: Config;
  source: JobSource;
  ev: TurnEvents & { why?: (slot: number, why: string) => void };
  slots: number;
  occupants: () => Occupant[];
  claim: (o: Occupant) => void;
  history: () => Partial<Record<Kind, KindHistory>>;
  seen?: (s: Snapshot) => void;
  held?: () => number;
  budget?: () => Budget;
}

export function schedule(d: ScheduleDeps): KindChooser {
  const open = pauses(d.ev);
  const turns = turnsAfter(d.cfg);
  const timings = timingsOf(d.cfg);
  const classes = (d.cfg.base ?? d.cfg).classes ?? [];
  const seen = new Map<number, unknown>();
  let kinds: Kind[] = [];
  // The slots the scheduler may start VMs in: the box's, less those held for workspaces. Each kind's cap stays the box's: a job that
  // finishes in a held slot still counts, so macOS never passes Apple's 2.
  const usable = () => Math.max(0, d.slots - (d.held?.() ?? 0));
  const view = (budget: Budget): KindView[] =>
    kindsOf(d.cfg).map((k) => ({
      kind: k,
      labels: labelsFor(d.cfg, k),
      defaults: runnerDefaults(k),
      cap: kindCapOf(k, d.slots),
      open: kinds.includes(k),
      sizes: sizesOf(d.cfg, k).map((z) => ({ name: z.name, labels: z.labels, cpus: z.vmCpus, memoryMB: z.vmMemoryMB, cap: capOf(z, budget, d.slots) })),
      warm: warmSizeOf(d.cfg, k).name,
    }));
  const states = (skip?: number): SlotState[] =>
    d.occupants()
      .filter((o) => o.slot !== skip)
      .map((o) => ({ slot: o.slot, kind: o.kind, labels: o.labels, state: o.job ? "busy" : "waiting", since: o.since ?? d.ev.now(), ...(o.readyAt !== undefined ? { readySince: o.readyAt } : {}), ...sizeFields(o), ...(o.going !== undefined ? { going: o.going } : {}) }));
  const sizeFields = (o: Occupant) => {
    const z = sizeOf(d.cfg, o.kind, o.size);
    return { size: z.name, memoryMB: o.memoryMB ?? z.vmMemoryMB, cpus: o.cpus ?? z.vmCpus };
  };
  const input = (snapshot: Snapshot, skip?: number, free: number[] = []): SchedulerInput => {
    const budget = d.budget?.();
    return { now: d.ev.now(), slots: usable(), kinds: view(budget ?? {}), slotStates: states(skip), free, snapshot, classes, timings, history: d.history(), ...(budget ? { budget } : {}) };
  };
  const turnIdleMs = (d.cfg.turnIdleMinutes ?? DEFAULT_TURN_IDLE_MINUTES) * 60_000;
  const mode = (s: Snapshot) => d.ev.mode?.(s.known ? "source" : d.slots === 1 ? jobs.kindsTurns(s.why) : jobs.kindsFollow(s.why));
  const giveWayFor = (me: number) => async (): Promise<boolean> => {
    if (me > usable()) return false;
    const snap = await d.source.read(d.ev.now());
    mode(snap);
    if (!snap.known && d.slots === 1) {
      const me1 = d.occupants().find((o) => o.slot === me);
      return !!me1 && !me1.job && me1.readyAt !== undefined && d.ev.now() - me1.readyAt >= turnIdleMs;
    }
    const mine = decide(input(snap)).find((x) => x.slot === me && x.do === "give-way");
    if (mine) {
      d.ev.why?.(me, mine.why);
      const o = d.occupants().find((x) => x.slot === me);
      if (o) o.going = d.ev.now();
    }
    return !!mine;
  };
  return async (last, served, me = 1) => {
    const news = last && seen.get(me) !== last ? last : undefined;
    if (last) seen.set(me, last);
    kinds = open(news, served);
    if (!kinds.length) return undefined;
    const snap = await d.source.read(d.ev.now());
    mode(snap);
    d.seen?.(snap);
    if (!snap.known && d.slots === 1) return turns(last, kinds);
    const mine = decide(input(snap, me, [me])).find((x) => x.slot === me);
    if (!mine || mine.do !== "start") {
      d.ev.why?.(me, mine?.why ?? jobs.kindsNothingToStart);
      return undefined;
    }
    const z = sizeOf(d.cfg, mine.kind, mine.size);
    d.claim({ slot: me, kind: mine.kind, labels: mine.labels, job: false, since: d.ev.now(), size: z.name, memoryMB: z.vmMemoryMB, cpus: z.vmCpus });
    d.ev.why?.(me, mine.why);
    return { kind: mine.kind, labels: mine.labels, size: z.name, why: mine.why, ...(mine.item ? { queuedAt: mine.item.queuedAt, className: mine.item.className } : {}), giveWay: giveWayFor(me) };
  };
}
