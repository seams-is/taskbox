// What workspaces hold of the box, as the loop needs it: a small view of root's workspaces state, never the full model.
// A Whole holds slots from the top, so CI drains for it. A Light or Heavy holds memory and CPUs out of the VM budget.
import { HOLDS, type Hold, type Size, type State } from "./workspace/model.ts";

export interface WorkspaceView {
  size: Size;
  state: State;
  name: string;
  approvedAt: number | null;
  ok: string;
  hold: Hold | null;
}

// - all: the state can't be read or isn't root's, so every slot is held.
// - newer: a newer taskbox wrote it. No slot is held: the guard stops the pool's processes, and holding CI too would only stop CI.
// - stale: the guard made no pass for 3 minutes. views hold at least what the last good read held.
export interface WorkspacesNow {
  views: readonly WorkspaceView[];
  all?: { kind: "bad"; text: string };
  newer?: { kind: "newer"; text: string };
  stale?: true;
}

export const heldOf = (w: WorkspacesNow, n: number): number => (w.all ? Math.max(0, n) : held(w.views, n));

export function roomHeld(w: WorkspacesNow): { memoryMB: number; cpus: number } {
  let memoryMB = 0;
  let cpus = 0;
  for (const v of w.views) {
    if (v.size === "whole" || !HOLDS.includes(v.state)) continue;
    memoryMB += v.hold?.memoryMB ?? 0;
    cpus += v.hold?.cpus ?? 0;
  }
  return { memoryMB, cpus };
}

export function lessHeld(b: { memoryMB?: number; cpus?: number }, h: { memoryMB: number; cpus: number }): { memoryMB?: number; cpus?: number } {
  return { ...(b.memoryMB !== undefined ? { memoryMB: Math.max(0, b.memoryMB - h.memoryMB) } : {}), ...(b.cpus !== undefined ? { cpus: Math.max(0, b.cpus - h.cpus) } : {}) };
}

export type HoldKind = "workspace" | "bad" | "newer" | "stale";
export const STALE_TEXT = "the guard hasn't made a pass for 3 minutes, so the workspaces state is stale and no workspace opens";

export function holdReason(w: WorkspacesNow): { kind: HoldKind; text: string } | undefined {
  if (w.all) return w.all;
  if (w.stale) return { kind: "stale", text: STALE_TEXT };
  const first = w.views.filter((v) => v.size === "whole" && HOLDS.includes(v.state)).sort((a, b) => (a.approvedAt ?? 0) - (b.approvedAt ?? 0))[0];
  if (!first) return w.newer;
  return { kind: "workspace", text: `CI paused for ${first.name} (Whole), ${first.ok}` };
}

export function held(state: readonly WorkspaceView[], n: number): number {
  return state.some((w) => w.size === "whole" && HOLDS.includes(w.state)) ? n : 0;
}

export const isHeld = (slot: number, n: number, h: number): boolean => h > 0 && slot > n - h;

// Each slot the loop found held with no VM writes heldEmpty: true under slots. The guard reads it before a starting
// Whole goes ready, beside its own count of the service account's VM processes, since two loops could write one state file.
export function heldSlotsEmpty(loop: { slots?: Record<string, { heldEmpty?: unknown }>; slotCount?: number }, h: number): boolean {
  const n = loop.slotCount ?? 1;
  for (let s = n - Math.min(h, n) + 1; s <= n; s++) if (loop.slots?.[String(s)]?.heldEmpty !== true) return false;
  return true;
}

