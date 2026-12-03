// The update and rollback ops over an UpdateEnv: the env has every effect; order, cancel points, point of no return and failure handling are here (test/update-run.test.ts).
// After the swap a failed proof goes back and marks the release bad; the rollback watcher does the same if this child can't.
import type { Report } from "../core/child.ts";
import type { Json } from "../core/statement.ts";
import { bare, type Channel, compareVersions, describeStatement, type Statement, type Verdict } from "../release.ts";
import { type Listed, offChannel, pick } from "./pick.ts";
import { judge, type BeatName, type Proof, type Signals } from "./prove.ts";
import { holdAfterRollback, type InstallRecord, markBad } from "./records.ts";
import type { Marks } from "./records.ts";
import { update } from "../copy/index.ts";

export const UPDATE_PHASES = ["resolving", "downloading", "verifying", "planning", "draining", "installing", "swap", "proving", "installed"];
export const ROLLBACK_PHASES = ["draining", "swap", "proving", "rolled-back"];
export const PROVE_POLL_MS = 15_000;
export const DRAIN_POLL_MS = 5_000;

export interface UpdateParams {
  to?: string;
  repair?: boolean;
  force?: boolean;
  timeout?: string;
  auto?: boolean;
}
export interface RollbackParams {
  signed?: boolean;
  to?: string;
  force?: boolean;
  timeout?: string;
}

export interface Downloaded {
  statement: Uint8Array;
  signature: Uint8Array;
  tarball: string;
  tarballSha256: string;
  assets: Record<string, { path: string; sha256: string }>;
  revokes?: Uint8Array;
}

export interface Running {
  version: string;
  dir: string;
  record?: InstallRecord;
}

export interface Stage {
  dir: string;
}

export interface UpdateEnv {
  // Monotonic ms, so a step of the wall clock never ends or holds an update.
  clock(): number;
  sleep(ms: number): Promise<void>;
  report(r: Report): void;
  log(line: string): void;
  live(): boolean;
  running(): Running;
  channel(): Channel;
  marks(): Marks;
  saveMarks(m: Marks): void;
  list(): Promise<Listed[]>;
  download(version: string, progress: (bytes: number) => void): Promise<Downloaded>;
  // named: the update names this version, so it is installed even off the box's channel.
  verify(d: Downloaded, o: { want: string; repair: boolean; named: boolean }): Promise<Verdict>;
  stage(d: Downloaded, s: Statement): Promise<Stage | { why: string }>;
  plan(stage: Stage, s: Statement): Promise<{ lines: string[]; problem?: string }>;
  drain(o: { force: boolean; deadline?: number }): Promise<string | undefined>;
  drained(): "drained" | "draining" | "gone";
  hold(): string | undefined;
  resume(): Promise<void>;
  install(stage: Stage, s: Statement, d: Downloaded): Promise<string>;
  placeWatch(o: { version: string; to: string; back: string }): Promise<void>;
  swap(to: string): Promise<void>;
  baseline(): Promise<Record<string, string>>;
  need(): BeatName[];
  testJob(): boolean;
  paused?(): string | undefined;
  signals(o: { swappedAt: number; before: Record<string, string> }): Promise<Signals>;
  watchDeadline(): number | undefined;
  endWatch(): Promise<void>;
  goBack(o: { to: string; why: string }): Promise<string | undefined>;
  ended(dir: string, how: InstallRecord["ended"], why?: string): void;
  rollbackSettings(record: InstallRecord | undefined): Promise<string | undefined>;
}

type Ended = { state: "succeeded" | "failed" | "cancelled"; why?: string; result?: Record<string, Json> };
class Stop extends Error {
  constructor(readonly end: Ended) {
    super(end.why ?? end.state);
  }
}
const fail = (why: string): never => {
  throw new Stop({ state: "failed", why: why.slice(0, 240) });
};

