// Light and Heavy hold their CPUs and memory out of the VM budget; Whole holds all of it.
import type { Config } from "./core.ts";
import { settings } from "../copy/index.ts";

export interface LightSize {
  cpus: number;
  memoryGB: number;
  nice: number;
  maxAtOnce?: number;
}
export interface WholeSize {
  maxAtOnce: number;
  nice: number;
}
export interface WorkspaceSettings {
  requestHours: number;
  maxRequests: number;
  progressMinutes: number;
  quietWindows: number; // this many missed reports in a row, and the guard asks it to save
  saveMinutes: number;
  approvalHours: number;
  keepDays: number;
  sizes: { light: LightSize; heavy: LightSize; whole: WholeSize };
}

export const DEFAULT_WORKSPACES: WorkspaceSettings = {
  requestHours: 24,
  maxRequests: 20,
  progressMinutes: 10,
  quietWindows: 6,
  saveMinutes: 20,
  approvalHours: 24,
  keepDays: 30,
  sizes: {
    light: { cpus: 2, memoryGB: 8, nice: 10 },
    heavy: { cpus: 6, memoryGB: 18, maxAtOnce: 1, nice: 5 },
    whole: { maxAtOnce: 1, nice: 0 },
  },
};

const BOUNDS: Record<Exclude<keyof WorkspaceSettings, "sizes">, [number, number]> = {
  requestHours: [1, 168],
  maxRequests: [1, 50],
  progressMinutes: [1, 60],
  quietWindows: [1, 24],
  saveMinutes: [1, 120],
  approvalHours: [1, 168],
  keepDays: [1, 365],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const whole = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

export function workspacesOf(cfg: Config | undefined): WorkspaceSettings {
  const w = ((cfg?.base ?? cfg)?.workspaces ?? {}) as Partial<Omit<WorkspaceSettings, "sizes">> & { sizes?: Partial<Record<"light" | "heavy" | "whole", object>> };
  const s: Partial<Record<"light" | "heavy" | "whole", object>> = w.sizes ?? {};
  return {
    ...DEFAULT_WORKSPACES,
    ...w,
    sizes: {
      light: { ...DEFAULT_WORKSPACES.sizes.light, ...(s.light ?? {}) },
      heavy: { ...DEFAULT_WORKSPACES.sizes.heavy, ...(s.heavy ?? {}) },
      whole: { ...DEFAULT_WORKSPACES.sizes.whole, ...(s.whole ?? {}) },
    },
  };
}

export function checkWorkspaces(c: Config): void {
  if (!("workspaces" in c)) return;
  const w = c.workspaces as unknown;
  if (!isObj(w)) throw new Error(settings.workspacesObject);
  for (const [k, v] of Object.entries(w)) {
    if (k === "sizes") continue;
    const b = BOUNDS[k as keyof typeof BOUNDS];
    if (!Object.hasOwn(BOUNDS, k) || !b) throw new Error(settings.workspacesNotASetting(k.replace(/[^\x20-\x7e]/g, "").slice(0, 40)));
    if (!whole(v, b[0], b[1])) throw new Error(settings.workspacesWhole(k, b[0], b[1]));
  }
  if (!("sizes" in w)) return;
  if (!isObj(w.sizes)) throw new Error(settings.workspacesSizesObject);
  for (const [name, v] of Object.entries(w.sizes)) {
    const at = settings.workspacesSizesAt(name.replace(/[^\x20-\x7e]/g, "").slice(0, 20));
    if (name !== "light" && name !== "heavy" && name !== "whole") throw new Error(settings.sizeNotASize(at));
    if (!isObj(v)) throw new Error(settings.sizeIsObject(at));
    const keys = name === "whole" ? ["maxAtOnce", "nice"] : ["cpus", "memoryGB", "nice", "maxAtOnce"];
    for (const [k, x] of Object.entries(v)) {
      if (!keys.includes(k)) throw new Error(settings.sizeNotASetting(at, k.replace(/[^\x20-\x7e]/g, "").slice(0, 20), name, keys.join(", ")));
      if (k === "cpus" && !whole(x, 1, 64)) throw new Error(settings.sizeCpus(at));
      if (k === "memoryGB" && !whole(x, 1, 512)) throw new Error(settings.sizeMemory(at));
      if (k === "nice" && !whole(x, 0, 20)) throw new Error(settings.sizeNice(at));
      if (k === "maxAtOnce" && !whole(x, 1, name === "whole" ? 1 : 8)) throw new Error(settings.workspaceSizeMaxAtOnce(at, name === "whole" ? settings.sizeMaxAtOnceWhole : settings.sizeMaxAtOnceRange));
    }
  }
  const s = workspacesOf(c).sizes;
  if (s.heavy.memoryGB < s.light.memoryGB || s.heavy.cpus < s.light.cpus) throw new Error(settings.sizeHeavyHoldsLight);
}
