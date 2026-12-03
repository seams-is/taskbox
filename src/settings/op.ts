// The settings op, run by root's guard: applies every key that isn't guarded and every guarded change that narrows.
// A widening change waits in needs-owner for the signed settings apply, then in needs-confirm for an admin's yes at the box.
// for an admin's yes at the box. The box's first commit goes straight to confirm: no controller is paired yet to sign.
import type { Answer as Asked, Asker } from "../broker.ts";
import type { Answer } from "../core/dispatch.ts";
import type { EventLog } from "../core/events.ts";
import { begin, end, listOps, type Op, opEvent, readOp, toPhase, writeOp } from "../core/ops.ts";
import type { Gate } from "../update/gate.ts";
import { createHash } from "node:crypto";
import { drop, LAPSE_MS, type Moment, raise, readPending, showLines, SHOWS_MAX, updatePending, waiting as live } from "../core/pending.ts";
import type { RootState } from "../core/paths.ts";
import type { WriteRules } from "../core/rootfile.ts";
import { opType } from "../optypes/index.ts";
import { type AdminSsh, adminSshWhenProblem } from "./adminssh.ts";
import { docProblem, findSettingsRepo, validateCommit } from "./commit.ts";
import { type Change, guardedChanges, holdBack, stable, WORDS_MAX } from "./guarded.ts";
import { type InForce, readInForce, readState, readValidated, REPO, type SettingsFiles, type SettingsState, updateState, type Validated, type Waiting, writeInForce, writeValidated } from "./inforce.ts";
import { settings as settingsText } from "../copy/index.ts";

type Doc = Record<string, unknown>;
export const READ_EVERY_MS = 60 * 60_000;

export interface SettingsDeps {
  now(): number;
  files: SettingsFiles;
  state: RootState;
  rootUid: number;
  chown?: WriteRules["chown"];
  events: Pick<EventLog, "write">;
  log(line: string): void;
  ask: Asker;
  box: string;
  boxKeys(): Record<string, unknown> | undefined;
  setBoxKeys(set: Record<string, unknown>): void | Promise<void>;
  v2?(): Doc | undefined;
  moment(): Promise<Moment>;
  hold?: SettingsHold;
}

export interface SettingsHold {
  gate(keys: string[], drained: boolean): Gate;
  drain(op: string): Promise<string | undefined>;
  drained(): boolean;
  resume(op: string): Promise<void>;
}

const short = (sha: string) => sha.slice(0, 12);
const w = (d: SettingsDeps) => ({ rootUid: d.rootUid, ...(d.chown ? { chown: d.chown } : {}) });
const opsOf = (d: SettingsDeps) => ({ dir: d.state.ops, owner: d.rootUid, ...(d.chown ? { chown: d.chown } : {}) });

function putOp(d: SettingsDeps, before: Op | undefined, after: Op): Op {
  writeOp(opsOf(d), after);
  const e = opEvent(before, after);
  if (e) d.events.write(e);
  return after;
}
function readSettingsOp(d: SettingsDeps, id: string): Op | undefined {
  const r = readOp(opsOf(d), id);
  return r.kind === "ok" ? r.value : undefined;
}
function endOp(d: SettingsDeps, id: string, state: "succeeded" | "failed" | "cancelled", o: { why?: string; result?: Record<string, string | number | boolean | string[]> } = {}): void {
  const op = readSettingsOp(d, id);
  if (op?.state === "running") putOp(d, op, end(op, state, d.now(), { ...(o.why ? { why: o.why } : {}), ...(o.result ? { result: o.result } : {}) }));
}
function phase(d: SettingsDeps, op: Op, to: string, text?: string): Op {
  return op.phase === to ? op : putOp(d, op, toPhase(op, to, text ? { text } : null));
}

export function baselineOf(d: Pick<SettingsDeps, "files" | "rootUid" | "v2">): { doc: Doc; first: boolean; inForce?: InForce } {
  const f = readInForce(d.files, d.rootUid);
  if (f.kind === "ok") return { doc: f.value.doc, first: false, inForce: f.value };
  return { doc: d.v2?.() ?? {}, first: true };
}

