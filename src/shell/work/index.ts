// The work executors (src/shell/effects.ts): Tart VMs and host work. They share one queue (the engine's) and
// one resource guard, which re-checks room on the host right before every start.
import { availableParallelism } from "node:os";
import { freeBytes } from "../limits.ts";
import type { WorkDeps } from "./deps.ts";
import { Guard } from "./guard.ts";
import { HostExecutor } from "./host.ts";
import { HostWork } from "./hostwork.ts";
import type { Procs } from "./proc.ts";
import { Tart, type TartConfig } from "./tart.ts";
import { type RunnerHub, VmExecutor } from "./vm.ts";

export { Guard } from "./guard.ts";
export { HostExecutor } from "./host.ts";
export { HostWatch, HostWork, hostClient, type HostState } from "./hostwork.ts";
export { VmExecutor, warmName, type RunnerHub } from "./vm.ts";
export { packRepo } from "./folder.ts";
export { orderOf, type WorkOrder } from "./order.ts";
export { realProcs, type Procs } from "./proc.ts";
export { Tart, type TartConfig } from "./tart.ts";
export type { WorkDeps } from "./deps.ts";

export interface WorkConfig {
  procs: Procs;
  tart: TartConfig;
  uid: number; // the box's user
  hostClient: string; // the helper's client (hostwork.ts)
  state: string; // the executors' own records
  noSecrets(): boolean;
  hub?: RunnerHub; // GitHub, when this box offers GitHub jobs
  onLine?(id: string, line: string): void;
}

export function workExecutors(c: WorkConfig): { vm: VmExecutor; host: HostExecutor; guard: Guard } {
  const tart = new Tart(c.procs, c.tart);
  const guard = new Guard({ procs: c.procs, tart, uid: c.uid });
  const d: WorkDeps = { procs: c.procs, guard, tart, host: new HostWork(c.procs, c.hostClient), state: c.state, noSecrets: c.noSecrets, ...(c.onLine ? { onLine: c.onLine } : {}), cores: availableParallelism(), freeBytes: () => freeBytes(c.tart.tartHome ?? c.tart.home) };
  return { vm: new VmExecutor(d, c.hub), host: new HostExecutor(d), guard };
}
