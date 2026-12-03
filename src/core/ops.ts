// Each op is one file with one writer, at 644 so every account can follow it. One runs at a time per
// type and subject; past its point of no return an op can't be cancelled.
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { looksSecret } from "./events.ts";
import { idOf, isId, type Rand, realRand } from "./ids.ts";
import { isObj, plain, readOwnedJson, type Read, time, writeOwnedText, type WriteRules } from "./rootfile.ts";
import { canonical, type Json } from "./statement.ts";
import type { OpDecl } from "../optypes/decl.ts";
import { guard } from "../copy/index.ts";

export const OP_V = 1;
export const STATES = ["running", "succeeded", "failed", "cancelled"] as const;
export type OpState = (typeof STATES)[number];
export const OP_MAX_BYTES = 64 * 1024;
const TYPE = /^[a-z][a-z0-9-]{0,31}$/;
const PHASE = /^[a-z][a-z0-9-]{0,31}$/;

export const BOX_EXCLUSIVE = ["update", "rollback", "remove", "stop", "settings-apply", "key-rotate-runner", "key-rotate-source", "key-rotate-tailscale", "migrate-v3"] as const;

export interface Progress {
  done?: number;
  of?: number;
  text?: string;
}

export interface Op {
  v: number;
  id: string;
  type: string;
  subject: string;
  state: OpState;
  phase: string;
  actor: string;
  params: Record<string, Json>;
  startedAt: number;
  endedAt: number | null;
  deadline: number | null;
  cancellable: boolean;
  pointOfNoReturn: string | null;
  phases: string[]; // in order, so the point of no return can be placed
  progress: Progress | null;
  result: Record<string, Json> | null;
  why?: string;
  [k: string]: unknown; // fields a newer release added are kept
}

export interface OpType {
  type: string;
  phases: string[];
  pointOfNoReturn?: string;
  cancellable?: boolean;
  exclusive?: boolean; // BOX_EXCLUSIVE's types are, whatever this says
  onBoot: (op: Op) => "resume" | "fail" | "cancel";
}

export const isExclusive = (t: Pick<OpType, "type" | "exclusive">) => t.exclusive === true || (BOX_EXCLUSIVE as readonly string[]).includes(t.type);

export function opProblem(v: unknown): string | undefined {
  if (!isObj(v)) return guard.opNotObject;
  if (!Number.isSafeInteger(v.v) || (v.v as number) < 1) return guard.opVersionBad;
  if ((v.v as number) > OP_V) return guard.opVersionNewer(v.v);
  if (!isId("op", v.id)) return guard.opRecordIdBad;
  if (typeof v.type !== "string" || !TYPE.test(v.type)) return guard.opTypeBad;
  if (!plain(v.subject, 80)) return guard.eventSubjectBad;
  if (!(STATES as readonly unknown[]).includes(v.state)) return guard.opStateBad;
  if (typeof v.phase !== "string" || !PHASE.test(v.phase)) return guard.opPhaseBad;
  if (!plain(v.actor, 120)) return guard.eventActorBad;
  if (!isObj(v.params)) return guard.opParamsBad;
  if (!time(v.startedAt) || !(v.endedAt === null || time(v.endedAt)) || !(v.deadline === null || time(v.deadline))) return guard.opTimesBad;
  if (typeof v.cancellable !== "boolean") return guard.opCancellableBad;
  if (!(v.pointOfNoReturn === null || (typeof v.pointOfNoReturn === "string" && PHASE.test(v.pointOfNoReturn)))) return guard.opPointBad;
  if (!Array.isArray(v.phases) || v.phases.length > 30 || !v.phases.every((p) => typeof p === "string" && PHASE.test(p))) return guard.opPhasesBad;
  if (v.progress !== null && !(isObj(v.progress) && (v.progress.text === undefined || plain(v.progress.text, 120)))) return guard.opProgressBad;
  if (v.result !== null && !isObj(v.result)) return guard.opResultBad;
  if (v.why !== undefined && !plain(v.why, 240)) return guard.opWhyBad;
  if ((v.state === "running") !== (v.endedAt === null)) return guard.opEndBad;
  if (v.seq !== undefined && !(Number.isSafeInteger(v.seq) && (v.seq as number) >= 0)) return guard.opSeqBad;
  return undefined;
}

// A record missing newer fields is read with their defaults, so it can be resumed.
export function parseOp(v: unknown): Op | string {
  if (isObj(v) && v.v === 1) {
    v = { deadline: null, cancellable: true, pointOfNoReturn: null, phases: [], progress: null, result: null, ...v };
  }
  const why = opProblem(v);
  return why ?? (v as Op);
}

export type Begun = { kind: "start"; op: Op } | { kind: "attach"; op: Op } | { kind: "busy"; op: Op; why: string };

const same = (a: unknown, b: unknown) => {
  const x = canonical(a);
  const y = canonical(b);
  return x !== undefined && y !== undefined && JSON.stringify(x) === JSON.stringify(y);
};

