// The job source's failed reads in a row, counted once per read however many slots ask. At away.sourceFailures in a row, status says the box is choosing
// without the source, check --away's "Job source" row fails, and job.source-failing is written once; a read that sees the queue clears it. Kept in the loop's state.
import type { Snapshot, SourceKind } from "./source.ts";
import { hhmm } from "./clock.ts";
import { jobs } from "./copy/index.ts";

export interface SourceCount {
  sourceReadAt?: number;
  sourceFailures?: number;
  sourceFailingSince?: number;
  sourceWhy?: string;
  sourceKind?: SourceKind;
  sourceRetryAt?: number;
}

export function sourceStep(was: SourceCount, snap: Snapshot, threshold: number): { patch: SourceCount; failing: boolean } | undefined {
  if (snap.known) return was.sourceFailures ? { patch: { sourceReadAt: undefined, sourceFailures: undefined, sourceFailingSince: undefined, sourceWhy: undefined, sourceKind: undefined, sourceRetryAt: undefined }, failing: false } : undefined;
  if (was.sourceReadAt === snap.at) return undefined;
  const n = (was.sourceFailures ?? 0) + 1;
  const failing = n >= threshold && was.sourceFailingSince === undefined;
  return { patch: { sourceReadAt: snap.at, sourceFailures: n, sourceWhy: snap.why.replace(/[^\x20-\x7e]/g, "").slice(0, 120), sourceKind: snap.kind, sourceRetryAt: snap.kind === "rate" && snap.waitMs ? snap.at + snap.waitMs : undefined, ...(failing ? { sourceFailingSince: snap.at } : {}) }, failing };
}

export function sourceWords(c: SourceCount): string | undefined {
  if (c.sourceFailingSince === undefined) return undefined;
  return jobs.sourceChoosingWithout(hhmm(c.sourceFailingSince), c.sourceWhy ?? jobs.sourceNoReason);
}

export function sourceNext(c: SourceCount): string {
  switch (c.sourceKind) {
    case "rate":
      return jobs.sourceNextRate(c.sourceRetryAt ? jobs.sourceNextRateAt(hhmm(c.sourceRetryAt)) : jobs.sourceNextRateSoon);
    case "key":
    case "gone":
    case "refused":
      return jobs.sourceNextApp;
    case "clock":
      return jobs.sourceNextClock;
    default:
      return jobs.sourceNextOther;
  }
}
