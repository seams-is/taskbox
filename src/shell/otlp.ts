// OTLP export (telemetry.md §7): taskbox's health and log, sent as OTLP/HTTP JSON to a collector the person set
// (settings.export, off by default), never anywhere else. No OTel dependency (§1): the encoders below are plain
// functions of a snapshot and the log's lines, and the sender is fetch on the agent's clock.
// The wire, from the spec (https://opentelemetry.io/docs/specs/otlp/#otlphttp): POST {endpoint}/v1/metrics and
// /v1/logs, Content-Type application/json; keys lowerCamelCase, enums as integers, 64-bit ints and *UnixNano as
// decimal strings. 200 is taken, a partialSuccess too and never retried; only 408, 429, 502, 503 and 504 are
// retried, after Retry-After when given, else an exponential backoff with jitter; 400 and every other code never.
// The exporter's timeout (https://opentelemetry.io/docs/specs/otel/protocol/exporter/): 10 s for a whole batch,
// its retries and the waits between them included.
import { readLog } from "./diagnose.ts";
import { scrub } from "./secrets.ts";
import type { Clock } from "./clock.ts";
import { BUCKETS_S, type Snapshot } from "./telemetry.ts";
import { say } from "../copy/copy.ts";

// Who sent it: OTel's resource attributes. The app is a second resource, as it is a second process.
export interface ResourceInfo {
  version: string; // service.version
  instance: string; // service.instance.id: a random UUID kept in the shell record
  host: string; // host.name
  os: string; // os.type: darwin, linux
}

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
type KeyValue = { key: string; value: AnyValue };

const nanos = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
const str = (key: string, v: string): KeyValue => ({ key, value: { stringValue: v } });
const attrs = (r: Record<string, string>): KeyValue[] => Object.entries(r).map(([k, v]) => str(k, v));
const SCOPE = { name: "taskbox" };
// OTLP's AggregationTemporality: CUMULATIVE. Every counter here runs from the process's start.
const CUMULATIVE = 2;

const resource = (r: ResourceInfo, name: "taskbox" | "taskbox-app", pid: number) => ({
  attributes: [str("service.name", name), str("service.version", r.version), str("service.instance.id", r.instance), str("host.name", r.host), str("os.type", r.os), { key: "process.pid", value: { intValue: String(pid) } }],
});

type Point = { attributes?: KeyValue[]; timeUnixNano: string; startTimeUnixNano?: string } & ({ asInt: string } | { asDouble: number });
const point = (time: number, v: number, a: Record<string, string> = {}, start?: number): Point => ({
  ...(Object.keys(a).length ? { attributes: attrs(a) } : {}),
  ...(start !== undefined ? { startTimeUnixNano: nanos(start) } : {}),
  timeUnixNano: nanos(time),
  ...(Number.isInteger(v) ? { asInt: String(v) } : { asDouble: v }),
});
const gauge = (name: string, unit: string, dataPoints: Point[]) => ({ name, unit, gauge: { dataPoints } });
const counter = (name: string, unit: string, dataPoints: Point[]) => ({ name, unit, sum: { aggregationTemporality: CUMULATIVE, isMonotonic: true, dataPoints } });