export const changedKeys = (a: Doc, b: Doc): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== "$comment" && stable(a[k]) !== stable(b[k])).sort();

function inForceOf(v: Validated, doc: Doc, held: string[], now: number): InForce {
  return { v: 1, sha: v.sha, at: now, held, doc, overlayKeys: v.overlay ? Object.keys(v.overlay) : [], overlayIgnored: v.overlayIgnored, ...(v.overlayProblem ? { overlayProblem: v.overlayProblem } : {}), unknown: v.unknown };
}

// A yes applies only when the same words come out of the commit and the settings in force at that moment (takeConfirmed).
export const confirmShows = (v: Pick<Validated, "sha" | "repo">, changes: readonly Change[]): string[] => showLines([settingsText.confirmShowsHeading(short(v.sha), v.repo), ...changes.map((c) => c.words)]);
const shownOf = (lines: readonly string[]) => createHash("sha256").update(lines.join("\n")).digest("hex");
// A change that can't be shown whole is refused, never cut.
export function confirmTooBig(v: Pick<Validated, "sha" | "repo">, changes: readonly Change[]): string | undefined {
  const long = changes.find((c) => c.words.length > WORDS_MAX);
  if (long) return settingsText.confirmTooBigChange(long.path, long.words.length, WORDS_MAX);
  const n = confirmShows(v, changes).length;
  return n > SHOWS_MAX ? settingsText.confirmTooManyLines(n, SHOWS_MAX) : undefined;
}

async function raiseConfirm(d: SettingsDeps, v: Validated, changes: Change[], actor: string, op: string): Promise<{ id: string; shown: string } | undefined> {
  const shows = confirmShows(v, changes);
  const shown = shownOf(shows);
  const at = await d.moment();
  return updatePending(d.state.pending, w(d), (s) => {
    const r = raise(s, { kind: "settings", subject: "settings", shows, actor, op, payload: { sha: v.sha, paths: changes.map((c) => c.path), shown } }, at);
    if (!r.ok) {
      d.log(settingsText.confirmNotRaised(short(v.sha), r.why));
      return { state: s, out: undefined };
    }
    return { state: r.state, out: { id: r.item.id, shown } };
  });
}

async function dropConfirm(d: SettingsDeps, id: string | undefined): Promise<void> {
  if (!id) return;
  await updatePending(d.state.pending, w(d), (s) => {
    const r = drop(s, (p) => p.id === id);
    return { state: r.state, out: undefined };
  });
}

async function supersede(d: SettingsDeps, s: SettingsState, sha: string): Promise<void> {
  const old = s.waiting;
  if (!old || old.sha === sha) return;
  endOp(d, old.op, "cancelled", { why: settingsText.newerCameFirst(short(sha)) });
  await dropConfirm(d, old.pending);
}