export function begin(running: readonly Op[], t: OpDecl, o: { subject: string; params: Record<string, Json>; actor: string; deadline?: number | null }, now: number, rand: Rand = realRand): Begun {
  if (!isObj(canonical(o.params))) throw new Error(guard.opParamsShape);
  const live = running.filter((r) => r.state === "running");
  const twin = live.find((r) => r.type === t.type && r.subject === o.subject);
  if (twin) {
    if (same(twin.params, o.params)) return { kind: "attach", op: twin };
    return { kind: "busy", op: twin, why: guard.opRunningOtherSettings(twin.type, twin.id) };
  }
  if (isExclusive(t)) {
    const other = live.find((r) => r.type !== t.type && (BOX_EXCLUSIVE as readonly string[]).includes(r.type));
    if (other) return { kind: "busy", op: other, why: guard.opRunningOther(other.type, other.id) };
  }
  const params = canonical(o.params);
  if (!isObj(params)) throw new Error(guard.opParamsObject);
  if (looksSecret(JSON.stringify(params))) throw new Error(guard.opParamsNoSecret);
  if (!t.phases.length) throw new Error(guard.opTypeNamesPhases);
  if (t.pointOfNoReturn !== undefined && !t.phases.includes(t.pointOfNoReturn)) throw new Error(guard.opPointIsPhase);
  const op: Op = {
    v: OP_V,
    id: idOf("op", now, rand),
    type: t.type,
    subject: o.subject,
    state: "running",
    phase: t.phases[0]!,
    actor: o.actor,
    params: params as Record<string, Json>,
    startedAt: now,
    endedAt: null,
    deadline: o.deadline ?? null,
    cancellable: t.cancellable !== false,
    pointOfNoReturn: t.pointOfNoReturn ?? null,
    phases: [...t.phases],
    progress: null,
    result: null,
  };
  const why = opProblem(op);
  if (why) throw new Error(guard.opNotWritten(why));
  return { kind: "start", op };
}

export const pastNoReturn = (op: Op) => op.pointOfNoReturn !== null && op.phases.indexOf(op.phase) >= op.phases.indexOf(op.pointOfNoReturn);

export function toPhase(op: Op, phase: string, progress: Progress | null = null): Op {
  if (op.state !== "running") throw new Error(guard.opEnded(op.id));
  const at = op.phases.indexOf(op.phase);
  const to = op.phases.indexOf(phase);
  if (to < 0) throw new Error(guard.opNotAPhase(phase, op.type));
  if (to < at) throw new Error(guard.opNoGoingBack(op.type, op.phase, phase));
  return { ...op, phase, progress: cleanProgress(progress) };
}

export const withProgress = (op: Op, progress: Progress): Op => ({ ...op, progress: cleanProgress(progress) });
const cleanProgress = (p: Progress | null): Progress | null => (p === null ? null : { ...p, ...(p.text !== undefined ? { text: p.text.replace(/[^\x20-\x7e]/g, " ").slice(0, 120) } : {}) });

export function end(op: Op, state: Exclude<OpState, "running">, now: number, o: { result?: Record<string, Json>; why?: string } = {}): Op {
  if (op.state !== "running") return op;
  const out: Op = { ...op, state, endedAt: Math.max(now, op.startedAt), result: o.result ? (canonical(o.result) as Record<string, Json>) : op.result };
  if (o.why !== undefined) out.why = o.why.replace(/[^\x20-\x7e]/g, " ").slice(0, 240);
  return out;
}

export type Cancelled = { ok: true; op: Op; changed: boolean } | { ok: false; why: string };

export function cancel(op: Op, now: number, actor: string, wayBack: string = guard.opCanOnlyFinish): Cancelled {
  if (op.state !== "running") return { ok: true, op, changed: false };
  if (!op.cancellable) return { ok: false, why: guard.opCantCancel(op.type, wayBack) };
  if (pastNoReturn(op)) return { ok: false, why: guard.opPastPoint(op.type, op.pointOfNoReturn, wayBack) };
  return { ok: true, op: end(op, "cancelled", now, { why: guard.opCancelledBy(actor).slice(0, 240) }), changed: true };
}

export interface OpFolder {
  dir: string;
  owner: number;
  chown?: WriteRules["chown"];
}
const FILE = /^(op_[0-9A-HJKMNP-TV-Z]{26})\.json$/;

