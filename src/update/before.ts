// How the box was before an update or rollback drained it, kept on disk: the op's child can start again after the swap,
// and the rollback watcher can go back without it, so every way back reads this to put the box back as it was.
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { changeControl, type ControlDeps, readControl, REASON_MAX } from "../availability.ts";
import { isId } from "../core/ids.ts";
import type { RootState } from "../core/paths.ts";
import { isObj, plain, readOwnedJson, writeOwnedText, type WriteRules } from "../core/rootfile.ts";
import { update } from "../copy/index.ts";

export interface Before {
  v: 1;
  op: string;
  type: "update" | "rollback";
  availability: "active" | "paused";
  reason?: string;
}

export const beforeFile = (s: Pick<RootState, "dir">) => join(s.dir, "update", "before.json");

const parse = (v: unknown): Before | string => {
  if (!isObj(v) || v.v !== 1 || !isId("op", v.op) || (v.type !== "update" && v.type !== "rollback") || (v.availability !== "active" && v.availability !== "paused")) return update.beforeUnreadable;
  if (v.reason !== undefined && !plain(v.reason, REASON_MAX)) return update.beforeUnreadable;
  return v as unknown as Before;
};

export function readBefore(s: Pick<RootState, "dir">, rootUid: number): Before | undefined {
  const r = readOwnedJson(beforeFile(s), { owner: rootUid, max: 1024 }, parse);
  return r.kind === "ok" ? r.value : undefined;
}

export function writeBefore(s: Pick<RootState, "dir">, b: Before, w: Pick<WriteRules, "chown"> & { rootUid: number }): void {
  mkdirSync(dirname(beforeFile(s)), { recursive: true, mode: 0o755 });
  writeOwnedText(beforeFile(s), `${JSON.stringify(b)}\n`, { mode: 0o644, owner: w.rootUid, ...(w.chown ? { chown: w.chown } : {}) });
}

// Puts the box back only while control.json still says what this op made it: drained or draining, by this op.
// Anything an admin or the controller set since stands. Says what it did, or undefined when there was nothing to do.
export async function restoreAvailability(d: ControlDeps & { state: Pick<RootState, "control" | "ops" | "dir"> }, op: { id: string; type: "update" | "rollback" }): Promise<string | undefined> {
  const actor = `${op.type} ${op.id}`;
  const c = readControl(d.state.control, d.rootUid);
  const ours = c.kind === "ok" && c.value.actor === actor && (c.value.availability === "drained" || c.value.availability === "draining");
  const b = readBefore(d.state, d.rootUid);
  const mine = b && b.op === op.id ? b : undefined;
  if (!ours) {
    if (mine) rmSync(beforeFile(d.state), { force: true });
    return undefined;
  }
  if (!mine) return update.beforeMissing(actor);
  const r = await changeControl(d, { kind: "resume", actor });
  if (!r.ok) return update.logNotResumed(r.said);
  if (mine.availability === "paused") {
    const p = await changeControl(d, { kind: "pause", actor, reason: mine.reason ?? update.reasonPausedBefore });
    if (!p.ok) return update.logNotPausedAgain(p.said);
  }
  rmSync(beforeFile(d.state), { force: true });
  return mine.availability === "paused" ? update.beforePausedAgain : update.beforeActiveAgain;
}