export async function takeCommit(d: SettingsDeps, a: { repo: string; sha: string; etag?: string; product?: string; overlay?: string }): Promise<string> {
  const now = d.now();
  const s0 = readStateOr(d);
  await supersede(d, s0, a.sha);
  const running = listOps(opsOf(d)).ops.filter((o) => o.type === "settings" && o.state === "running" && o.params.sha !== a.sha);
  for (const o of running) endOp(d, o.id, "cancelled", { why: settingsText.newerCameFirst(short(a.sha)) });
  const b = begin(listOps(opsOf(d)).ops, opType("settings"), { subject: "box", params: { sha: a.sha, repo: a.repo }, actor: "taskbox" }, now);
  if (b.kind === "busy") return settingsText.settingsLine(b.why);
  let op = b.kind === "start" ? putOp(d, undefined, b.op) : b.op;
  op = phase(d, op, "validating");
  const c = validateCommit({ sha: a.sha, repo: a.repo, box: d.box, product: a.product, overlay: a.overlay, now });
  if (!c.ok) return refuse(d, op, a, now, c.why);
  const v = c.v;
  const base = baselineOf(d);
  const ssh = v.doc.adminSsh as AdminSsh | undefined;
  const sshWhy = ssh && stable(ssh) !== stable(base.doc.adminSsh) ? adminSshWhenProblem(ssh, now) : undefined;
  if (sshWhy) return refuse(d, op, a, now, sshWhy);
  writeValidated(d.files, v, w(d));
  const widening = guardedChanges(base.doc, v.doc).filter((x) => !x.narrows);
  const big = widening.length ? confirmTooBig(v, widening) : undefined;
  if (big) return refuse(d, op, a, now, big);
  const held = widening.map((x) => x.path);
  const composed = holdBack(v.doc, base.doc, held);
  // The settings must pass with the guarded keys held back. If not, nothing applies until the admin's yes.
  const stands = docProblem(composed) === undefined;
  const gate = stands && d.hold && !base.first ? d.hold.gate(changedKeys(base.doc, composed), d.hold.drained()) : { phase: "applying" as const };
  if (stands && gate.phase !== "applying" && !widening.length) {
    await updateState(d.files, w(d), (s) => ({ state: { ...s, repo: a.repo, head: { sha: v.sha, ...(a.etag ? { etag: a.etag } : {}), readAt: now }, problem: undefined, waiting: undefined, passed: undefined, deferred: { sha: v.sha, op: op.id, held } }, out: undefined }));
    return await takeDeferred(d);
  }
  if (stands && widening.length) await applyOrDefer(d, v, base.doc, composed, held, now, op.id, true, base.first);
  else if (stands) applyInForce(d, v, base.doc, composed, held, now, op.id);
  if (!widening.length) {
    endOp(d, op.id, "succeeded", { result: { sha: v.sha } });
    await updateState(d.files, w(d), (s) => ({ state: { ...s, repo: a.repo, head: { sha: v.sha, ...(a.etag ? { etag: a.etag } : {}), readAt: now }, inUse: v.sha, problem: undefined, waiting: undefined, passed: undefined }, out: undefined }));
    return settingsText.commitAppliedLog(short(v.sha));
  }
  const all = widening;
  let wait: Waiting = { sha: v.sha, op: op.id, phase: "needs-owner", changes: all, first: base.first };
  if (base.first) {
    const id = await raiseConfirm(d, v, all, "taskbox", op.id);
    wait = { ...wait, phase: "needs-confirm", askedAt: now, ...(id ? { pending: id.id, shown: id.shown } : {}) };
    op = phase(d, op, "needs-confirm", settingsText.changesWaitConfirm(all.length, all.length === 1 ? "" : "s"));
  } else op = phase(d, op, "needs-owner", settingsText.changesWaitApply(all.length, all.length === 1 ? "" : "s", short(v.sha)));
  d.events.write({ type: "settings.waiting", actor: "taskbox", subject: "settings", op: op.id, text: settingsText.commitWaits(short(v.sha), all.length, all.length === 1 ? "" : "s", all.map((x) => x.path).join(", "), base.first ? settingsText.settingsRowNextConfirm : settingsText.nextSettingsApply(v.sha)).slice(0, 240), data: { sha: v.sha, paths: all.map((x) => x.path) } });
  await updateState(d.files, w(d), (s) => ({ state: { ...s, repo: a.repo, head: { sha: v.sha, ...(a.etag ? { etag: a.etag } : {}), readAt: now }, ...(stands ? { inUse: v.sha } : {}), problem: undefined, waiting: wait, passed: undefined }, out: undefined }));
  return settingsText.commitWaitsLog(short(v.sha), base.first ? "confirm" : settingsText.settingsApplyWord);
}

function applyInForce(d: SettingsDeps, v: Validated, before: Doc, composed: Doc, held: string[], now: number, op: string): void {
  writeInForce(d.files, inForceOf(v, composed, held, now), w(d));
  const keys = changedKeys(before, composed);
  d.events.write({ type: "settings.applied", actor: "taskbox", subject: "settings", op, text: settingsText.commitApplied(short(v.sha), keys.length ? settingsText.commitAppliedKeys(keys.join(", ")) : settingsText.commitAppliedNothingNew, held.length ? settingsText.commitAppliedHeld(held.length) : "").slice(0, 240), data: { sha: v.sha, keys, held } });
}

