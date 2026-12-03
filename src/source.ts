// Job sources: what is waiting, as plain items the scheduler ranks. A source never decides priority; the classes rank (classes.ts).
import { type Config, sourceOf } from "./config.ts";
import { RATE_WAIT_MAX_MS } from "./ghfail.ts";
import { QueueError, queueWhy } from "./queue.ts";
import { jobs } from "./copy/index.ts";

export type SourceKind = "key" | "clock" | "gone" | "refused" | "rate" | "timeout" | "network" | "server";
export function failureOf(e: unknown): { kind: SourceKind; waitMs?: number } {
  if (e instanceof QueueError && e.failure) return { kind: e.failure.kind, ...(e.failure.kind === "rate" ? { waitMs: Math.min(RATE_WAIT_MAX_MS, e.failure.waitMs ?? 60_000) } : {}) };
  if (e instanceof QueueError) return { kind: "refused" };
  const name = (e as { name?: unknown } | null)?.name;
  return { kind: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
}

export interface WaitingItem {
  key: string;
  labels: string[];
  queuedAt: number;
  // trusted false: the source said nothing, so no class that needs an event matches it.
  origin: { event?: string; trusted: boolean };
  odd?: boolean;
}

export type Snapshot = { known: true; at: number; items: WaitingItem[] } | { known: false; at: number; why: string; kind?: SourceKind; waitMs?: number };

export interface JobSource {
  readonly id: string;
  read(now: number): Promise<Snapshot>;
}

export interface ItemReader {
  items(): Promise<WaitingItem[]>;
}

export class NoSource implements JobSource {
  readonly id = "none";
  constructor(private why: string = jobs.noJobSource) {}
  async read(now: number): Promise<Snapshot> {
    return { known: false, at: now, why: this.why };
  }
}

// Read at most once every pollMs, whichever slot asks, so more slots cost the source no more reads. A failed read is an answer too: unknown, with why.
export class GitHubActionsSource implements JobSource {
  readonly id = "github-actions";
  private last?: { at: number; p: Promise<Snapshot> };
  // A read still running is the answer for every ask, so two never share the reader's ETags.
  private pending = false;
  constructor(
    private reader: ItemReader,
    private pollMs: number,
  ) {}
  read(now: number): Promise<Snapshot> {
    if (this.last && (this.pending || now - this.last.at < this.pollMs)) return this.last.p;
    this.pending = true;
    const p = this.reader.items().finally(() => (this.pending = false)).then(
      (items): Snapshot => ({ known: true, at: now, items }),
      (e): Snapshot => {
        const f = failureOf(e);
        if (this.last) this.last.at = now + (f.kind === "rate" ? Math.max(this.pollMs, f.waitMs ?? 0) - this.pollMs : 3 * this.pollMs);
        return { known: false, at: now, why: queueWhy(e), ...f };
      },
    );
    this.last = { at: now, p };
    return p;
  }
}

export function sourceFor(cfg: Config, reader: ItemReader | string | undefined, pollMs: number): JobSource {
  if (sourceOf(cfg).type === "none") return new NoSource(jobs.jobSourceIsNone);
  if (reader === undefined) return new NoSource();
  if (typeof reader === "string") return new NoSource(reader);
  return new GitHubActionsSource(reader, pollMs);
}
