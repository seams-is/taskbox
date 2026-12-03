// An update or rollback begun in the guard, the one writer of root's ops, from an admin's spool, a signed request or auto-update; one op at a time, never beside a stop, remove or settings apply.
import { bootId } from "../core/boot.ts";
import { CHILD_BUN, runChild } from "../core/child.ts";
import type { Answer, HandlerCtx } from "../core/dispatch.ts";
import { begin, listOps, writeOp } from "../core/ops.ts";
import { plain } from "../core/rootfile.ts";
import type { Json } from "../core/statement.ts";
import { duration } from "../command.ts";
import { rollbackWatchState } from "../hop.ts";
import { opType } from "../optypes/index.ts";
import { parseVersion } from "../release.ts";
import { trustWaiting } from "../trust.ts";
import { update } from "../copy/index.ts";

export const UPDATE_KINDS = ["update", "rollback"] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];
export const CHILD_FILE = "/opt/taskbox/app/src/update/child.ts";
export const UPDATE_EVENTS = ["update."];

const TAKES: Record<UpdateKind, readonly string[]> = { update: ["to", "repair", "force", "timeout", "auto"], rollback: ["to", "force", "timeout"] };

export function updateArgsProblem(kind: UpdateKind, args: Record<string, unknown>, o: { auto?: boolean } = {}): string | undefined {
  for (const k of Object.keys(args)) if (!TAKES[kind].includes(k)) return update.startTakes(kind, TAKES[kind].filter((t) => t !== "auto").map((t) => `--${t}`).join(", "));
  if (args.to !== undefined && (typeof args.to !== "string" || !parseVersion(args.to))) return update.startToVersion;
  for (const f of ["repair", "force"]) if (args[f] !== undefined && args[f] !== true) return update.startNoValue(f);
  if (args.timeout !== undefined && (typeof args.timeout !== "string" || !plain(args.timeout, 12) || duration(args.timeout) === undefined)) return update.startTimeoutDuration;
  if (args.force === true && args.timeout === undefined) return update.startForceNeedsTimeout;
  if (args.auto !== undefined && (args.auto !== true || !o.auto)) return update.startAutoIsOwn;
  if (args.repair === true && args.to !== undefined) return update.startRepairNoTo;
  return undefined;
}

export function stillProving(p: Parameters<typeof rollbackWatchState>[0]): string | undefined {
  const w = rollbackWatchState(p);
  return w.kind !== "gone" && !(w.kind === "read" && w.w.proved === true) ? update.startStillProving : undefined;
}

// signed: a request the controller signed. A signed rollback sets no hold, so one swapped statement can't
// keep a box below a fix until the next release; an admin's rollback at the box does.
export async function startUpdateOp(c: HandlerCtx, kind: UpdateKind, args: Record<string, unknown>, actor: string, o: { auto?: boolean; signed?: boolean } = {}): Promise<Answer> {
  const bad = updateArgsProblem(kind, args, o);
  if (bad) return { ok: false, code: "usage", said: `${bad[0]!.toUpperCase()}${bad.slice(1)}.` };
  // A fresh box takes no update until an admin at its screen checked the release keys (trust.ts).
  const trust = kind === "update" ? trustWaiting(c.p, c.rootUid) : undefined;
  if (trust) return { ok: false, code: "busy", said: update.startNoUpdateYet(trust) };
  // The proof needs the loop's beat, and the loop runs only in the service's login session.
  if (kind === "update") {
    const { serviceAway, updateAwayLine } = await import("../checks.ts");
    if (await serviceAway(c.sys, c.p.service)) return { ok: false, code: "busy", said: updateAwayLine(c.p.service) };
  }
  const proving = stillProving(c.p);
  if (proving) return { ok: false, code: "busy", said: proving };
  const ops = { dir: c.state.ops, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) };
  const params: Record<string, Json> = {};
  for (const k of TAKES[kind]) if (args[k] !== undefined) params[k] = (k === "to" ? String(args[k]).replace(/^v/, "") : args[k]) as Json;
  if (kind === "rollback" && o.signed) params.signed = true;
  const b = begin(listOps(ops).ops, opType(kind), { subject: "box", params, actor }, c.now);
  if (b.kind === "busy") return { ok: false, code: "busy", said: b.why, op: b.op.id };
  if (b.kind === "attach") return { ok: true, said: update.startRunningAlready(kind, b.op.id), op: b.op.id };
  writeOp(ops, b.op);
  const boot = await bootId(c.sys);
  if (!boot) return { ok: false, code: "failed", said: update.startNoBootId, op: b.op.id };
  const ran = await runChild({ sys: c.sys, ops, events: c.events, log: c.log, boot }, b.op, CHILD_BUN, [CHILD_FILE], { events: UPDATE_EVENTS }).catch((e: Error) => e);
  if (ran instanceof Error) return { ok: false, code: "failed", said: update.startCouldntStart(kind, ran.message.slice(0, 160)), op: b.op.id };
  if (ran.state !== "running") return { ok: false, code: "failed", said: update.startCouldntStartWhy(kind, ran.why ?? update.startLaunchdNoJob), op: b.op.id };
  const what = kind === "update" ? (params.to ? update.startToRelease(String(params.to)) : params.repair ? update.startAgainRepair : update.startNewest) : params.to ? update.startBackTo(String(params.to)) : update.startBackBefore;
  return { ok: true, said: update.startBoxGoes(kind === "update" ? update.startUpdates : update.startGoes, what, b.op.id), op: b.op.id };
}