function phase(e: UpdateEnv, p: string, text?: string): void {
  e.report({ phase: p, ...(text ? { progress: { text: text.slice(0, 120) } } : {}) });
}
const say = (e: UpdateEnv, text: string) => e.report({ progress: { text: text.replace(/[^\x20-\x7e]/g, " ").slice(0, 120) } });
const event = (e: UpdateEnv, type: string, text: string, data?: Record<string, Json>) => e.report({ event: { type, text: text.slice(0, 240), ...(data ? { data } : {}) } });

function checkLive(e: UpdateEnv, resumeAfter: boolean): Promise<void> | void {
  if (e.live()) return;
  return (async () => {
    if (resumeAfter) await e.resume();
    throw new Stop({ state: "cancelled", why: update.runCancelled });
  })();
}

export const HELD_MS = 60 * 60_000;

// A workspace holding the box is waited for before the box is paused; past the deadline the op ends and the box resumes.
async function heldPast(e: UpdateEnv, what: string, until: number, paused: boolean): Promise<boolean> {
  const held = e.hold();
  if (!held) return false;
  say(e, update.runHeldBy(what, held));
  if (e.clock() < until) return true;
  if (paused) await e.resume();
  const ws = /^workspace ([A-Za-z0-9-]+)/.exec(held)?.[1];
  return fail(update.runHeldPast(what, held, ws ? update.runWorkspaceEnd(ws) : ""));
}

// With --force the box stops what is left at the deadline; an auto-update gives up, resumes and tries next window, never stopping a running job.
async function drainPhase(e: UpdateEnv, what: string, o: { force?: boolean; timeout?: number; giveUp?: boolean }): Promise<void> {
  const deadline = o.timeout !== undefined ? e.clock() + o.timeout : undefined;
  const until = o.timeout ? e.clock() + o.timeout : e.clock() + HELD_MS;
  while (await heldPast(e, what, until, false)) {
    await checkLive(e, false);
    await e.sleep(DRAIN_POLL_MS);
  }
  const why = await e.drain({ force: o.force === true, ...(deadline !== undefined ? { deadline } : {}) });
  if (why) fail(update.runDrainFailed(why));
  for (;;) {
    await checkLive(e, true);
    const d = e.drained();
    const held = await heldPast(e, what, until, true);
    if (d === "drained" && !held) return;
    if (d === "gone") {
      throw new Stop({ state: "cancelled", why: update.runDrainResumed });
    }
    if (deadline !== undefined && o.giveUp && e.clock() >= deadline) {
      await e.resume();
      fail(update.runDrainNoFinish);
    }
    await e.sleep(DRAIN_POLL_MS);
  }
}

async function provePhase(e: UpdateEnv, o: { swappedAt: number; before: Record<string, string>; proveMs: number }): Promise<Proof> {
  for (;;) {
    const s = await e.signals({ swappedAt: o.swappedAt, before: o.before });
    const paused = e.paused?.();
    const p = judge({ swappedAt: o.swappedAt, now: e.clock(), need: e.need(), before: o.before, proveMs: o.proveMs, watchDeadline: e.watchDeadline(), testJob: e.testJob(), ...(paused ? { paused } : {}), s });
    if (p.kind !== "wait") return p;
    say(e, p.text);
    await e.sleep(PROVE_POLL_MS);
  }
}

