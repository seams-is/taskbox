// Anyone reads ops: each record is 644, read only when its writer owns it. op cancel is the guard's to apply, as every root op has one writer;
// the op's type says who may cancel it and how (src/optypes/).
import { declOf } from "./optypes/index.ts";
import type { BoxCtx, ErrorBody, Outcome } from "./command.ts";
import { duration, EXIT } from "./command.ts";
import { err, typedYes } from "./cmdkit.ts";
import { listOps, type Op, pastNoReturn, readOp } from "./core/ops.ts";
import { loopState, rootState } from "./core/paths.ts";
import { GUARD_LABEL } from "./config.ts";
import { ask, type AskDeps } from "./core/asker.ts";
import { spoolProblem } from "./core/spool.ts";
import { beatState, STALE_MS, watchPaths } from "./guardwatch.ts";
import { cli } from "./copy/index.ts";

export const WATCH_MS = 2_000;
const clean = (s: unknown, n = 120) => String(s ?? "").replace(/[^\x20-\x7e]/g, " ").slice(0, n);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function folders(c: Pick<BoxCtx, "root" | "deps" | "own" | "cu">) {
  const out: { dir: string; owner: number; writer: "guard" | "loop" }[] = [{ dir: rootState(c.root).ops, owner: c.deps.rootUid ?? 0, writer: "guard" }];
  if (c.cu !== undefined) out.push({ dir: loopState(c.own.state).ops, owner: c.cu, writer: "loop" });
  return out;
}

export function allOps(c: Pick<BoxCtx, "root" | "deps" | "own" | "cu">): (Op & { writer: "guard" | "loop" })[] {
  return folders(c)
    .flatMap((f) => listOps(f).ops.map((o) => ({ ...o, writer: f.writer })))
    .sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1));
}

export function findOp(c: Pick<BoxCtx, "root" | "deps" | "own" | "cu">, id: string): (Op & { writer: "guard" | "loop" }) | undefined {
  for (const f of folders(c)) {
    const r = readOp(f, id);
    if (r.kind === "ok") return { ...r.value, writer: f.writer };
  }
  return undefined;
}

export function opJson(o: Op & { writer?: string }): Record<string, unknown> {
  return { id: o.id, type: o.type, subject: o.subject, state: o.state, phase: o.phase, phases: o.phases, actor: o.actor, startedAt: iso(o.startedAt), endedAt: iso(o.endedAt), deadline: iso(o.deadline), cancellable: o.cancellable && o.state === "running", pointOfNoReturn: o.pointOfNoReturn, progress: o.progress, result: o.result, why: o.why ?? null, writer: o.writer ?? null };
}

const hhmm = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
export function opLine(o: Op): string {
  return cli.opLine(o.id, clean(o.type, 20), o.state, o.state === "running" ? cli.opPhaseNow(clean(o.phase, 30)) : "", clean(o.actor, 60), hhmm(o.startedAt), o.endedAt !== null ? cli.opLineTo(hhmm(o.endedAt)) : "");
}

export function opLines(o: Op): string[] {
  const at = o.phases.indexOf(o.phase);
  return [
    cli.opHead(o.id, clean(o.type, 20), o.state),
    cli.opPhase(clean(o.phase, 30), at >= 0 ? cli.opPhaseOf(at + 1, o.phases.length, o.phases.join(", ")) : ""),
    cli.opBy(clean(o.actor), hhmm(o.startedAt), o.endedAt !== null ? cli.opEnded(hhmm(o.endedAt)) : ""),
    ...(o.progress?.text ? [cli.opProgress(clean(o.progress.text))] : []),
    ...(o.why ? [cli.opWhy(clean(o.why, 240))] : []),
    ...(o.result ? [cli.opResult(clean(JSON.stringify(o.result), 200))] : []),
    ...(o.state === "running" ? [cancelLine(o)] : []),
  ];
}

function cancelLine(o: Op): string {
  const d = declOf(o.type);
  if (!d) return cli.opNotDeclared;
  if ((o as { writer?: string }).writer === "loop") return d.byLoop && o.cancellable && !pastNoReturn(o) ? cli.opCancelAsService(o.id, d.wayBack) : cli.opLoopRunsIt(d.wayBack);
  if (!d.cancel || !o.cancellable) return cli.opCantCancel(d.wayBack);
  if (pastNoReturn(o)) return cli.opPastPoint(o.pointOfNoReturn, d.wayBack);
  return cli.opCancelWith(o.id, d.wayBack);
}

function sinceOf(c: BoxCtx): number | undefined {
  const v = c.flags.since;
  if (typeof v !== "string") return undefined;
  const d = duration(v);
  if (d !== undefined) return c.ops.sys.now() - d;
  const at = Date.parse(v);
  return Number.isFinite(at) ? at : undefined;
}

