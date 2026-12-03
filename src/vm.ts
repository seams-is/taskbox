// The VM engine: everything taskbox asks of the program that runs its VMs. Tart is the one engine (src/tart.ts). Another, such as Lume, would implement the same interface,
// and must give the same security boundary first. Nothing but this file imports an engine.
import type { Paths, Versions } from "./config.ts";
import type { UsageProbe } from "./guest.ts";
import type { Proc, RunResult, Sys } from "./sys.ts";
import type { UsageSample } from "./usage.ts";
import type { Evaluator } from "./net/rules.ts";
import { TART_KIT } from "./tart.ts";

export { IMAGE_GONE } from "./imagegone.ts";

export interface VmInfo {
  name: string;
  image: boolean;
  sizeGB?: number;
}

export interface NetPolicy {
  block: string[];
  // The box itself is blocked both ways: the VM reaches nothing on it, and nothing on the box can open
  // a connection into the VM. DNS to the box is the one thing let through.
  isolatedFromBox: true;
  boxDns: boolean;
}

export interface VmEngine {
  list(): Promise<VmInfo[]>;
  clone(image: string, vm: string): Promise<RunResult>;
  size(vm: string, cpus: number, memoryMB: number): Promise<RunResult>;
  start(vm: string, net: NetPolicy): Proc;
  startBake(vm: string, net: NetPolicy, share: { path: string; tag: string }): Proc;
  diskPath(vm: string): string;
  exec(vm: string, cmd: string[], stdin?: string | Uint8Array, timeoutMs?: number): Promise<RunResult>; // never over SSH
  execStream(vm: string, cmd: string[], stdin: string, onLine: (l: string) => void): Proc;
  ip(vm: string): Promise<string>;
  stop(vm: string, timeoutS: number): Promise<RunResult>;
  delete(vm: string): Promise<RunResult>;
  pull(image: string, onLine: (l: string) => void): Proc;
  imageProblem(image: string): string | undefined;
  // Why the engine's network isn't as it must be once a VM is up, such as Softnet running as root.
  // halt: the box stops until someone looks; otherwise only this VM fails.
  runtimeProblem(): Promise<{ why: string; halt: boolean } | undefined>;
  netRecord(net: NetPolicy): Record<string, unknown>;
  evaluator(net: NetPolicy, vmIp?: string): Evaluator;
  usage(vm: string, probe: UsageProbe, timeoutMs: number): Promise<UsageSample | undefined>;
}

export type EngineCheck = (c: { paths: Paths }) => Promise<{ status: "OK" | "FAIL" | "SKIP"; detail: string }>;

export interface PlaceContext {
  files: Record<string, string>;
  work: string;
  next: string;
  run(cmd: string, args: string[]): Promise<void>;
  setuid(path: string): Promise<void>;
}

export interface EngineKit {
  name: EngineName;
  pins: (keyof Versions)[];
  place(c: PlaceContext): Promise<void>;
  inert(sys: Sys, prev: string): Promise<void>;
  // service: the one account besides root that may enter Softnet's folder (accounts.service).
  finish(dir: string, service: string, setuid: (path: string) => Promise<void>, run: (cmd: string, args: string[]) => Promise<void>): Promise<void>;
  // moved: Softnet left bin for its folder. closed: its folder and setuid bit, which an older updater dropped, are back.
  // run answers with the command's output.
  settle(dir: string, service: string, run: (cmd: string, args: string[]) => Promise<string | void>): Promise<false | "moved" | "closed">;
  checks: [string, EngineCheck][];
  open(sys: Sys, paths: Paths): VmEngine;
}

export const ENGINES = ["tart"] as const;
export type EngineName = (typeof ENGINES)[number];
export const DEFAULT_ENGINE: EngineName = "tart";

const KITS: Record<EngineName, EngineKit> = { tart: TART_KIT };

export function kitFor(name: EngineName | undefined): EngineKit {
  return KITS[name ?? DEFAULT_ENGINE];
}

export function engineFor(name: EngineName | undefined, sys: Sys, paths: Paths): VmEngine {
  return kitFor(name).open(sys, paths);
}
