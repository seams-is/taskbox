// The guard's control pass, every tick, by the one writer only (availability.ts): takes the service account's spool requests and answers each by id. Root's admin spool is read first so it never waits on the service account.
// A control.json the guard can't read is written over as paused.
import { lchownSync } from "node:fs";
import { uidOf } from "../accounts.ts";
import { ACTIONS, type Action, argsProblem, changeControl, type ControlDeps, controlNow, downAtNote, healControl, launchLoop, readControl, readStartedHere, reconcileOps, requestOf, running } from "../availability.ts";
import { readBeat, watchPaths } from "../guardwatch.ts";
import { appendAdmin, eventLog } from "../core/events.ts";
import { Verified } from "../core/statement.ts";
import { readOp, withProgress, writeOp } from "../core/ops.ts";
import type { PassCtx, PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { drainSpool, dropsLine, newSpoolMemory, orderBy, type Outcome, parseRequestName, readOutcome, readRequest, recordOutcome, type SpoolReport } from "../core/spool.ts";
import type { ErrorCode } from "../command.ts";
import { readOwnedJson } from "../loopwatch.ts";
import { cancelOp, cancelProblem, opIdOf } from "../opcancel.ts";
import type { Starter } from "../optypes/decl.ts";
import { placeSpool } from "./requests.ts";
import { applyConfirm, CONFIRM, confirmProblem } from "../confirmapply.ts";
import { startUpdateOp, UPDATE_KINDS, type UpdateKind, updateArgsProblem } from "../update/start.ts";
import { availability } from "../copy/index.ts";

const isUpdateKind = (k: string): k is UpdateKind => (UPDATE_KINDS as readonly string[]).includes(k);

export const REFRESH = 30;
export const PER_PASS = 10;
export const PER_KIND = 4;
export const OP_CANCEL = "op-cancel";
const SERVICE = () => Verified.principal("service account");
const ADMIN = () => Verified.principal("admin");
export const STARTED_HERE = availability.actorStartedHere;
interface LoopReport {
  controlEmpty?: unknown;
  slots?: unknown;
}

export interface ControlPassDeps {
  c: PassCtx;
  chown?: (path: string, uid: number, gid: number) => void;
  kick?: ControlDeps["kick"];
  prevBeat?: { boot: string; mono: number };
}

export function controlJob(d: ControlPassDeps): () => Promise<void> {
  const { c } = d;
  const root = c.rootUid ?? 0;
  const s = rootStateOf(c.p);
  const outcomes = s.outcomes("service");
  const mem = { service: newSpoolMemory(), admin: newSpoolMemory() };
  const own = d.chown ? { chown: d.chown } : {};
  const events = eventLog("guard", { dir: s.events, owner: root, ...own }, c.sys);
  const log = (l: string) => c.log.write(availability.controlLog(l));
  const said = new Set<string>();
  let service: number | undefined;
  let passes = 0;
  let shown = "";
  let bornMono: number | undefined;
  const notes = new Set<string>();
  const deps = (): ControlDeps => ({ sys: c.sys, state: s, rootUid: root, ...own, events, log, kick: d.kick ?? (() => launchLoop({ sys: c.sys, paths: c.p, uid: service! })) });
  return async () => {
    const pass = passes++;
    healControl(deps(), c.sys.now());
    const at = await controlNow(c.sys);
    bornMono ??= at.at?.mono;
    for (const l of reconcileOps(deps(), at.wall)) log(l);
    const report: SpoolReport = { did: [], problems: [] };
    let kicked = false;
    const hctx = () => ({ sys: c.sys, cfg: c.cfg, p: c.p, state: s, rootUid: root, ...own, events, log, now: at.wall });
    const take = async (spool: { dir: string; owner: number; whose: string; role: Starter; outcomes: string; kinds: readonly string[] }, report: SpoolReport) => {
      const answer = (id: string, ok: boolean, said: string, code?: ErrorCode, op?: string) => {
        const o: Outcome = { id, at: at.wall, ok, said: said || (ok ? availability.spoolDone : availability.spoolRefused), ...(code ? { code } : {}), ...(op ? { op } : {}), ...(at.at ? { boot: at.at.boot, mono: at.at.mono } : {}) };
        try {
          recordOutcome(spool.outcomes, o, { owner: root, ...own });
        } catch (e) {
          log(availability.outcomeNotWritten(id, String((e as Error)?.message ?? e).slice(0, 120)));
        }
      };
      const kinds = Object.fromEntries(spool.kinds.map((k) => [k, (b: Record<string, unknown>) => (k === OP_CANCEL ? cancelProblem(b, spool.role === "admin") : k === CONFIRM ? confirmProblem(b) : isUpdateKind(k) ? updateArgsProblem(k, b) : argsProblem(k as Action, b))]));
      await drainSpool(
        {
          dir: spool.dir,
          owner: spool.owner,
          rootUid: root,
          whose: spool.whose,
          perPass: PER_PASS,
          isRequest: (n) => parseRequestName(n, spool.kinds) !== undefined,
          order: orderBy(spool.kinds),
          caps: Object.fromEntries(spool.kinds.map((k) => [k, PER_KIND])),
          outcomes: { dir: spool.outcomes },
        },
        mem[spool.role === "admin" ? "admin" : "service"],
        c.sys,
        report,
        async (name, f) => {
          const n = parseRequestName(name, spool.kinds)!;
          if (readOutcome(spool.outcomes, n.id, root).kind !== "missing") return log(availability.answeredBefore(n.id));
          if (!f) return answer(n.id, false, availability.requestUnreadable, "failed");
          const rr = readRequest(name, f, { owner: spool.owner, now: at.wall, kinds });
          if (!rr.ok) {
            events.refused({ type: "guard.refused", subject: "box", text: availability.requestRefusedEvent(n.kind, spool.whose, rr.why).slice(0, 240), data: { request: n.id, kind: n.kind } }, spool.role === "admin" ? ADMIN() : SERVICE());
            return answer(n.id, false, availability.requestRefused(rr.why), rr.expired ? "expired" : "usage");
          }
          try {
            const body = rr.request.body;
            if (isUpdateKind(n.kind) && spool.role === "admin") {
              const r = await startUpdateOp(hctx(), n.kind, body, availability.actorAnAdmin);
              return answer(n.id, r.ok, r.said, r.ok ? undefined : r.code, r.op);
            }
            if (n.kind === OP_CANCEL) {
              const id = opIdOf(body)!;
              if (spool.role === "admin") adminNote(String(body.admin), id);
              const r = await cancelOp(hctx(), id, spool.role, spool.role === "admin" ? availability.actorAnAdmin : availability.actorService);
              return answer(n.id, r.ok, r.said, r.ok ? undefined : r.code, r.op);
            }
            if (n.kind === CONFIRM && spool.role === "admin") {
              const r = await applyConfirm({ sys: c.sys, p: c.p, rootUid: root, ...own, events }, body as { id: string; yes: boolean; admin: string });
              return answer(n.id, r.ok, r.said, r.code);
            }
            const r = await changeControl(deps(), requestOf(n.kind as Action, body, "service"), at, { kick: !kicked });
            if (n.kind === "start") kicked = true;
            answer(n.id, r.ok, r.said, r.code, r.op);
          } catch (e) {
            log(availability.requestFailedLog(n.kind, n.id, String((e as Error)?.message ?? e).slice(0, 200)));
            answer(n.id, false, availability.requestFailed(n.kind, n.id), "failed");
          }
        },
      );
      if (report.drops) {
        try {
          events.write({ type: "guard.spool-drops", actor: spool.role === "admin" ? availability.actorAnAdmin : availability.actorServiceAccount, subject: "box", text: availability.spoolDropsEvent(spool.role === "admin" ? availability.wordAdmin : availability.wordService, dropsLine(report.drops)).slice(0, 240), data: { drops: report.drops } });
        } catch {}
      }
    };
    const adminNote = (name: string, op: string) => {
      try {
        const e = events.write({ type: "op.cancel-asked", op, subject: "box", actor: availability.actorAnAdmin, text: availability.cancelAskedEvent });
        appendAdmin(s.admins, { id: e.id, name }, d.chown);
      } catch (x) {
        log(availability.adminNotWritten(String((x as Error)?.message ?? x).slice(0, 120)));
      }
    };
    placeSpool(s.adminSpool, root, root, d.chown ?? lchownSync);
    const adminReport: SpoolReport = { did: [], problems: [] };
    await take({ dir: s.adminSpool, owner: root, whose: availability.whoseRoot, role: "admin", outcomes: s.outcomes("admin"), kinds: [OP_CANCEL, CONFIRM, ...UPDATE_KINDS] }, adminReport);
    for (const l of adminReport.did) log(availability.adminSpoolLine(l));
    report.problems.push(...adminReport.problems.map((p) => availability.adminSpoolLine(p)));
    if (adminReport.closed) throw new Error(availability.adminSpoolClosed(adminReport.closed));
    if (pass % REFRESH === 0 || service === undefined) service = await uidOf(c.sys, c.p.service).catch(() => undefined);
    if (service === undefined) throw new Error(availability.serviceSpoolNoUid);
    placeSpool(s.serviceSpool, service, root, d.chown ?? lchownSync);
    await take({ dir: s.serviceSpool, owner: service, whose: availability.whoseService, role: "service", outcomes, kinds: [...ACTIONS, OP_CANCEL] }, report);
    for (const l of report.did) log(availability.serviceSpoolLine(l));
    // A start made with the guard down is judged once: written in this boot before this guard started,
    // with the guard's last beat then stale or missing. Any other note is ignored, and said once.
    const before = readControl(s.control, root);
    const note = readStartedHere(c.p, service);
    const key = note ? `${note.gen}:${note.mono}` : "";
    if (note && before.kind === "ok" && before.value.availability !== "active" && note.gen === before.value.gen && !notes.has(key)) {
      notes.add(key);
      if (bornMono !== undefined && note.mono < bornMono && downAtNote(note, d.prevBeat, at.at?.boot)) {
        const r = await changeControl(deps(), { kind: "start", actor: STARTED_HERE }, at);
        log(availability.startedWhileDown(r.said));
      } else log(availability.startNoteIgnored);
    }
    const ctl = readControl(s.control, root);
    if (ctl.kind === "ok" && ctl.value.availability === "draining") {
      const loop = (readOwnedJson(c.p.loopState, service) ?? {}) as LoopReport;
      if (loop.controlEmpty === ctl.value.gen) await changeControl(deps(), { kind: "empty", gen: ctl.value.gen }, at);
      else {
        if (ctl.value.force && !ctl.value.forcing) await changeControl(deps(), { kind: "tick" }, at);
        progress(ctl.value.op, running(loop.slots));
      }
    }
    const problems = new Set(report.problems.map((p) => (p.startsWith(availability.adminSpoolLine("")) ? p : availability.serviceSpoolLine(p))));
    for (const p of problems) if (!said.has(p)) log(p);
    said.clear();
    for (const p of problems) said.add(p);
    if (report.closed) throw new Error(availability.serviceSpoolClosed(report.closed));
  };

  function progress(op: string | undefined, jobs: string[]): void {
    if (!op) return;
    const text = jobs.length ? availability.drainProgress(jobs.length === 1 ? availability.wordJob : availability.wordJobs, jobs.length, jobs.join(", ")) : availability.drainNoJob;
    if (`${op} ${text}` === shown) return;
    const f = { dir: s.ops, owner: root, ...own };
    const was = readOp(f, op);
    if (was.kind !== "ok" || was.value.state !== "running") return;
    writeOp(f, withProgress(was.value, { done: 0, of: jobs.length, text: text.slice(0, 120) }));
    shown = `${op} ${text}`;
  }
}

export const controlPass: PlacedMaker = {
  name: "control",
  order: 900,
  make(c) {
    if (!c.writer) return undefined;
    const prev = readBeat(watchPaths(c.p).guardBeat, c.rootUid ?? 0);
    const job = controlJob({ c, ...(prev ? { prevBeat: prev } : {}) });
    return { name: "control", at: "after", start: () => job, next: () => job };
  },
};