export async function opList(c: BoxCtx): Promise<Outcome> {
  const since = sinceOf(c);
  const state = c.opts.state;
  const type = c.opts.type;
  const shown = allOps(c).filter((o) => (state === undefined || (state === "running" ? o.state === "running" : o.state !== "running")) && (type === undefined || o.type === type) && (since === undefined || o.startedAt >= since || o.state === "running"));
  if (!shown.length) c.say(cli.noOps);
  for (const o of shown) c.say(opLine(o));
  return { exit: EXIT.ok, result: { ops: shown.map(opJson) } };
}

export interface Interrupt {
  hit(): boolean;
  off(): void;
}
type Signals = { on(s: "SIGINT", f: () => void): unknown; off(s: "SIGINT", f: () => void): unknown };
const realSignals: Signals = { on: (s, f) => process.on(s, f), off: (s, f) => process.off(s, f) };
export function onInterrupt(proc: Signals = realSignals): Interrupt {
  let hit = false;
  const f = () => (hit = true);
  proc.on("SIGINT", f);
  return { hit: () => hit, off: () => proc.off("SIGINT", f) };
}

export async function guardDown(c: Pick<BoxCtx, "ops" | "own" | "deps">): Promise<string | undefined> {
  const w = watchPaths(c.own);
  const b = await beatState(c.ops.sys, w.guardBeat, c.deps.rootUid ?? 0, w.record, GUARD_LABEL, c.deps.rootUid ?? 0).catch(() => ({ none: cli.guardBeatUnreadable, gaveUp: false }));
  if ("none" in b) return b.none;
  return b.age > STALE_MS ? cli.guardBeatOld(Math.round(b.age / 60_000)) : undefined;
}

export type Asked = { ok: true; outcome: { ok: boolean; said: string; code?: ErrorBody["code"]; op?: string }; id: string } | { ok: false; out: Outcome };
export async function askGuard(c: BoxCtx, spool: "service" | "admin", kind: string, body: Record<string, unknown>): Promise<Asked> {
  const s = rootState(c.root);
  const rootUid = c.deps.rootUid ?? 0;
  const dir = spool === "admin" ? s.adminSpool : s.serviceSpool;
  const uid = spool === "admin" ? rootUid : c.uid;
  const fail = (line: string): Asked => {
    c.say(line);
    return { ok: false, out: { exit: EXIT.failed, error: err("failed", line, "at-the-box") } };
  };
  const sp = spoolProblem(dir, uid, rootUid, spool === "admin" ? cli.spoolOwnerRoot : cli.spoolOwnerService);
  if (sp) return fail(cli.spoolProblem(spool === "admin" ? cli.spoolAdmin : cli.spoolService, sp));
  const d: AskDeps = { spool: dir, outcomes: s.outcomes(spool), nonces: s.nonces, uid, rootUid, clock: c.ops.sys, sleep: (ms) => c.ops.sys.sleep(ms), waiting: () => c.say(cli.waitingForGuard) };
  const r = await ask(d, kind, body);
  if ("no" in r) return fail(r.no);
  if (!r.outcome) return fail(r.left === "gone" ? cli.requestGone(kind, r.id) : cli.requestUnread(kind, r.id));
  return { ok: true, outcome: r.outcome, id: r.id };
}

export async function followOp(c: Pick<BoxCtx, "say" | "ops" | "root" | "deps" | "own" | "cu" | "stream">, id: string, o: { polls: number; interrupt: Interrupt; again: string; undo?: string; done?: string }): Promise<{ exit: number; result: Record<string, unknown>; error?: ErrorBody; next?: string }> {
  const tail = cli.followTail(o.again, o.undo ? cli.followUndo(o.undo) : "");
  let last = "";
  let phase = "";
  for (let i = 0; ; i++) {
    const cur = findOp(c, id);
    if (!cur) {
      const line = cli.opUnreadable(id);
      c.say(line);
      return { exit: EXIT.failed, result: { op: id }, error: err("failed", line) };
    }
    const what = clean(cur.type, 20);
    const text = clean(cur.progress?.text ?? "");
    const change: string[] = [];
    if (i > 0 && cur.phase !== phase && cur.state === "running") change.push(cli.opNowPhase(clean(cur.phase, 30)));
    if (text && text !== last) change.push(cli.opProgressSentence(`${text[0]!.toUpperCase()}${text.slice(1)}`));
    if (!(c as { flags?: { quiet?: unknown } }).flags?.quiet) for (const l of change) c.say(l);
    if (change.length && cur.state === "running") c.stream?.(change, { op: opJson(cur) });
    last = text;
    phase = cur.phase;
    if (cur.state === "succeeded") {
      c.say(o.done ?? cli.opSucceeded(what));
      return { exit: EXIT.ok, result: { op: opJson(cur) } };
    }
    if (cur.state !== "running") {
      const line = cli.opEndedState(what, cur.state, cur.why ? cli.opEndedWhy(clean(cur.why, 240)) : "");
      c.say(line);
      return { exit: EXIT.failed, result: { op: opJson(cur) }, error: err("failed", line) };
    }
    if (o.interrupt.hit()) {
      c.say(cli.stoppedWatching(what, tail));
      return { exit: EXIT.interrupted, result: { op: opJson(cur) }, next: o.again };
    }
    if (o.polls && i >= o.polls) {
      const line = cli.opStillRunning(what, tail);
      c.say(line);
      return { exit: EXIT.timeout, result: { op: opJson(cur) }, error: err("timeout", line, "waits"), next: o.again };
    }
    await c.ops.sys.sleep(WATCH_MS);
  }
}