// A snapshot as one ExportMetricsServiceRequest, in METRICS' names (telemetry.ts): the engine, and the app while
// its figures are fresh (the snapshot leaves them out once stale). A metric with no points is left out.
// Not sent: jobs.ended, how jobs ended by result: the recorder keeps durations by kind only, and a second set of
// histogram points by result would count each job twice.
export function metricsBody(s: Snapshot, r: ResourceInfo): object {
  const t = s.at;
  const p = s.process;
  const active: Point[] = [];
  for (const [kind, by] of Object.entries(s.jobs.active)) for (const [state, n] of Object.entries(by ?? {})) active.push(point(t, n, { "cicd.pipeline.name": kind, "cicd.pipeline.run.state": state }));
  const durations = Object.entries(s.jobs.durations).map(([kind, h]) => ({
    attributes: attrs({ "cicd.pipeline.name": kind }),
    startTimeUnixNano: nanos(s.start),
    timeUnixNano: nanos(t),
    count: String(h!.count),
    sum: h!.sum,
    bucketCounts: h!.buckets.map(String),
    explicitBounds: [...BUCKETS_S],
  }));
  const errors = Object.entries(s.jobs.errors).map(([type, n]) => point(t, n, { "error.type": type }, s.start));
  const workers = Object.entries(s.workers).map(([state, n]) => point(t, n, { "cicd.worker.state": state }));
  const engine = [
    gauge("process.memory.usage", "By", [point(t, Math.round(p.memory))]),
    counter("process.cpu.time", "s", [point(t, p.cpu.user, { "cpu.mode": "user" }, s.start), point(t, p.cpu.system, { "cpu.mode": "system" }, s.start)]),
    gauge("process.uptime", "s", [point(t, p.uptime)]),
    ...(active.length ? [gauge("cicd.pipeline.run.active", "{run}", active)] : []),
    ...(durations.length ? [{ name: "cicd.pipeline.run.duration", unit: "s", histogram: { aggregationTemporality: CUMULATIVE, dataPoints: durations } }] : []),
    ...(errors.length ? [counter("cicd.pipeline.run.errors", "{error}", errors)] : []),
    gauge("cicd.worker.count", "{worker}", workers),
  ];
  const app = s.app && [gauge("process.memory.usage", "By", [point(s.app.at, Math.round(s.app.memory))]), gauge("process.uptime", "s", [point(s.app.at, s.app.uptime)])];
  return {
    resourceMetrics: [
      { resource: resource(r, "taskbox", p.pid), scopeMetrics: [{ scope: SCOPE, metrics: engine }] },
      ...(app ? [{ resource: resource(r, "taskbox-app", s.app!.pid), scopeMetrics: [{ scope: SCOPE, metrics: app }] }] : []),
    ],
  };
}

// One line of agent.log, in either form: JSON lines ({"time","level","msg",…attrs}: telemetry.md §5) or the text
// lines before them ("ISO msg"). Anything else is the rest of the line before it (undefined).
export type Level = "info" | "warn" | "error" | "bug";
export interface LogLine {
  time: number;
  level: Level;
  msg: string;
  attrs: Record<string, unknown>;
}
const LEVELS: readonly string[] = ["info", "warn", "error", "bug"];
export function parseLogLine(line: string): LogLine | undefined {
  if (line.startsWith("{")) {
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      const time = typeof o.time === "string" ? Date.parse(o.time) : NaN;
      if (o && typeof o === "object" && !Number.isNaN(time) && typeof o.msg === "string") {
        const { time: _t, level, msg, ...rest } = o;
        return { time, level: (LEVELS.includes(String(level)) ? level : "info") as Level, msg, attrs: rest };
      }
    } catch {}
  }
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/s.exec(line);
  return m ? { time: Date.parse(m[1]!), level: "info", msg: m[2]!, attrs: {} } : undefined;
}

// Whole lines of the log's text as records: a line that doesn't start one goes with the one before.
export function logLines(text: string): LogLine[] {
  const out: LogLine[] = [];
  for (const l of text.split("\n")) {
    if (!l) continue;
    const r = parseLogLine(l);
    if (r) out.push(r);
    else if (out.length) out[out.length - 1]!.msg += `\n${l}`;
  }
  return out;
}

// OTel's SeverityNumber: INFO 9, WARN 13, ERROR 17. A bug in taskbox is an error, named as its own.
const SEVERITY: Record<Level, [number, string]> = { info: [9, "INFO"], warn: [13, "WARN"], error: [17, "ERROR"], bug: [17, "BUG"] };

const anyValue = (v: unknown, clean: (t: string) => string): AnyValue =>
  typeof v === "boolean" ? { boolValue: v } : typeof v === "number" ? (Number.isSafeInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: clean(typeof v === "string" ? v : JSON.stringify(v) ?? "") };

// Log lines as one ExportLogsServiceRequest. Every body, key and value goes through scrub, with the secrets
// known now, as the line leaves the Mac (telemetry.md §5).
export function logsBody(lines: LogLine[], r: ResourceInfo, pid: number, known: Iterable<string> = []): object {
  const k = [...known];
  const clean = (t: string) => scrub(t, k);
  return {
    resourceLogs: [
      {
        resource: resource(r, "taskbox", pid),
        scopeLogs: [
          {
            scope: SCOPE,
            logRecords: lines.map((l) => ({
              timeUnixNano: nanos(l.time),
              severityNumber: SEVERITY[l.level][0],
              severityText: SEVERITY[l.level][1],
              body: { stringValue: clean(l.msg) },
              ...(Object.keys(l.attrs).length ? { attributes: Object.entries(l.attrs).map(([key, v]) => ({ key: clean(key), value: anyValue(v, clean) })) } : {}),
            })),
          },
        ],
      },
    ],
  };
}