// A box upgrading from v2.6.1 has no ops folder: it is made before the first record.
export function opsFolder(f: OpFolder): void {
  try {
    const st = lstatSync(f.dir);
    if (st.isDirectory() && !st.isSymbolicLink()) return;
    throw new Error(guard.opFolderNotFolder(f.dir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  mkdirSync(f.dir, { mode: 0o755 });
  f.chown?.(f.dir, f.owner, 0);
  chmodSync(f.dir, 0o755);
}

// Retention and listing order go by seq, never by the clock.
export function writeOp(f: OpFolder, op: Op): void {
  opsFolder(f);
  if (!Number.isSafeInteger(op.seq)) {
    const was = readOp(f, op.id);
    const seq = was.kind === "ok" && Number.isSafeInteger(was.value.seq) ? (was.value.seq as number) : Math.max(0, ...allOps(f).ops.map(order)) + 1;
    op = { ...op, seq };
  }
  const why = opProblem(op);
  if (why) throw new Error(guard.opNotWrittenWhy(why));
  const text = `${JSON.stringify(op)}\n`;
  if (Buffer.byteLength(text) > OP_MAX_BYTES) throw new Error(guard.opTooBig);
  writeOwnedText(join(f.dir, `${op.id}.json`), text, { mode: 0o644, owner: f.owner, ...(f.chown ? { chown: f.chown } : {}) });
}

export function readOp(f: Pick<OpFolder, "dir" | "owner">, id: string): Read<Op> {
  if (!isId("op", id)) return { kind: "bad", why: guard.opFileNotId };
  const r = readOwnedJson(join(f.dir, `${id}.json`), { owner: f.owner, max: OP_MAX_BYTES }, parseOp);
  if (r.kind === "ok" && r.value.id !== id) return { kind: "bad", why: guard.opFileIdMismatch };
  return r;
}

const order = (x: Op) => (Number.isSafeInteger(x.seq) ? (x.seq as number) : 0);
const newestFirst = (a: Op, b: Op) => order(b) - order(a) || (a.id < b.id ? 1 : -1);
// Every record is read: a cut in the folder's own order could hide a running op.

function allOps(f: Pick<OpFolder, "dir" | "owner">): { ops: Op[]; bad: string[] } {
  let names: string[];
  try {
    const st = lstatSync(f.dir);
    if (!st.isDirectory() || st.uid !== f.owner) return { ops: [], bad: [] };
    names = readdirSync(f.dir).filter((n) => FILE.test(n));
  } catch {
    return { ops: [], bad: [] };
  }
  const ops: Op[] = [];
  const bad: string[] = [];
  for (const n of names) {
    const r = readOp(f, FILE.exec(n)![1]!);
    if (r.kind === "ok") ops.push(r.value);
    else bad.push(n);
  }
  return { ops: ops.sort(newestFirst), bad };
}

export function listOps(f: Pick<OpFolder, "dir" | "owner">, o: { max?: number } = {}): { ops: Op[]; bad: string[] } {
  const { ops, bad } = allOps(f);
  const running = ops.filter((x) => x.state === "running");
  const rest = ops.filter((x) => x.state !== "running").slice(0, o.max ?? 5_000);
  return { ops: [...running, ...rest].sort(newestFirst), bad };
}

// Nothing here reads the clock, so no clock step removes a record sooner. Never removed: a running op,
// or one whose child's job is still loaded.
export const OPS_KEEP = 1_000;
export const OPS_MAX_BYTES = 256 * 1024 * 1024;
const CHILD_FILES = ["reports", "progress", "lease", "log", "plist"];
export function keepOps(f: OpFolder, o: { maxBytes?: number; keep?: number } = {}): string[] {
  const gone: string[] = [];
  const ops = allOps(f).ops;
  const loaded = (x: Op) => isObj(x.child) && x.child.done !== true;
  const ended = ops.filter((x) => x.state !== "running");
  const removable = ended.filter((x) => !loaded(x));
  const sizeOf = (x: Op) => [x.id + ".json", ...CHILD_FILES.map((e) => `${x.id}.${e}`)].reduce((n, name) => {
    try {
      return n + lstatSync(join(f.dir, name)).size;
    } catch {
      return n;
    }
  }, 0);
  const drop = (x: Op) => {
    try {
      unlinkSync(join(f.dir, `${x.id}.json`));
      gone.push(x.id);
    } catch {}
    for (const ext of CHILD_FILES) {
      try {
        unlinkSync(join(f.dir, `${x.id}.${ext}`));
      } catch {}
    }
  };
  const keep = new Set(ended.slice(0, o.keep ?? OPS_KEEP).map((x) => x.id));
  for (const x of removable.filter((y) => !keep.has(y.id))) drop(x);
  let total = ops.filter((x) => !gone.includes(x.id)).reduce((n, x) => n + sizeOf(x), 0);
  for (const x of [...removable].reverse()) {
    if (total <= (o.maxBytes ?? OPS_MAX_BYTES)) break;
    if (gone.includes(x.id)) continue;
    total -= sizeOf(x);
    drop(x);
  }
  return gone;
}

export function opEvent(before: Op | undefined, after: Op): { type: string; op: string; subject: string; actor: string; text: string } | undefined {
  const base = { op: after.id, subject: after.subject, actor: after.actor };
  if (!before) return { ...base, type: "op.started", text: guard.opStartedEvent(after.type) };
  if (before.state === "running" && after.state !== "running") {
    const word = { succeeded: "succeeded", failed: "failed", cancelled: "cancelled" }[after.state];
    return { ...base, type: `op.${word}`, text: guard.opEndedEvent(after.type, word, after.why ? guard.opEndedWhy(after.why) : ".").slice(0, 240) };
  }
  if (before.phase !== after.phase || before.progress?.text !== after.progress?.text) return { ...base, type: "op.progress", text: guard.opProgressEvent(after.type, after.phase, after.progress?.text ? guard.opProgressText(after.progress.text) : "").slice(0, 240) };
  return undefined;
}