// A change to a job VM waits for the update window and a drain (takeDeferred), whoever let it through.
async function applyOrDefer(d: SettingsDeps, v: Validated, before: Doc, composed: Doc, held: string[], now: number, op: string, keep: boolean, first = false): Promise<boolean> {
  const g = d.hold && !first ? d.hold.gate(changedKeys(before, composed), d.hold.drained()) : { phase: "applying" as const };
  if (g.phase === "applying") {
    applyInForce(d, v, before, composed, held, now, op);
    return true;
  }
  await updateState(d.files, w(d), (x) => ({ state: { ...x, deferred: { sha: v.sha, op, held, ...(keep ? { keep: true } : {}) } }, out: undefined }));
  await takeDeferred(d);
  return false;
}

export async function takeDeferred(d: SettingsDeps): Promise<string> {
  const s = readStateOr(d);
  const df = s.deferred;
  if (!df) return "";
  const op = readSettingsOp(d, df.op);
  const val = readValidated(d.files, df.sha, d.rootUid);
  if (!op || op.state !== "running" || val.kind !== "ok") {
    if (df.drained && d.hold) await d.hold.resume(df.op);
    await updateState(d.files, w(d), (x) => ({ state: { ...x, deferred: undefined }, out: undefined }));
    return settingsText.deferredDropped(short(df.sha));
  }
  const base = baselineOf(d);
  const composed = holdBack(val.value.doc, base.doc, df.held);
  const g = d.hold ? d.hold.gate(changedKeys(base.doc, composed), d.hold.drained()) : { phase: "applying" as const };
  if (g.phase === "waiting") {
    phase(d, op, "waiting", settingsText.deferredWaitingUntil(g.until));
    return "";
  }
  if (g.phase === "draining") {
    phase(d, op, "draining", settingsText.deferredPausing);
    if (!df.drained && d.hold) {
      const why = await d.hold.drain(df.op);
      if (why) return settingsText.deferredDrainFailed(short(df.sha), why);
      await updateState(d.files, w(d), (x) => ({ state: { ...x, deferred: x.deferred ? { ...x.deferred, drained: true } : undefined }, out: undefined }));
    }
    return "";
  }
  const now = d.now();
  const ready = phase(d, op, "applying");
  applyInForce(d, val.value, base.doc, composed, df.held, now, ready.id);
  if (df.drained && d.hold) await d.hold.resume(df.op);
  if (!df.keep) endOp(d, op.id, "succeeded", { result: { sha: df.sha } });
  else if (s.waiting?.op === op.id) phase(d, readSettingsOp(d, op.id) ?? ready, s.waiting.phase);
  await updateState(d.files, w(d), (x) => ({ state: { ...x, inUse: df.sha, deferred: undefined }, out: undefined }));
  return settingsText.deferredApplied(short(df.sha));
}

async function refuse(d: SettingsDeps, op: Op, a: { repo: string; sha: string; etag?: string }, now: number, why: string): Promise<string> {
  endOp(d, op.id, "failed", { why: settingsText.commitNotValid(short(a.sha), why) });
  d.events.write({ type: "settings.invalid", actor: "taskbox", subject: "settings", op: op.id, text: settingsText.commitNotUsed(short(a.sha), why).slice(0, 240), data: { sha: a.sha } });
  await updateState(d.files, w(d), (s) => ({ state: { ...s, repo: a.repo, head: { sha: a.sha, ...(a.etag ? { etag: a.etag } : {}), readAt: now }, problem: { sha: a.sha, why: why.slice(0, 240), at: now }, waiting: undefined }, out: undefined }));
  return settingsText.commitNotValidLog(short(a.sha), why);
}

function readStateOr(d: Pick<SettingsDeps, "files" | "rootUid">): SettingsState {
  const r = readState(d.files, d.rootUid);
  if (r.kind === "bad") throw new Error(settingsText.stateUnreadable(r.why));
  return r.kind === "ok" ? r.value : { v: 1 };
}