export async function runUpdate(e: UpdateEnv, p: UpdateParams, o: { proveMs: number; delayHours?: number; resumeAt?: { phase: string; to: string; back: string; version: string; swappedAt: number } }): Promise<Ended> {
  try {
    if (o.resumeAt) return await afterSwap(e, { ...o.resumeAt, proveMs: o.proveMs, before: await e.baseline() });
    const cur = e.running();
    phase(e, "resolving", update.runReadingReleases);
    const listed = await e.list().catch((x: Error) => fail(update.runReleasesUnreadable(String(x?.message ?? x).slice(0, 120))));
    const picked = pick({ listed, installed: cur.version, channel: e.channel(), marks: e.marks(), ...(p.to !== undefined ? { to: p.to } : {}), ...(p.repair ? { repair: true } : {}), ...(p.auto ? { auto: { now: e.clock(), delayHours: o.delayHours ?? 0 } } : {}) });
    if (picked.kind === "refuse") fail(picked.why);
    if (picked.kind === "none") return { state: "succeeded", why: picked.why, result: { installed: cur.version, took: null } };
    const version = (picked as { version: string }).version;
    if (p.to !== undefined && offChannel(version, e.channel())) say(e, update.runOffChannel(version));
    await checkLive(e, false);
    phase(e, "downloading", update.runDownloading(version));
    const d = await e.download(version, (bytes) => say(e, update.runDownloadProgress(version, Math.round(bytes / 1e6)))).catch((x: Error) => fail(update.runDownloadFailed(version, String(x?.message ?? x).slice(0, 120))));
    await checkLive(e, false);
    phase(e, "verifying", update.runChecking(version));
    const v = await e.verify(d, { want: version, repair: p.repair === true, named: p.to !== undefined });
    if (!v.ok) fail(update.runNotInstalled(version, v.why));
    const s = (v as { statement: Statement }).statement;
    const st = await e.stage(d, s);
    if ("why" in st) fail(update.runNotInstalled(version, st.why));
    const stage = st as Stage;
    event(e, "update.verified", update.runVerifiedEvent(version, (v as { signer?: string }).signer ?? update.runPinnedKey), { version, sha256: s.sha256 });
    await checkLive(e, false);
    phase(e, "planning", update.runPlanning);
    const plan = await e.plan(stage, s);
    if (plan.problem) fail(update.runSettingsCantRun(version, plan.problem));
    for (const l of [...describeStatement(s), ...plan.lines].slice(0, 20)) e.log(l);
    await checkLive(e, false);
    phase(e, "draining", update.runDraining);
    const timeout = p.timeout !== undefined ? durationMs(p.timeout) : undefined;
    await drainPhase(e, update.runUpdateWhat(version), { ...(p.force ? { force: true } : {}), ...(timeout !== undefined ? { timeout } : {}), ...(p.auto ? { giveUp: true } : {}) });
    await checkLive(e, true);
    phase(e, "installing", update.runInstalling(version));
    let dir: string;
    try {
      dir = await e.install(stage, s, d);
      await e.placeWatch({ version, to: dir, back: cur.dir });
    } catch (x) {
      await e.resume();
      return fail(update.runCouldntInstall(version, String((x as Error)?.message ?? x).slice(0, 160)));
    }
    await checkLive(e, true);
    phase(e, "swap", update.runSwapping(version));
    const swappedAt = e.clock();
    const before = await e.baseline();
    try {
      await e.swap(dir);
    } catch (x) {
      // The link didn't move: the box runs what it ran. The watcher, placed for nothing, goes.
      await e.endWatch().catch(() => {});
      await e.resume();
      return fail(update.runSwapFailed(version, cur.version, String((x as Error)?.message ?? x).slice(0, 120)));
    }
    event(e, "update.swapped", update.runSwappedEvent(version, cur.version), { version, from: cur.version });
    return await afterSwap(e, { version, to: dir, back: cur.dir, swappedAt, before, proveMs: o.proveMs, from: cur.version });
  } catch (x) {
    if (x instanceof Stop) return x.end;
    throw x;
  }
}

async function afterSwap(e: UpdateEnv, o: { version: string; to: string; back: string; swappedAt: number; before: Record<string, string>; proveMs: number; from?: string }): Promise<Ended> {
  phase(e, "proving", update.runProving);
  const proof = await provePhase(e, o);
  if (proof.kind === "pass") {
    await e.endWatch();
    e.ended(o.to, "installed");
    phase(e, "installed", proof.text);
    await e.resume();
    const waived: Record<string, Json> = proof.waived?.length ? { waived: proof.waived } : {};
    event(e, "update.proved", update.runProvedEvent(o.version, proof.text), { version: o.version, evidence: proof.evidence, ...waived });
    return { state: "succeeded", why: update.runProvedWhy(proof.text), result: { installed: o.version, ...(o.from ? { from: o.from } : {}), evidence: proof.evidence, ...waived } };
  }
  const why = (proof as { why: string }).why;
  event(e, "update.proof-failed", update.runProofFailedEvent(o.version, why), { version: o.version, evidence: (proof as { evidence: string[] }).evidence });
  const back = await e.goBack({ to: o.back, why });
  e.saveMarks(markBad(e.marks(), o.version, why, e.clock()));
  e.ended(o.to, "failed", why);
  if (back) return { state: "failed", why: update.runGoBackFailed(o.version, why, back).slice(0, 240) };
  await e.resume();
  return { state: "failed", why: update.runRolledBackWhy(o.from ?? update.runInstallBefore, why).slice(0, 240), result: { installed: o.from ?? null, bad: o.version } };
}