// The sender's last result, for taskbox about and the telemetry snapshot. ok: when a batch last went;
// failed: the last that didn't, and why; failures: batches not taken since export started (refused, or retried
// out of time); dropped: batches let go, oldest first, while the buffer was full.
export interface ExportStatus {
  endpoint: string;
  since: number;
  ok?: number;
  failed?: { at: number; why: string };
  failures: number;
  dropped: number;
}

export const EXPORT_EVERY_MS = 60_000;
export const EXPORT_TIMEOUT_MS = 10_000;
// At most this many batches wait for the collector (half an hour of metrics with their logs); past it the oldest go.
export const BUFFER_MAX = 64;
// At most this many log records a batch, and this many reads of the log (64 KB each) a minute.
export const LOG_BATCH_MAX = 1000;
const LOG_READS = 8;
const BACKOFF_MS = 1000;
const BACKOFF_MAX_MS = 5 * 60_000;
const RETRY_AFTER_MAX_MS = 15 * 60_000;
const RETRYABLE = new Set([408, 429, 502, 503, 504]);
const ANSWER_MAX = 64 * 1024; // the most of a collector's answer read
const WHY_MAX = 200;

type Batch = { path: "v1/metrics" | "v1/logs"; body: string };
export type PostFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: "error" }) => Promise<Response>;

export interface ExporterDeps {
  clock: Clock;
  endpoint(): string | undefined; // the setting, read at each tick: unset is off
  snapshot(): Snapshot;
  resource(): ResourceInfo;
  logFile: string;
  known(): Iterable<string>; // the live secrets scrub cuts out besides its patterns
  fetch?: PostFetch;
  random?: () => number;
}

// {endpoint}/v1/metrics: the base URL with one slash, then the signal's path (exporter spec).
export const signalUrl = (endpoint: string, path: string) => `${endpoint.replace(/\/+$/, "")}/${path}`;

// Once a minute, while an endpoint is set: the snapshot as metrics, and the log's new lines, into a bounded buffer
// sent in order. It runs beside the agent's turns and never holds one: a tick still sending is left to finish.
export class Exporter {
  status?: ExportStatus;
  private queue: Batch[] = [];
  private offset = 0;
  private sending = false;
  private notBefore = 0;
  private tries = 0; // failed sends in a row: the backoff's exponent
  private startEnd?: number; // the log's end as this process started: its first tick sends from there

  constructor(private d: ExporterDeps) {}

  // every: the timer it runs on, the agent's one (clock.ts Ticker) or the clock's own.
  start(every: Clock["every"] = (ms, f) => this.d.clock.every(ms, f)): () => void {
    this.startEnd = readLog(this.d.logFile, { lines: 0 }).end;
    return every(EXPORT_EVERY_MS, () => void this.tick().catch((e) => this.failed(say("export.bug", { why: (e as Error).message }))));
  }

  private get now() {
    return this.d.clock.now();
  }

  // Off: nothing kept. Turned on, or to another collector: started again, from the log's end now (on at this
  // process's start: from the log's end then).
  async tick(): Promise<void> {
    const first = this.startEnd;
    this.startEnd = undefined;
    const ep = this.d.endpoint();
    if (!ep) {
      this.status = undefined;
      this.queue = [];
      return;
    }
    if (this.status?.endpoint !== ep) {
      this.status = { endpoint: ep, since: this.now, failures: 0, dropped: 0 };
      this.queue = [];
      this.offset = first ?? readLog(this.d.logFile, { lines: 0 }).end;
      this.notBefore = 0;
      this.tries = 0;
    }
    this.collect();
    await this.drain(ep);
  }

  private push(b: Batch): void {
    this.queue.push(b);
    for (; this.queue.length > BUFFER_MAX; this.status!.dropped++) this.queue.shift();
  }

  private collect(): void {
    const r = this.d.resource();
    const s = this.d.snapshot();
    this.push({ path: "v1/metrics", body: JSON.stringify(metricsBody(s, r)) });
    let lines: LogLine[] = [];
    for (let i = 0; i < LOG_READS; i++) {
      // Past the file's end (it rotated), the reader starts the new file again at 0.
      const got = readLog(this.d.logFile, { offset: this.offset });
      this.offset = got.end;
      if (!got.text) break;
      lines.push(...logLines(got.text));
    }
    while (lines.length) {
      this.push({ path: "v1/logs", body: JSON.stringify(logsBody(lines.slice(0, LOG_BATCH_MAX), r, s.process.pid, this.d.known())) });
      lines = lines.slice(LOG_BATCH_MAX);
    }
  }

