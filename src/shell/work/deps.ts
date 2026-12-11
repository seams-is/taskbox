// What both executors are built with, and the lease they keep for each item while it runs. The shell's
// ExecutorCtx (src/shell/effects.ts) comes with each effect: the item, its payload, its folder, report, log.
import type { Item } from "../../engine/index.ts";
import { RUN_LEASE_MS } from "../../engine/index.ts";
import type { ExecutorCtx } from "../effects.ts";
import type { Guard } from "./guard.ts";
import type { WorkOrder } from "./order.ts";
import type { Procs } from "./proc.ts";
import type { Tart } from "./tart.ts";
import { say } from "../../copy/copy.ts";

export interface WorkDeps {
  procs: Procs;
  guard: Guard; // one guard for VM and host work
  tart: Tart;
  // The executors' own records: runners registered with GitHub, host commands to end after a crash.
  state: string;
  noSecrets(): boolean; // the box's own "no secrets" setting
  onLine?(id: string, line: string): void; // an item's output, live, besides its log file
  cores?: number; // the Mac's CPU cores: a VM gets at most this less two
  freeBytes?(): number | undefined; // free space where Tart keeps its images
  // Buckets on this Mac (storage/server.ts): each one's ciphertext folder, shared read-only into a job's VM when
  // the Mac that sent the job may read it (or why not), and the rclone that mounts it there, for the VM's system.
  buckets?: { folder(name: string, from: string): { folder: string } | { why: string }; rclone(os: "macos" | "linux"): Promise<{ dir: string } | { why: string }> };
}

export const BEAT_MS = 60_000;

// Renews an item's lease each minute while it lives. Past the order's ceiling it stops renewing, so the
// engine ends the item as timed out (W10) and asks for its cleanup: silence is never success.
export function keepLease(d: WorkDeps, ctx: ExecutorCtx, id: string, maxMinutes?: number): () => void {
  const until = maxMinutes ? d.procs.now() + maxMinutes * 60_000 : Infinity;
  let stop = () => {};
  const beat = () => {
    const now = d.procs.now();
    if (now >= until) return stop();
    ctx.report({ type: "item-beat", id, until: Math.min(now + RUN_LEASE_MS, until) });
  };
  stop = d.procs.every(BEAT_MS, beat);
  beat();
  return () => stop();
}

// "No secrets" holds at this end too (invariant 10): work marked so, or any work on a box set so, never
// receives a secret, and an order that carries one fails before it starts.
export function secretsProblem(d: WorkDeps, it: Item, o: WorkOrder): string | undefined {
  if (!Object.keys(o.secrets ?? {}).length && !Object.keys(o.mounts ?? {}).length) return undefined;
  if (it.noSecrets || d.noSecrets()) return say("job.no-secrets");
  return undefined;
}

// The variables a command gets: its own, its secrets where allowed, and where it runs.
export function varsOf(d: WorkDeps, it: Item, o: WorkOrder, work: string): Record<string, string> {
  return { ...(o.env ?? {}), ...(it.noSecrets || d.noSecrets() ? {} : (o.secrets ?? {})), TASKBOX_ITEM: it.id, TASKBOX_WORK: work };
}