export interface RollbackEnv extends UpdateEnv {
  kept(): { version: string; dir: string; record?: InstallRecord }[];
}

// The kept install a rollback goes back to: the one named, else the newest older than the running one, never one the box rolled back from.
export function rollbackTarget<K extends { version: string; record?: { ended: string } }>(kept: K[], running: string, to?: string): K | string {
  if (to !== undefined) return kept.find((k) => k.version === bare(to)) ?? update.rollbackNotKept(bare(to));
  const left = kept.filter((k) => k.record?.ended !== "rolled-back" && k.record?.ended !== "failed");
  const t = left.find((k) => compareVersions(k.version, running) < 0) ?? left[0];
  if (t) return t;
  const from = kept.map((k) => k.version);
  return from.length ? update.rollbackNothingAfter(from.join(" and ")) : update.rollbackNothing;
}

export async function runRollback(e: RollbackEnv, p: RollbackParams): Promise<Ended> {
  try {
    const cur = e.running();
    const target = rollbackTarget(e.kept(), cur.version, p.to);
    if (typeof target === "string") fail(target);
    const t = target as Exclude<typeof target, string>;
    phase(e, "draining", update.rollbackDraining(t.version));
    const timeout = p.timeout !== undefined ? durationMs(p.timeout) : undefined;
    await drainPhase(e, update.runRollbackWhat(t.version), { ...(p.force ? { force: true } : {}), ...(timeout !== undefined ? { timeout } : {}) });
    await checkLive(e, true);
    phase(e, "swap", update.rollbackSwapping(t.version));
    const settled = await e.rollbackSettings(t.record);
    if (settled) {
      await e.resume();
      fail(update.rollbackSettingsFailed(t.version, settled));
    }
    const back = await e.goBack({ to: t.dir, why: update.rollbackReason(t.version) });
    if (back) {
      await e.resume();
      fail(update.rollbackFailed(t.version, back));
    }
    // An admin's rollback at the box holds auto-update below the release left; a signed one doesn't,
    // so the next window goes forward again.
    if (!p.signed) e.saveMarks(holdAfterRollback(e.marks(), cur.version));
    if (cur.record) e.ended(cur.dir, "rolled-back", update.rollbackEnded(t.version));
    phase(e, "proving", update.rollbackProving(t.version));
    const swappedAt = e.clock();
    const proof = await provePhase(e, { swappedAt, before: {}, proveMs: 0 });
    phase(e, "rolled-back", proof.kind === "pass" ? update.rollbackRuns(t.version) : update.rollbackRunsBut(t.version, (proof as { why: string }).why));
    await e.resume();
    event(e, "update.rolled-back", update.rollbackEvent(cur.version, t.version, p.signed ? update.rollbackTailSigned : update.rollbackTailHeld(cur.version)), { from: cur.version, to: t.version });
    return { state: proof.kind === "pass" ? "succeeded" : "failed", ...(proof.kind === "pass" ? {} : { why: update.rollbackBackOnBut(t.version, (proof as { why: string }).why) }), result: { installed: t.version, from: cur.version } };
  } catch (x) {
    if (x instanceof Stop) return x.end;
    throw x;
  }
}

export function durationMs(v: string): number | undefined {
  const m = /^(\d{1,6})(s|m|h)$/.exec(v);
  if (v === "0") return undefined;
  if (!m) return undefined;
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
}