  // The buffer in order, while the collector takes it; one that must wait stays first for the next tick.
  private async drain(ep: string): Promise<void> {
    if (this.sending || this.now < this.notBefore) return;
    this.sending = true;
    try {
      while (this.queue.length && this.d.endpoint() === ep && this.status?.endpoint === ep) {
        if (!(await this.send(ep, this.queue[0]!))) return;
        this.queue.shift();
      }
    } finally {
      this.sending = false;
    }
  }

  private backoff(): number {
    const ms = Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** this.tries++);
    return Math.round(ms * (0.5 + (this.d.random ?? Math.random)() / 2)); // jitter, as the spec asks
  }

  private failed(why: string): void {
    if (!this.status) return; // turned off meanwhile
    this.status.failures++;
    this.status.failed = { at: this.now, why: scrub(why, this.d.known()).slice(0, WHY_MAX) };
  }

  // One batch, retried within EXPORT_TIMEOUT_MS. True: done with it (taken, partly taken, or refused for good);
  // false: try again later, not before notBefore.
  private async send(ep: string, b: Batch): Promise<boolean> {
    const f = this.d.fetch ?? (fetch as unknown as PostFetch);
    const deadline = this.now + EXPORT_TIMEOUT_MS;
    const url = signalUrl(ep, b.path);
    for (;;) {
      const signal = this.d.clock.timeout(Math.max(1, deadline - this.now));
      let wait: number;
      let why: string;
      try {
        const res = await f(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: b.body, signal, redirect: "error" });
        const answer = await readAnswer(res, signal);
        if (res.ok) {
          this.tries = 0;
          if (this.status) this.status.ok = this.now;
          const partial = partialOf(answer);
          if (partial) this.failed(say("export.partial", { url, why: partial })); // taken in part: never retried
          return true;
        }
        why = say("export.http", { url, code: res.status, why: messageOf(answer) });
        if (!RETRYABLE.has(res.status)) {
          this.failed(say("export.refused", { why })); // never retried: the batch goes
          return true;
        }
        wait = retryAfter(res.headers.get("retry-after"), this.now) ?? this.backoff();
      } catch (e) {
        why = signal.aborted ? say("export.timeout", { url, secs: EXPORT_TIMEOUT_MS / 1000 }) : say("export.unreached", { url, why: (e as Error).message });
        wait = this.backoff();
      }
      if (this.now + wait < deadline && !signal.aborted) {
        await this.d.clock.sleep(wait);
        continue;
      }
      this.notBefore = this.now + wait;
      this.failed(say("export.later", { why, secs: Math.ceil(wait / 1000) }));
      return false;
    }
  }
}

// The collector's answer, at most ANSWER_MAX bytes of it, as text; none if it can't be read in time.
async function readAnswer(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < ANSWER_MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      n += value.length;
    }
    if (n >= ANSWER_MAX) stop();
  } catch {
    return "";
  } finally {
    signal.removeEventListener("abort", stop);
  }
  return Buffer.concat(chunks).toString("utf8").slice(0, ANSWER_MAX);
}

const json = (t: string): Record<string, unknown> | undefined => {
  try {
    const o = JSON.parse(t) as unknown;
    return o && typeof o === "object" ? (o as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
const oneLine = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, WHY_MAX);

// A partialSuccess with something rejected, in words; none when all was taken.
function partialOf(answer: string): string | undefined {
  const p = json(answer)?.partialSuccess as Record<string, unknown> | undefined;
  if (!p || typeof p !== "object") return undefined;
  const n = Number(p.rejectedDataPoints ?? p.rejectedLogRecords ?? 0);
  const msg = typeof p.errorMessage === "string" ? oneLine(p.errorMessage) : "";
  if (!n && !msg) return undefined;
  return say("export.rejected", { n, why: msg || "-" });
}

// A failure's Status message (JSON, as the request was), else the answer's first words.
const messageOf = (answer: string) => {
  const m = json(answer)?.message;
  return typeof m === "string" ? oneLine(m) : oneLine(answer) || "-";
};

// Retry-After: seconds, or an HTTP date (RFC 9110 §10.2.3); capped, so a collector can't stop export for long.
export function retryAfter(h: string | null, now: number): number | undefined {
  if (!h) return undefined;
  const t = h.trim();
  const ms = /^\d+$/.test(t) ? Number(t) * 1000 : Date.parse(t) - now;
  return Number.isFinite(ms) ? Math.min(RETRY_AFTER_MAX_MS, Math.max(0, ms)) : undefined;
}
