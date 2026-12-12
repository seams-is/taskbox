// taskbox's own health, kept by the agent from its start: how much memory and CPU it uses, the menu app's memory
// (the app-said op), the jobs that ended and how long they took, the work here now and the paired Macs by reach.
// Counters run from this process's start; gauges are read from the model when asked. Names, units and attributes
// are OpenTelemetry's (semconv 1.45: process and CI/CD metrics), in METRICS, so an OTLP exporter maps a snapshot
// one to one. Nothing here is sent anywhere unless the person sets a collector (otlp.ts): taskbox about and the report show it.
import { awakeSince, isFinal, type Item, type Model, reach, type WorkKind, WORK_KINDS } from "../engine/index.ts";
import { memoryOf, type ProcStats } from "./procstats.ts";
import type { ExportStatus } from "./otlp.ts";

// One row per metric: the snapshot field it is read from, and how OTel names it.
export const METRICS = [
  { field: "process.memory", name: "process.memory.usage", type: "gauge", unit: "By", attributes: [] },
  { field: "process.cpu", name: "process.cpu.time", type: "counter", unit: "s", attributes: ["cpu.mode"] }, // user, system
  { field: "process.uptime", name: "process.uptime", type: "gauge", unit: "s", attributes: [] },
  // kind as cicd.pipeline.name; pending (the queue), executing, finalizing as cicd.pipeline.run.state
  { field: "jobs.active", name: "cicd.pipeline.run.active", type: "gauge", unit: "{run}", attributes: ["cicd.pipeline.name", "cicd.pipeline.run.state"] },
  { field: "jobs.durations", name: "cicd.pipeline.run.duration", type: "histogram", unit: "s", attributes: ["cicd.pipeline.name"] },
  { field: "jobs.ended", name: "cicd.pipeline.run.duration", type: "count", unit: "{run}", attributes: ["cicd.pipeline.result"] }, // the histogram's count, by result
  { field: "jobs.errors", name: "cicd.pipeline.run.errors", type: "counter", unit: "{error}", attributes: ["error.type"] },
  { field: "workers", name: "cicd.worker.count", type: "gauge", unit: "{worker}", attributes: ["cicd.worker.state"] }, // available, busy, offline
] as const;

// cicd.pipeline.run.duration's bucket edges, in seconds: 1 min, 5 min, 15 min, 1 h, 6 h, 24 h. Each histogram's
// buckets are counts, not running totals, one more than the edges (OTLP's explicit buckets): the last is over 24 h.
export const BUCKETS_S = [60, 300, 900, 3600, 21600, 86400] as const;

export const RESULTS = ["success", "failure", "cancellation", "timeout", "error"] as const;
export type RunResult = (typeof RESULTS)[number];
export type RunState = "pending" | "executing" | "finalizing";
export type Histogram = { count: number; sum: number; buckets: number[] };

// What Taskbox.app last said of itself (the app-said op), and when this Mac heard it.
export type AppSaid = { at: number; pid: number; uptime: number; footprint: number };
// The app tells every 60 s while it is open: older than this, it is closed (or stuck), and isn't shown.
export const APP_STALE_MS = 3 * 60_000;

export interface Snapshot {
  at: number;
  start: number; // the process's start: where every counter starts (OTLP's startTimeUnixNano)
  process: { pid: number; uptime: number; memory: number; cpu: { user: number; system: number } };
  app?: { at: number; pid: number; uptime: number; memory: number };
  jobs: {
    active: Partial<Record<WorkKind, Record<RunState, number>>>;
    ended: Partial<Record<RunResult, number>>;
    durations: Partial<Record<WorkKind, Histogram>>;
    errors: Record<string, number>;
  };
  workers: { available: number; busy: number; offline: number };
  export?: ExportStatus; // the OTLP export's last result, while one is set (otlp.ts)
}

// Past this, the engine or the app warns (check taskbox-memory): about 75 MB holds 5,000 items today.
export const MEMORY_WARN_BYTES = 1024 ** 3;
// A running job that wrote nothing and moved no step for this long of the Mac's awake time is stuck (check job-stuck).
export const STUCK_MS = 60 * 60_000;

// A reason taskbox gives in words (computed.ts REASONS), kept as error.type; any other is OTel's _OTHER, so a
// job's own words never become an attribute.
const WORDS = ["interrupted", "timed-out", "prestart", "disk", "memory", "lost: vm", "lost: runner", "lost: process", "lost: server", "lost: tunnel"];
const errorType = (reason: string) => {
  const word = reason.split("; ")[0]!;
  return WORDS.includes(word) || /^exit \d{1,3}$/.test(word) ? word : "_OTHER";
};

