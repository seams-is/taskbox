// Fails closed. Cached by the file's identity for a few seconds, since the loop asks per slot.
import { lstatSync } from "node:fs";
import type { WorkspacesNow, WorkspaceView } from "../held.ts";
import { fresh, HOLDS, type Workspace } from "./model.ts";
import { readStateFile } from "./read.ts";
import { day } from "./show.ts";
import type { StateRead } from "./store.ts";

// bad: every slot is held. newer: nothing is held, since the guard stops every pool process anyway.
// stale: the larger of the last good read and this one, so a stale read never frees a slot.
export function workspacesNow(r: StateRead, now: number, last?: WorkspacesNow): WorkspacesNow {
  if (r.kind === "missing") return { views: [] };
  if (r.kind === "bad") return { views: [], all: { kind: "bad", text: `CI is paused: the workspaces state can't be read (${r.why})` } };
  if (r.kind === "newer") return { views: [], newer: { kind: "newer", text: `the workspaces state is from a newer taskbox (version ${r.v}), so every workspace stays closed` } };
  const views = r.state.workspaces.filter((w) => HOLDS.includes(w.state) || w.state === "approved").map((w) => viewOf(w, now));
  if (fresh(r.state, now)) return { views };
  return { views: [...(last?.views ?? []), ...views], stale: true };
}

function viewOf(w: Workspace, now: number): WorkspaceView {
  const ok = w.approvedAt === null ? "approved" : `approved ${day(w.approvedAt, now)}`;
  return { size: w.size, state: w.state, name: w.name, approvedAt: w.approvedAt, ok, hold: w.hold };
}

const good = (w: WorkspacesNow) => !w.all && !w.newer && !w.stale;

export const HOLD_READ_MS = 5_000;

// Worked out at the time asked, so a state goes stale on time between reads.
export function stateHold(path: string, rootUid: number, now: () => number, o: { on?: boolean; everyMs?: number } = {}): () => WorkspacesNow {
  const everyMs = o.everyMs ?? HOLD_READ_MS;
  let read: StateRead | undefined;
  let key: string | undefined;
  let at = Number.NEGATIVE_INFINITY;
  let last: WorkspacesNow | undefined;
  return () => {
    const t = now();
    if (read === undefined || t - at >= everyMs || t < at) {
      at = t;
      const k = identity(path);
      if (k !== key || read === undefined) {
        key = k;
        read = readStateFile(path, rootUid);
      }
    }
    const w = workspacesNow(read, t, last);
    if (good(w)) last = w;
    return w.stale && o.on === false ? { views: w.views } : w;
  };
}

function identity(path: string): string {
  try {
    const st = lstatSync(path);
    return [st.ino, st.mtimeMs, st.ctimeMs, st.size, st.uid, st.mode].join(":");
  } catch (e) {
    return `none:${(e as NodeJS.ErrnoException).code ?? ""}`;
  }
}
