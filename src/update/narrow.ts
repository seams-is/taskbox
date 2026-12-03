// A rollback's settings: the recorded commit, narrowed. Every guarded key now narrower (a person or pin removed, tools off, stable channel, rule deleted) stays as it is.
// A rollback never brings back access that was taken away.
import { guardedChanges, holdBack } from "../settings/guarded.ts";
import { type InForce, readInForce, readValidated, type SettingsFiles, updateState, type Writer, writeInForce } from "../settings/inforce.ts";
import { update } from "../copy/index.ts";

type Doc = Record<string, unknown>;

export function narrowed(recorded: Doc, now: Doc): { doc: Doc; held: string[] } {
  const held = guardedChanges(now, recorded).filter((c) => !c.narrows).map((c) => c.path);
  return { doc: holdBack(recorded, now, held), held };
}

export async function rollbackSettings(f: SettingsFiles, sha: string | null, w: Writer & { now: number }): Promise<string | undefined> {
  if (sha === null) return undefined;
  const cur = readInForce(f, w.rootUid ?? 0);
  if (cur.kind === "ok" && cur.value.sha === sha) return undefined;
  const v = readValidated(f, sha, w.rootUid ?? 0);
  if (v.kind !== "ok") return update.rollbackCommitNotKept(sha.slice(0, 12));
  const now = cur.kind === "ok" ? cur.value.doc : {};
  const n = narrowed(v.value.doc, now);
  const doc: InForce = { v: 1, sha, at: w.now, held: n.held, doc: n.doc, overlayKeys: v.value.overlay ? Object.keys(v.value.overlay) : [], overlayIgnored: v.value.overlayIgnored, ...(v.value.overlayProblem ? { overlayProblem: v.value.overlayProblem } : {}), unknown: v.value.unknown };
  writeInForce(f, doc, w);
  await updateState(f, w, (s) => ({ state: { ...s, inUse: sha, waiting: undefined, deferred: undefined }, out: undefined }));
  return undefined;
}
