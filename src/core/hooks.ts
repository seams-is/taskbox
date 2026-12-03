// A beforeStart hook that throws holds the start, so a hook that can't tell never lets a VM start
// unwatched. What runnerEnded reads from the guest is the job's word, since the job had root in it.
// afterEnd may add fields to the job's line; the loop's own fields win.
import type { Config, Kind, Paths } from "../config.ts";
import type { Log } from "../log.ts";
import type { RunResult, Sys } from "../sys.ts";
import { badKey } from "./rootfile.ts";
import { guard, guard as guardText } from "../copy/index.ts";

// It runs in the job's cleanup.
export const HOOK_MS = 30_000;

// Actions read on one repo, for an hour at most. Absent, no hook reads GitHub.
export interface TokenSource {
  actionsRead(repo: string): Promise<string>;
}

export interface HookDeps {
  sys: Sys;
  cfg: Config;
  paths: Paths;
  log: Pick<Log, "write">;
  tokens?: TokenSource;
  checks?: { rootUid?: number };
}

export interface JobStart {
  slot: number;
  kind: Kind;
  vm: string;
  labels: string[];
  className?: string;
}

export interface GuestAccess {
  ip(): Promise<string>;
  exec(cmd: string[], timeoutMs: number): Promise<RunResult>;
}

export interface JobRunEnd extends JobStart {
  guest: GuestAccess;
}

export interface JobEnd extends JobStart {
  outcome: string;
  vmDeleted: boolean;
  record?: Record<string, unknown>;
}

export interface JobRunning extends JobStart {
  at: number;
  name: string;
  guest?: GuestAccess;
}

export interface JobHook {
  name: string;
  beforeStart?(d: HookDeps, j: JobStart): Promise<{ hold: string } | undefined>;
  jobStarted?(d: HookDeps, j: JobRunning): Promise<void>;
  runnerEnded?(d: HookDeps, j: JobRunEnd): Promise<void>;
  afterEnd?(d: HookDeps, j: JobEnd): Promise<Record<string, unknown> | undefined>;
}

export interface PlacedHook extends JobHook {
  order: number;
}

export async function beforeStart(hooks: readonly JobHook[], d: HookDeps, j: JobStart): Promise<string | undefined> {
  for (const h of hooks) {
    if (!h.beforeStart) continue;
    try {
      const r = await h.beforeStart(d, j);
      if (r) return guard.hookHolds(h.name, r.hold.replace(/[^\x20-\x7e]/g, " ").slice(0, 160));
    } catch (e) {
      return guard.hookCantCheck(h.name, String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120));
    }
  }
  return undefined;
}

// Nothing waits for them, and nothing they throw reaches the loop.
export function jobStarted(hooks: readonly JobHook[], d: HookDeps, j: JobRunning): void {
  for (const h of hooks) {
    if (!h.jobStarted) continue;
    void Promise.resolve()
      .then(() => h.jobStarted!(d, j))
      .catch((e) => d.log.write(guard.hookStartLog(j.slot, h.name, String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120))));
  }
}

// Nothing they throw reaches the loop.
export async function runnerEnded(hooks: readonly JobHook[], d: HookDeps, j: JobRunEnd): Promise<void> {
  for (const h of hooks) {
    if (!h.runnerEnded) continue;
    try {
      let cancel = () => {};
      const limit = new Promise<never>((_, no) => (cancel = d.sys.after(HOOK_MS, () => no(new Error(guard.hookNoAnswer(HOOK_MS / 1000))))));
      await Promise.race([h.runnerEnded(d, j), limit]).finally(() => cancel());
    } catch (e) {
      d.log.write(guard.hookRunnerEndLog(j.slot, h.name, String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120)));
    }
  }
}

// A later hook's field never goes over an earlier's.
export async function afterEnd(hooks: readonly JobHook[], d: HookDeps, j: JobEnd): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const h of hooks) {
    if (!h.afterEnd) continue;
    try {
      let cancel = () => {};
      const limit = new Promise<never>((_, no) => (cancel = d.sys.after(HOOK_MS, () => no(new Error(guardText.hookNoAnswer(HOOK_MS / 1000))))));
      const r = await Promise.race([h.afterEnd(d, j), limit]).finally(() => cancel());
      for (const [k, v] of Object.entries(r ?? {})) if (!badKey(k) && !Object.hasOwn(out, k)) out[k] = v;
    } catch (e) {
      d.log.write(guard.hookAfterJobLog(j.slot, h.name, String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120)));
    }
  }
  return out;
}

const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function under(mine: Record<string, unknown>, theirs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(theirs)) if (!badKey(k)) out[k] = v;
  for (const [k, v] of Object.entries(mine)) if (v !== undefined || !Object.hasOwn(out, k)) out[k] = v;
  return out;
}
export function withHookFields<T extends object>(record: T, extra: Record<string, unknown>): T {
  const out = under(record as Record<string, unknown>, extra);
  for (const [k, v] of Object.entries(record)) if (plainObject(v) && plainObject(extra[k]) && !badKey(k)) out[k] = under(v, extra[k] as Record<string, unknown>);
  return out as T;
}