// How an item ended, in OTel's words. A job's exit status is its result: Done with a non-zero exit is a failure.
export function resultOf(it: Pick<Item, "state" | "reason">): { result: RunResult; error?: string } {
  const r = it.reason ?? "";
  if (it.state === "cancelled" || it.state === "denied") return { result: "cancellation" };
  if (it.state === "done") return /^exit [1-9]\d{0,2}$/.test(r) ? { result: "failure", error: r } : { result: "success" };
  if (r === "timed-out") return { result: "timeout", error: r };
  return { result: "error", error: errorType(r) };
}

const STATE_OF: Partial<Record<Item["state"], RunState>> = { asking: "pending", waiting: "pending", starting: "executing", running: "executing", ending: "finalizing" };

export class Recorder {
  private ended: Partial<Record<RunResult, number>> = {};
  private durations: Partial<Record<WorkKind, Histogram>> = {};
  private errors: Record<string, number> = {};
  app?: AppSaid;

  constructor(
    readonly start: number,
    private stats: () => ProcStats,
  ) {}

  // An item reached a final state at now: counted once, by the agent as it applies the step that ended it.
  end(it: Item, now: number): void {
    if (!isFinal(it.state)) return;
    const { result, error } = resultOf(it);
    this.ended[result] = (this.ended[result] ?? 0) + 1;
    if (error) this.errors[error] = (this.errors[error] ?? 0) + 1;
    const s = Math.max(0, now - it.queuedAt) / 1000;
    const h = (this.durations[it.kind] ??= { count: 0, sum: 0, buckets: new Array(BUCKETS_S.length + 1).fill(0) });
    h.count++;
    h.sum += s;
    const i = BUCKETS_S.findIndex((edge) => s <= edge);
    h.buckets[i < 0 ? BUCKETS_S.length : i]!++;
  }

  // The app's last word, while it is fresh.
  appNow(now: number): AppSaid | undefined {
    return this.app && now - this.app.at <= APP_STALE_MS ? this.app : undefined;
  }

  snapshot(m: Model, now: number, pid = process.pid): Snapshot {
    const p = this.stats();
    const active: Snapshot["jobs"]["active"] = {};
    for (const it of Object.values(m.items)) {
      const st = STATE_OF[it.state];
      if (st) (active[it.kind] ??= { pending: 0, executing: 0, finalizing: 0 })[st]++;
    }
    const workers = { available: 0, busy: 0, offline: 0 };
    for (const peer of Object.values(m.peers)) {
      const r = reach(peer, m.facts, now);
      if (!r) continue;
      const read = peer.read?.status;
      if ((r === "fresh" || r === "stale") && read && !read.stopped) workers[read.capacity === "idle" ? "available" : "busy"]++;
      else workers.offline++;
    }
    const app = this.appNow(now);
    return {
      at: now,
      start: this.start,
      process: { pid, uptime: p.uptime, memory: memoryOf(p), cpu: p.cpu },
      ...(app ? { app: { at: app.at, pid: app.pid, uptime: app.uptime, memory: app.footprint } } : {}),
      jobs: { active: sortKinds(active), ended: { ...this.ended }, durations: structuredClone(sortKinds(this.durations)), errors: { ...this.errors } },
      workers,
    };
  }

  // Over MEMORY_WARN_BYTES: the engine's own footprint, or the app's while it is fresh.
  memoryHigh(now: number): boolean {
    const app = this.appNow(now);
    return memoryOf(this.stats()) > MEMORY_WARN_BYTES || (!!app && app.footprint > MEMORY_WARN_BYTES);
  }
}

const sortKinds = <T>(r: Partial<Record<WorkKind, T>>) => Object.fromEntries(WORK_KINDS.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) as Partial<Record<WorkKind, T>>;

// The running jobs with no new output in their log (its time, as the executor last wrote it) and no step started
// or ended for STUCK_MS of this Mac's awake time. lastOutput: the log's time, if it has one. A workspace is left
// out: it may sit quiet for days.
export function stuckJobs(m: Model, now: number, lastOutput: (id: string) => number | undefined): string[] {
  const out: string[] = [];
  for (const it of Object.values(m.items)) {
    if (it.state !== "running" || it.shape !== "job") continue;
    let last = it.since;
    for (const s of it.progress?.steps ?? []) last = Math.max(last, s.at, s.end ?? 0);
    if (awakeSince(m.facts, last, now) < STUCK_MS) continue;
    last = Math.max(last, lastOutput(it.id) ?? 0);
    if (awakeSince(m.facts, last, now) >= STUCK_MS) out.push(it.id);
  }
  return out.sort();
}