async function repoFor(d: SettingsDeps): Promise<string | { why: string }> {
  const named = d.boxKeys()?.settingsRepo;
  if (typeof named === "string" && REPO.test(named)) return named;
  const base = baselineOf(d).doc;
  const org = typeof base.org === "string" ? base.org : undefined;
  const NAME = { why: settingsText.repoUnknown };
  if (!org) return NAME;
  const r = await d.ask({ ask: "runner-repos", org });
  if (!r.ok) return { why: settingsText.runnerReposUnreadable(r.why) };
  const release = typeof base.releaseRepo === "string" ? `${org}/${base.releaseRepo}` : undefined;
  const found = findSettingsRepo(((r as { repos?: unknown }).repos as string[] | undefined) ?? [], release);
  if (!("repo" in found)) return "several" in found ? { why: settingsText.runnerReposSeveral(found.several.join(", ")) } : NAME;
  await d.setBoxKeys({ settingsRepo: found.repo });
  d.events.write({ type: "settings.repo", actor: "taskbox", subject: "settings", text: settingsText.repoFound(found.repo), data: { repo: found.repo } });
  return found.repo;
}

export async function readHead(d: SettingsDeps): Promise<string> {
  const now = d.now();
  const s = readStateOr(d);
  const repo = await repoFor(d);
  if (typeof repo !== "string") {
    await updateState(d.files, w(d), (x) => ({ state: { ...x, problem: { why: repo.why, at: now }, readNow: undefined }, out: undefined }));
    return settingsText.settingsLine(repo.why);
  }
  const etag = s.repo === repo && !s.readNow ? s.head?.etag : undefined;
  const a: Asked = await d.ask({ ask: "settings-files", repo, box: d.box, ...(etag ? { etag } : {}) });
  if (!a.ok) {
    await updateState(d.files, w(d), (x) => ({ state: { ...x, problem: { ...(x.problem?.sha ? { sha: x.problem.sha } : {}), why: settingsText.repoUnreadable(a.why).slice(0, 240), at: now }, readNow: undefined }, out: undefined }));
    return settingsText.repoUnreadableLog(a.why);
  }
  const got = a as { unchanged?: boolean; sha?: string; etag?: string; product?: string; overlay?: string };
  await reraise(d);
  const known = got.unchanged || (s.repo === repo && [s.inUse, s.waiting?.sha, s.problem?.sha, s.passed].includes(got.sha));
  if (known) {
    await updateState(d.files, w(d), (x) => ({ state: { ...x, head: got.unchanged ? (x.head ? { ...x.head, readAt: now } : undefined) : { sha: got.sha!, ...(got.etag ? { etag: got.etag } : {}), readAt: now }, ...(x.problem && !x.problem.sha ? { problem: undefined } : {}), readNow: undefined }, out: undefined }));
    return "";
  }
  await updateState(d.files, w(d), (x) => ({ state: { ...x, readNow: undefined }, out: undefined }));
  return takeCommit(d, { repo, sha: got.sha!, ...(got.etag ? { etag: got.etag } : {}), ...(got.product !== undefined ? { product: got.product } : {}), ...(got.overlay !== undefined ? { overlay: got.overlay } : {}) });
}

// A confirm lost while its commit waits is raised again within 24 hours of the first ask.
// After that the commit lapses: its op ends and it is passed over until a newer one comes.
async function reraise(d: SettingsDeps): Promise<void> {
  const s = readStateOr(d);
  const wt = s.waiting;
  if (!wt || wt.phase !== "needs-confirm") return;
  const now = d.now();
  if (wt.askedAt !== undefined && (now - wt.askedAt >= LAPSE_MS || now < wt.askedAt)) {
    await dropConfirm(d, wt.pending);
    endOp(d, wt.op, "failed", { why: settingsText.lapsedWhy });
    d.events.write({ type: "settings.lapsed", actor: "taskbox", subject: "settings", op: wt.op, text: settingsText.lapsedEvent(short(wt.sha)), data: { sha: wt.sha } });
    await updateState(d.files, w(d), (x) => ({ state: x.waiting?.sha === wt.sha ? { ...x, waiting: undefined, passed: wt.sha } : x, out: undefined }));
    return;
  }
  const p = readPending(d.state.pending, d.rootUid);
  const at = await d.moment();
  if (p.kind === "ok" && live(p.value, at).some((x) => x.id === wt.pending)) return;
  const v = readValidated(d.files, wt.sha, d.rootUid);
  if (v.kind !== "ok") return;
  const id = await raiseConfirm(d, v.value, wt.changes.filter((c) => !wt.appliedBy || c.tier === 1), wt.appliedBy ?? "taskbox", wt.op);
  if (id) await updateState(d.files, w(d), (x) => ({ state: x.waiting?.sha === wt.sha ? { ...x, waiting: { ...x.waiting, pending: id.id, shown: id.shown, askedAt: x.waiting.askedAt ?? now } } : x, out: undefined }));
}