export async function opShow(c: BoxCtx, o: { interrupt?: Interrupt } = {}): Promise<Outcome> {
  const id = c.args[0]!;
  const first = findOp(c, id);
  if (!first) {
    const line = cli.noOp(id);
    c.say(line);
    return { exit: EXIT.failed, error: err("not-found", line) };
  }
  for (const l of opLines(first)) c.say(l);
  if (c.flags.watch === undefined) {
    // A Tailscale rotation's link, sealed to the asking controller's key: ciphertext only (keyops.ts).
    if (first.type === "key-rotate-tailscale" && first.state === "running") {
      const { linkPath, readLink } = await import("./keyops.ts");
      const { rootStateOf } = await import("./core/paths.ts");
      const sealed = readLink(linkPath(rootStateOf(c.own).dir), first.id, c.deps.rootUid ?? 0);
      if (sealed) return { exit: EXIT.ok, result: { op: opJson(first), sealed } };
    }
    return { exit: EXIT.ok, result: { op: opJson(first) } };
  }
  const limit = typeof c.flags.timeout === "string" ? duration(c.flags.timeout)! : 0;
  const interrupt = o.interrupt ?? onInterrupt();
  try {
    return await followOp(c, id, { polls: limit ? Math.ceil(limit / WATCH_MS) : 0, interrupt, again: `taskbox op show ${id} -w` });
  } finally {
    if (!o.interrupt) interrupt.off();
  }
}

export async function opCancel(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const op = findOp(c, id);
  if (!op) {
    const line = cli.noOp(id);
    c.say(line);
    return { exit: EXIT.failed, error: err("not-found", line) };
  }
  if (op.state !== "running") {
    c.say(cli.opEndedAlready(clean(op.type, 20), op.state));
    return { exit: EXIT.ok, changed: false, result: { op: opJson(op) } };
  }
  // The loop's own ops: the guard never writes in the service's home. One its type marks byLoop is ended here, and the loop stops it at its next step.
  if (op.writer !== "guard") {
    const d = declOf(op.type);
    if (!d?.byLoop || !op.cancellable || pastNoReturn(op) || c.uid !== c.cu) {
      const line = cli.opCantCancelHere(clean(op.type, 20), d?.byLoop ? cli.opButAtBox : cli.opFromHere, d?.wayBack ?? cli.opOnlyFinish);
      c.say(line);
      return { exit: EXIT.failed, error: err(d?.byLoop ? "denied" : "failed", line, d?.byLoop ? "at-the-box" : null) };
    }
    const no = await typedYes(c, cli.opCancelName, cli.opCancelPrompt(clean(op.type, 20), id));
    if (no) return no;
    const { cancel, writeOp } = await import("./core/ops.ts");
    const done = cancel(op, c.ops.sys.now(), "service");
    if (!done.ok) {
      c.say(done.why);
      return { exit: EXIT.failed, error: err("failed", done.why) };
    }
    const { writer: _, ...record } = done.op;
    writeOp({ dir: loopState(c.own.state).ops, owner: c.cu! }, record as Op);
    c.say(cli.opCancelledLoop(clean(op.type, 20), id));
    return { exit: EXIT.ok, changed: true, result: { op: id }, did: cli.didCancelled(clean(op.type, 20)) };
  }
  const admin = c.uid !== c.cu && (c.uid === 0 || c.uid === (c.deps.rootUid ?? 0));
  if (!admin && c.uid !== c.cu) {
    const line = cli.opRunAs(c.S);
    c.say(line);
    return { exit: EXIT.failed, error: err("denied", line, "at-the-box") };
  }
  const name = c.env.SUDO_USER;
  if (admin) {
    const { isAdmin } = await import("./elevate.ts");
    if (!name || name === "root" || !/^[a-z_][a-z0-9_.-]{0,31}$/.test(name) || !(await isAdmin(c.ops.sys, name).catch(() => false))) {
      const line = cli.opLogInAsAdmin;
      c.say(line);
      return { exit: EXIT.failed, error: err("denied", line, "at-the-box") };
    }
  }
  const no = await typedYes(c, cli.opCancelName, cli.opCancelPrompt(clean(op.type, 20), id));
  if (no) return no;
  const r = await askGuard(c, admin ? "admin" : "service", "op-cancel", { words: [id], ...(admin ? { admin: name! } : {}) });
  if (!r.ok) return r.out;
  const o = r.outcome;
  c.say(o.said);
  if (!o.ok) return { exit: EXIT.failed, result: { op: id }, error: err(o.code ?? "failed", o.said) };
  return { exit: EXIT.ok, changed: true, result: { op: id }, did: cli.didCancelled(clean(op.type, 20)) };
}
