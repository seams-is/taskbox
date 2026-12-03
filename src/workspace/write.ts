// Written by the guard only. The workspace pass and the request handlers run beside each other, so
// every change goes through one lock in this process. A second guard exits, so this lock is enough.
import { lstatSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { syncFolder, writeOwnedText } from "../core/rootfile.ts";
import { emptyState, type WsState } from "./model.ts";
import { readStateFile } from "./read.ts";
import { type StateRead, stateText } from "./store.ts";
import { workspaces } from "../copy/index.ts";

export interface WriteDeps {
  rootUid?: number;
  chown?: (path: string, uid: number, gid: number) => void;
}

// Renamed into place and the folder flushed, so a power cut leaves the old state or the new one.
export function writeStateFile(d: WriteDeps, path: string, s: WsState): void {
  writeOwnedText(path, stateText(s), { mode: 0o644, owner: d.rootUid ?? 0, ...(d.chown ? { chown: d.chown } : {}) });
}

export function writeWithNotes(d: WriteDeps, path: string, s: WsState): WsState {
  try {
    writeStateFile(d, path, s);
    return s;
  } catch (e) {
    if (!Object.hasOwn(s, "notes")) throw e;
    const { notes: _, ...bare } = s;
    writeStateFile(d, path, bare);
    return bare;
  }
}

// Torn bytes in root's plain 644 file are the guard's own damaged write: moved aside for an admin, and
// the guard starts empty with nothing held. Anything else stays where it is, and holds.
export function moveBadState(path: string, now: number, rootUid = 0): string | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== rootUid || (st.mode & 0o7777) !== 0o644) return undefined;
    const to = `${path}.bad-${now}`;
    renameSync(path, to);
    syncFolder(dirname(path));
    return to;
  } catch {
    return undefined;
  }
}

const unwritten = new Map<string, WsState>();
let chain: Promise<unknown> = Promise.resolve();

export function locked<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = chain.then(() => fn());
  chain = run.catch(() => undefined);
  return run;
}

export function current(path: string, rootUid = 0): StateRead {
  const u = unwritten.get(path);
  return u ? { kind: "ok", state: u } : readStateFile(path, rootUid);
}

export type Changed<T> = { ok: true; value: T; state: WsState; written: boolean; unsaved?: string } | { ok: false; why: string };

// A state the guard can't use is never written over: fn doesn't run.
export function change<T>(d: WriteDeps, path: string, fn: (s: WsState) => { state?: WsState; value: T }): Promise<Changed<T>> {
  return locked(() => {
    const r = current(path, d.rootUid ?? 0);
    if (r.kind === "bad" || r.kind === "newer") return { ok: false as const, why: workspaces.stateCantUse(r.why) };
    const before = r.kind === "ok" ? r.state : emptyState();
    const out = fn(before);
    const next = out.state;
    if (!next || (next === before && r.kind === "ok")) return { ok: true as const, value: out.value, state: before, written: false };
    try {
      const w = writeWithNotes(d, path, next);
      unwritten.delete(path);
      return { ok: true as const, value: out.value, state: w, written: true };
    } catch (e) {
      // Kept in memory: nothing that reads the file sees it, and the next change starts from it.
      unwritten.set(path, next);
      return { ok: true as const, value: out.value, state: next, written: false, unsaved: workspaces.stateNotWritten(String((e as Error)?.message ?? e).slice(0, 120)) };
    }
  });
}

export const forgetUnwritten = () => unwritten.clear();