export async function applySigned(d: SettingsDeps, sha: string, actor: string): Promise<Answer> {
  const s = readStateOr(d);
  const wt = s.waiting;
  if (!wt || wt.sha !== sha) return { ok: false, code: "not-found", said: settingsText.applyNothingWaits(short(sha)) };
  if (wt.phase === "needs-confirm") return { ok: false, code: "needs-confirm", said: settingsText.applyWaitsAlready(short(sha)), op: wt.op };
  const v = readValidated(d.files, sha, d.rootUid);
  if (v.kind !== "ok") return { ok: false, code: "failed", said: settingsText.applyCantRead(short(sha)) };
  const base = baselineOf(d);
  const first = wt.changes.filter((c) => c.tier === 1);
  const second = wt.changes.filter((c) => c.tier === 2);
  let held = first.map((c) => c.path);
  let next = holdBack(v.value.doc, base.doc, held);
  if (docProblem(next) !== undefined) {
    // The second tier can't stand without the first: all of it waits for confirm together.
    held = wt.changes.map((c) => c.path);
    next = base.doc;
  }
  const now = d.now();
  const through = wt.changes.filter((c) => !held.includes(c.path));
  let now_ = true;
  if (through.length) {
    d.events.write({ type: "settings.applied", actor, subject: "settings", op: wt.op, text: settingsText.applyApproverApplied(short(sha), through.map((c) => c.path).join(", ")).slice(0, 240), data: { sha, paths: through.map((c) => c.path) } });
    if (!held.length) await updateState(d.files, w(d), (x) => ({ state: { ...x, waiting: undefined }, out: undefined }));
    now_ = await applyOrDefer(d, v.value, base.doc, next, held, now, wt.op, held.length > 0);
  }
  if (!held.length) {
    if (now_) {
      endOp(d, wt.op, "succeeded", { result: { sha } });
      await updateState(d.files, w(d), (x) => ({ state: { ...x, inUse: sha, waiting: undefined }, out: undefined }));
    }
    return { ok: true, said: settingsText.applyAppliedText(now_ ? settingsText.applyApplied : settingsText.applyApprovedWindow, short(sha), second.map((c) => c.path).join(", ")).slice(0, 240), op: wt.op };
  }
  const waitFor = wt.changes.filter((c) => held.includes(c.path));
  const id = await raiseConfirm(d, v.value, waitFor, actor, wt.op);
  if (!id) return { ok: false, code: "failed", said: settingsText.applyTooManyWait, op: wt.op };
  const op = readSettingsOp(d, wt.op);
  if (op?.state === "running") phase(d, op, "needs-confirm", settingsText.applyFirstTierWait(waitFor.length, waitFor.length === 1 ? "" : "s"));
  await updateState(d.files, w(d), (x) => ({ state: { ...x, ...(through.length ? { inUse: sha } : {}), waiting: { ...wt, phase: "needs-confirm", pending: id.id, shown: id.shown, askedAt: now, appliedBy: actor, changes: waitFor } }, out: undefined }));
  return { ok: false, code: "needs-confirm", said: settingsText.applyWaitText(through.length ? settingsText.applyAppliedThrough(through.map((c) => c.path).join(", ")) : "", waitFor.map((c) => c.path).join(", "), waitFor.length === 1 ? "s" : "").slice(0, 240), op: wt.op };
}

