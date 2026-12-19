// What an executor implements: it is handed an effect the engine asked for, does it, and reports what it
// observes back as engine facts. The shell owns the model and calls executors; an executor never steps the
// engine itself and keeps no state the engine needs. src/shell/work/ holds the Tart VM and host executors.
import type { Log } from "./diagnose.ts";
import type { Effect, Fact, Facts, Item, Service } from "../engine/index.ts";

// The effects that run work. Every other effect (network, notices, the install's own) is the shell's.
export const WORK_EFFECTS = ["start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm", "start-warm", "delete-stale-runners"] as const;
export type WorkEffectName = (typeof WORK_EFFECTS)[number];
export type WorkEffect = Extract<Effect, { do: WorkEffectName }>;

// The facts an executor may report. Anything else it sends is refused by the shell as a bug.
export const WORK_FACTS = [
  "item-up", "item-start-failed", "item-no-room", "item-finished", "item-over-limit", "item-lost", "item-beat", "item-progress", "cleaned-up", "warm-wanted", "warm-gone", "warm-took-job",
  "service-live", "service-check", "service-start-failed", "service-beat", "service-lost", "service-closed",
] as const;
export type WorkFact = Extract<Fact, { type: (typeof WORK_FACTS)[number] }>;

// What the person or agent submitted to run, beside the engine's item: the command, image and inputs.
// The shell keeps it as given (JSON, at most PAYLOAD_MAX bytes) and the executor reads and checks it.
export type Payload = Record<string, unknown>;
export const PAYLOAD_MAX = 64 * 1024;

export interface ExecutorCtx {
  now(): number;
  // The item as the model holds it now (kind, memory, shape, vm name), or undefined once it is gone.
  item(id: string): Item | undefined;
  // The service as the model holds it now (port, way out, lifetime, VM name), or undefined.
  service(id: string): Service | undefined;
  // This machine's id, and a machine's name by its id, for the words shown.
  me(): string;
  nameOf(id: string): string;
  // What to run, as submitted. A service's tunnel token is added from memory: it is never written to disk.
  payload(id: string): Payload | undefined;
  // A folder of the item's own under the shell's state, made on first use: outputs and logs go here.
  dir(id: string): string;
  // Queued into the engine in order; safe to call at any time, from any callback.
  report(fact: WorkFact): void;
  log: Log;
}

export interface Executor {
  readonly name: string;
  // The effects this executor takes. Two executors never take the same one for the same kind of work.
  readonly handles: readonly WorkEffectName[];
  // Whether this executor takes this effect: for start-item, by the item's kind ("macos" | "linux" | "host").
  takes?(effect: WorkEffect, ctx: ExecutorCtx): boolean;
  // Does the effect, or starts it and returns; reports what it sees through ctx.report. Expected failures
  // are reported as facts (item-start-failed, ...). A throw is logged as a bug and changes nothing.
  handle(effect: WorkEffect, ctx: ExecutorCtx): Promise<void>;
  // At agent start, before recovery: the item ids and warm VM names whose VM or process still runs.
  alive(ctx: ExecutorCtx): Promise<string[]>;
  // The process is ending for good (its app is gone): stops everything this executor runs, now, and reports
  // nothing, so nothing is left running from a bundle that no longer exists. The next start fails the work.
  halt?(): Promise<void>;
  // Each turn: what this executor sees on the host, such as every running VM (the person's own too).
  observe?(ctx: ExecutorCtx): Promise<Partial<Pick<Facts, "vms">>>;
  // taskbox vm list: every VM of taskbox's this executor sees or is making, clones in progress included.
  vms?(): Promise<VmSeen[]>;
}

// One of taskbox's VMs as the executor sees it: waiting for its image's download, its image being cloned,
// starting, running, being stopped, or a stopped clone. progress: how far the download is ("42% of 3.1 GB").
// pid: the clone's or the VM's process.
export interface VmSeen {
  name: string;
  state: "downloading" | "cloning" | "starting" | "running" | "stopping" | "stopped";
  progress?: string;
  pid?: number;
}