export async function takeConfirmed(d: SettingsDeps): Promise<string[]> {
  const s = readStateOr(d);
  if (!s.confirmed?.length) return [];
  const lines: string[] = [];
  const now = d.now();
  let next: SettingsState = { ...s, confirmed: undefined };
  for (const c of s.confirmed) {
    const wt = next.waiting;
    if (!wt || wt.sha !== c.sha || wt.pending !== c.pending) {
      lines.push(settingsText.confirmCameLate(short(c.sha)));
      continue;
    }
    if (!c.yes) {
      endOp(d, wt.op, "cancelled", { why: settingsText.confirmRefusedBy(c.by) });
      d.events.write({ type: "settings.passed", actor: c.by, subject: "settings", op: wt.op, text: settingsText.confirmRefusedGuarded(short(c.sha)), data: { sha: c.sha } });
      next = { ...next, waiting: undefined, passed: c.sha };
      continue;
    }
    const v = readValidated(d.files, c.sha, d.rootUid);
    const why = v.kind === "ok" ? docProblem(v.value.doc) : settingsText.confirmCantBeRead;
    if (v.kind !== "ok" || why) {
      endOp(d, wt.op, "failed", { why: settingsText.confirmCantApply(short(c.sha), why) });
      next = { ...next, waiting: undefined, problem: { sha: c.sha, why: settingsText.confirmItCantApply(why).slice(0, 240), at: now } };
      continue;
    }
    // The yes is to the words confirm showed. If the words differ now, nothing applies and confirm asks again.
    const now_ = guardedChanges(baselineOf(d).doc, v.value.doc).filter((x) => !x.narrows);
    if (!wt.shown || shownOf(confirmShows(v.value, now_)) !== wt.shown) {
      const id = now_.length && !confirmTooBig(v.value, now_) ? await raiseConfirm(d, v.value, now_, wt.appliedBy ?? "taskbox", wt.op) : undefined;
      if (!id) {
        endOp(d, wt.op, "failed", { why: settingsText.confirmChangedAgainst(short(c.sha)) });
        next = { ...next, waiting: undefined, passed: c.sha };
        lines.push(settingsText.confirmNoLongerMatches(short(c.sha)));
        continue;
      }
      d.events.write({ type: "settings.waiting", actor: "taskbox", subject: "settings", op: wt.op, text: settingsText.confirmChangedSince(short(c.sha)), data: { sha: c.sha, paths: now_.map((x) => x.path) } });
      next = { ...next, waiting: { ...wt, changes: now_, pending: id.id, shown: id.shown } };
      lines.push(settingsText.confirmAsksAgain(short(c.sha)));
      continue;
    }
    d.events.write({ type: "settings.applied", actor: c.by, subject: "settings", op: wt.op, text: settingsText.confirmConfirmedApplied(short(c.sha), wt.changes.map((x) => x.path).join(", ")).slice(0, 240), data: { sha: c.sha, paths: wt.changes.map((x) => x.path) } });
    await updateState(d.files, w(d), (x) => ({ state: { ...x, waiting: undefined, confirmed: undefined }, out: undefined }));
    if (await applyOrDefer(d, v.value, baselineOf(d).doc, v.value.doc, [], now, wt.op, false, wt.first)) {
      endOp(d, wt.op, "succeeded", { result: { sha: c.sha } });
      next = { ...next, waiting: undefined, inUse: c.sha, problem: undefined };
      lines.push(settingsText.confirmAppliedLog(short(c.sha)));
    } else {
      next = { ...next, waiting: undefined, problem: undefined };
      lines.push(settingsText.confirmWindowLog(short(c.sha)));
    }
  }
  await updateState(d.files, w(d), (x) => ({ state: { ...x, confirmed: undefined, waiting: next.waiting, ...(next.inUse ? { inUse: next.inUse } : {}), ...(next.passed ? { passed: next.passed } : {}), ...(next.problem !== s.problem ? { problem: next.problem } : {}) }, out: undefined }));
  return lines;
}

export async function passOver(d: SettingsDeps, why: string): Promise<SettingsState["waiting"]> {
  const s = readStateOr(d);
  const wt = s.waiting;
  if (!wt) return undefined;
  await dropConfirm(d, wt.pending);
  await updateState(d.files, w(d), (x) => ({ state: x.waiting?.sha === wt.sha ? { ...x, waiting: undefined, passed: wt.sha } : x, out: undefined }));
  d.events.write({ type: "settings.passed", actor: "taskbox", subject: "settings", op: wt.op, text: settingsText.confirmPassedOver(short(wt.sha), why).slice(0, 240), data: { sha: wt.sha } });
  return wt;
}
