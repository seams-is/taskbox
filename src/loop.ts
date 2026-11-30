// The runner loop: one fresh VM per job, deleted after it. Runs as ci, in ci's login session.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hhmm, within } from "./clock.ts";
import { GUARD_TICK_MS, type GuardRecord, readGuard, tunAddress } from "./guard.ts";
import { appendJob, type JobRecord, jobOfVm, newJobId, stopJob, type Phases, runnerNameFor, runnerResult, vmOfJob, type Wait } from "./jobs.ts";
import { allOk, type Check, type CheckContext, diskNeed, freeGB, loginSessions, publicAddresses, runChecks, screenSharingOn, screenSharingSeen, sharingOff } from "./checks.ts";
import { rows } from "./rows/index.ts";
import { bootId, monoNow } from "./core/boot.ts";
import { eventLog } from "./core/events.ts";
import { loopState, rootStateOf } from "./core/paths.ts";
import { afterEnd, beforeStart, type GuestAccess, type JobHook, jobStarted, runnerEnded, type TokenSource, withHookFields } from "./core/hooks.ts";
import { jobHooks } from "./hooks/index.ts";
import type { Config, Installed, Kind, Paths } from "./config.ts";
import { awayOf, budgetOf, DEFAULT_SIZE, keepsOf, forKind, forSize, sizeOf, sizesOf, sizeWord, smallestSize, KIND_WORD, kindsOf, labelsFor, MACOS_MAX, pathsForKind, readJson, readStateJson, releaseRepoOf, timingsOf, vmsAtMostOf } from "./config.ts";
import { guestOf } from "./guest.ts";
import { recordAgreement } from "./net/agree.ts";
import { verdictWords } from "./net/words.ts";
import { installedCommit, peerTargets, PROOF_RETRY_MS, proofHolds, proofResult, proofScript, proofTargets, readProof, writeProof } from "./proof.ts";
import { type KindChooser, type Occupant, QUEUE_POLL_MS, schedule, type Turn } from "./kinds.ts";
import type { KindHistory } from "./scheduler.ts";
import { NoSource, type JobSource } from "./source.ts";
import { type GitHub, repoMissing } from "./github.ts";
import { RunnerChain } from "./ghfail.ts";
import { beatFor, RESTARTS_WINDOW_MS, staleBeat } from "./beat.ts";
import { holdsLine } from "./sizes.ts";
import { MAX_SAMPLES, plausible, SAMPLE_EVERY_MS, SAMPLE_LIMIT_MS, summarise, type UsageSample } from "./usage.ts";
import { closedNow, recordStart, v2Seen } from "./pfstarts.ts";
import { readLoop } from "./watch.ts";
import { heldOf, holdReason, isHeld, lessHeld, roomHeld, type WorkspacesNow } from "./held.ts";
import { readKick } from "./loopwatch.ts";
import type { Log } from "./log.ts";
import { type Memory, memoryShort, memoryShortWhileUp, type Pressure, pressureWord, readLogicalCpus, readMemory } from "./memory.ts";
import { clean, mirrorPull, PullRecorder, pullLine, readPull, writeReady } from "./progress.ts";
import { askLoop, type AskSteps, readAsk, takeAsk } from "./loopask.ts";
import { trialOf } from "./trialresult.ts";
import { listedReleases, pick } from "./update/pick.ts";
import { channelOf } from "./release.ts";
import { type TrialEnv, type TrialResult, tryRelease } from "./trial.ts";
import { publicRelease, TARBALL_LIMIT } from "./hop.ts";
import { verifyRelease, type VerifyDeps } from "./release.ts";
import { readInstallRecord } from "./update/records.ts";
import { linkTarget } from "./layout.ts";
import { readInForce, settingsFilesForApp } from "./settings/inforce.ts";
import { updateOf } from "./settings/update.ts";
import { sourceStep } from "./sourcefail.ts";
import type { Snapshot } from "./source.ts";
import { mirrorJson } from "./shared.ts";
import { controlGate, downAtNote, type Gate, readStartedHere } from "./availability.ts";
import { readBeat, watchPaths } from "./guardwatch.ts";
import type { Sys } from "./sys.ts";
import { engineFor, IMAGE_GONE, type NetPolicy, type VmEngine } from "./vm.ts";
import { cloneSource, runnerEnvScript, type ToolsDeps, toolsOn, toolsStep } from "./tools/inloop.ts";

export const RESTART = 75;
export { GUEST_IMAGE_PASSWORD } from "./guest.ts";

export interface LoopDeps {
  sys: Sys;
  cfg: Config;
  paths: Paths;
  gh: GitHub;
  log: Log;
  checks: CheckContext;
  slot: number;
  prestart?: (c: CheckContext) => Promise<Check[]>;
  sharing?: () => Promise<{ status: string }>;
  memory?: () => Promise<Memory>;
  imageCheck?: () => string | undefined;
  engine?: VmEngine;
  chooseKind?: KindChooser;
  source?: JobSource;
  proveLinux?: () => Promise<{ ok: boolean; detail: string }>;
  tryRelease?: (version: string) => Promise<TrialResult>;
  box?: Slots;
  relabel?: () => boolean;
  chain?: RunnerChain;
  onStale?: () => void;
  workspaces?: () => WorkspacesNow;
  hooks?: JobHook[];
  tokens?: TokenSource;
  tools?: ToolsDeps;
}

export interface VmWindow {
  slot: number;
  what: "start" | "stop";
  from: number;
  to?: number;
}

export const GATE_CEILING_MS = 45 * 60_000;
// Not 0, so launchd's KeepAlive starts it again.
export const SELF_CHECK_MS = 60_000;
export const STALE_EXIT = 3;
export interface SelfWatch {
  live: Set<number>;
  started: boolean;
  lastTick: number | null;
  halted: () => boolean;
}
export function checkSelf(d: Pick<LoopDeps, "paths" | "sys" | "log" | "onStale">, w?: SelfWatch): boolean {
  const now = d.sys.now();
  if (w) {
    const gap = w.lastTick === null ? 0 : now - w.lastTick;
    w.lastTick = now;
    // After the Mac slept or the clock jumped, every beat looks old: judge on the next tick.
    if (gap > 2 * SELF_CHECK_MS) return false;
    if (w.halted()) return false;
  }
  const loop = readLoop(d.paths.loopState);
  const st = staleBeat(loop, now, w ? (w.started ? [...w.live].map(String) : ["1"]) : undefined);
  if (!st) return false;
  d.log.write(`the loop stopped moving (slot ${st.slot}, ${st.beat.phase}), so it restarts itself`);
  countRestart(d.paths, now);
  (d.onStale ?? (() => process.exit(STALE_EXIT)))();
  return true;
}

export function countRestart(p: Paths, now: number, extra: Record<string, unknown> = {}): void {
  const loop = readLoop(p.loopState);
  const fresh = loop.selfRestartSince === undefined || now - loop.selfRestartSince > RESTARTS_WINDOW_MS;
  writeLoopState(p, { selfRestartCount: fresh ? 1 : (loop.selfRestartCount ?? 0) + 1, selfRestartSince: fresh ? now : loop.selfRestartSince, ...extra });
}

export function noteGuardRestart(d: Pick<LoopDeps, "paths" | "log"> & { rootUid?: number }, now: number): void {
  const k = readKick(d.paths, d.rootUid ?? 0);
  if (!k || k.at <= (readLoop(d.paths.loopState).watchKickSeen ?? 0)) return;
  if (!k.ok) {
    d.log.write(`the guard tried to restart the loop at ${hhmm(k.at)}, and launchctl refused`);
    writeLoopState(d.paths, { watchKickSeen: k.at });
    return;
  }
  d.log.write(`the guard restarted the loop at ${hhmm(k.at)}: slot ${k.slot} hadn't moved since ${hhmm(k.beatAt)} (${k.phase})`);
  countRestart(d.paths, now, { watchKickSeen: k.at });
}

function noteSource(d: Pick<LoopDeps, "paths" | "sys" | "cfg">, s: Snapshot): void {
  const step = sourceStep(readLoop(d.paths.loopState), s, awayOf(d.cfg).sourceFailures);
  if (!step) return;
  writeLoopState(d.paths, { ...step.patch });
  if (step.failing)
    try {
      eventLog("loop", { dir: loopState(d.paths.state).events, owner: process.getuid?.() ?? 0 }, d.sys).write({ type: "job.source-failing", actor: "taskbox", text: `The job source couldn't be read ${awayOf(d.cfg).sourceFailures} times in a row (${step.patch.sourceWhy}), so the box chooses without it.` });
    } catch {}
}

// Ending on purpose: the guard's watcher leaves it alone. Past until, the guard ends the loop (passes/ending.ts).
export const ENDING_CLEANUP_MS = 15 * 60_000;
export function markEnding(d: Pick<LoopDeps, "paths" | "sys">): void {
  const loop = readLoop(d.paths.loopState);
  if (loop.endingAt !== undefined) return;
  const now = d.sys.now();
  const beats = Object.values(loop.slots ?? {}).flatMap((s) => (s.beat && s.beat.until > now ? [s.beat.until] : []));
  writeLoopState(d.paths, { endingAt: now, endingUntil: Math.max(now, ...beats) + ENDING_CLEANUP_MS });
}
export const GATE_POLL_MS = 2_000;

export class Slots {
  readonly held = new Map<number, Occupant>();
  readonly windows: VmWindow[] = [];
  private gate: number | undefined;
  // 0 for Softnet as root, RESTART for an error. Waiting VMs end; running jobs finish first.
  halt: number | undefined;
  readonly missing = new Set<Kind>();
  leakCheckAt = 0;
  leakChecking = false;
  leakSeen = new Set<string>();
  fatal: unknown;
  downloadGB = 0;
  readonly drained = new Set<number>();
  emptyFor: number | undefined;
  boot: string | undefined;
  holdShown: string | undefined;
  readonly fastAt: Partial<Record<Kind, number>> = {};
  readonly lastVmEnd: Partial<Record<Kind, number>> = {};
  readonly gaveWay: Partial<Record<Kind, number>> = {};
  readonly jobStarts: Partial<Record<Kind, { at: number; labels: string[] }[]>> = {};
  readonly gaveWayAt: Partial<Record<Kind, number>> = {};
  readonly sizeTimes: Record<string, { fastAt?: number; gaveWayAt?: number; lastEnd?: number }> = {};
  totalGB: number | undefined;
  logicalCpus: number | undefined;
  budgetShown: string | undefined;
  startedAt = 0;

  constructor(readonly count: number) {}

  history(kinds: Kind[], sizes?: (k: Kind) => string[]): Partial<Record<Kind, KindHistory>> {
    const out: Partial<Record<Kind, KindHistory>> = {};
    for (const k of kinds) {
      const has = [...this.held.values()].some((o) => o.kind === k);
      out[k] = { ...(this.fastAt[k] !== undefined ? { fastAt: this.fastAt[k] } : {}), ...(has ? {} : { noVmSince: this.lastVmEnd[k] ?? this.startedAt }), jobStarts: [...(this.jobStarts[k] ?? [])], ...(this.gaveWayAt[k] !== undefined ? { gaveWayAt: this.gaveWayAt[k] } : {}), sizes: this.sizesOf(k, sizes?.(k) ?? []) };
    }
    return out;
  }

  private sizesOf(k: Kind, names: string[]): NonNullable<KindHistory["sizes"]> {
    const out: NonNullable<KindHistory["sizes"]> = {};
    for (const n of names) {
      const t = this.sizeTimes[`${k}/${n}`] ?? {};
      const has = [...this.held.values()].some((x) => x.kind === k && (x.size ?? DEFAULT_SIZE) === n);
      out[n] = { ...(t.fastAt !== undefined ? { fastAt: t.fastAt } : {}), ...(t.gaveWayAt !== undefined ? { gaveWayAt: t.gaveWayAt } : {}), ...(has ? {} : { noVmSince: t.lastEnd ?? this.startedAt }) };
    }
    return out;
  }
  sizeTime(kind: Kind, size: string | undefined, what: "fastAt" | "gaveWayAt", now: number): void {
    const t = (this.sizeTimes[`${kind}/${size ?? DEFAULT_SIZE}`] ??= {});
    t[what] = now;
  }

  release(slot: number, now: number): void {
    const o = this.held.get(slot);
    this.held.delete(slot);
    if (o?.up && ![...this.held.values()].some((x) => x.kind === o.kind)) this.lastVmEnd[o.kind] = now;
    if (o?.up && ![...this.held.values()].some((x) => x.kind === o.kind && x.size === o.size)) (this.sizeTimes[`${o.kind}/${o.size ?? DEFAULT_SIZE}`] ??= {}).lastEnd = now;
  }

  jobStarted(kind: Kind, now: number, labels: string[]): void {
    this.jobStarts[kind] = [...(this.jobStarts[kind] ?? []), { at: now, labels }].filter((x) => now - x.at < 5 * 60_000).slice(-20);
  }

  others(me: number): Occupant[] {
    return [...this.held.values()].filter((o) => o.slot !== me);
  }

  othersUp(me: number): Occupant[] {
    return this.others(me).filter((o) => o.up);
  }

  // One VM start at a time, so each start's memory and disk check sees every VM before it,
  // and the guard's pf record in that time is this start's alone.
  async enter(me: number, sys: Sys, stopIf: () => boolean = () => false): Promise<(() => void) | undefined> {
    const until = sys.now() + GATE_CEILING_MS;
    while (this.gate !== undefined && this.gate !== me) {
      if (sys.now() > until || stopIf()) return undefined;
      await sys.sleep(GATE_POLL_MS);
    }
    this.gate = me;
    let out = false;
    return () => {
      if (out) return;
      out = true;
      if (this.gate === me) this.gate = undefined;
    };
  }

  gateHeld(): boolean {
    return this.gate !== undefined;
  }

  window(slot: number, what: "start" | "stop", now: number): (now: number) => void {
    const w: VmWindow = { slot, what, from: now };
    this.windows.push(w);
    if (this.windows.length > 50) this.windows.splice(0, this.windows.length - 50);
    return (t) => {
      w.to ??= t;
    };
  }
}

export const slotCount = (cfg: Config) => vmsAtMostOf(cfg);

export function kindDeps(d: LoopDeps, kind: Kind, size?: string): LoopDeps {
  const cfg = forSize(d.cfg, kind, size);
  const paths = pathsForKind(d.paths, kind);
  return { ...d, cfg, paths, checks: { ...d.checks, cfg, paths } };
}

export function servedKinds(d: { cfg: Config; paths: Paths }): Kind[] {
  return kindsOf(d.cfg).filter((k) => k === "macos" || existsSync(d.paths.runnerTarballLinux));
}

// A job VM no slot or proof records is deleted only on two looks in a row, so a VM a slot
// is naming as the list is read is never taken. Images are never touched.
export const LEAK_CHECK_MS = 10 * 60_000;
export async function cleanLeakedVms(d: LoopDeps & { box: Slots }): Promise<string[]> {
  const box = d.box;
  if (box.leakChecking) return [];
  box.leakChecking = true;
  box.leakCheckAt = d.sys.now();
  const gone: string[] = [];
  try {
    const t = engineOf(d);
    const owned = new Set([...box.held.values()].map((o) => o.name).filter((n): n is string => !!n));
    const seen = box.leakSeen;
    box.leakSeen = new Set();
    for (const vm of await t.list()) {
      if (!isJobVm(vm) || owned.has(vm.name)) continue;
      if (!seen.has(vm.name)) {
        box.leakSeen.add(vm.name);
        continue;
      }
      if ([...box.held.values()].some((o) => o.name === vm.name)) continue;
      await t.stop(vm.name, 10);
      const del = await t.delete(vm.name);
      if (del.code !== 0) {
        d.log.write(`could not remove a VM left from a job: ${vm.name}: ${del.stderr.trim().slice(0, 200)}`);
        continue;
      }
      d.log.write(`removed a VM left from a job: ${vm.name}`);
      gone.push(vm.name);
    }
  } catch (e) {
    d.log.write(`could not clean leaked VMs: ${(e as Error).message}`);
  } finally {
    box.leakChecking = false;
  }
  return gone;
}

export const isJobVm = (vm: { name: string; image?: unknown }) => !vm.image && vm.name.startsWith("job-");

export function vmName(_sys?: Sys): string {
  return vmOfJob(newJobId());
}

export const engineOf = (d: { sys: Sys; paths: Paths; cfg?: Config; engine?: VmEngine }): VmEngine => d.engine ?? engineFor(d.cfg?.engine, d.sys, d.paths);

export async function cleanLeftovers(d: Pick<LoopDeps, "sys" | "paths" | "log"> & Partial<Pick<LoopDeps, "cfg" | "engine">>): Promise<{ removed: number; failed: number }> {
  const t = engineOf(d);
  const done = { removed: 0, failed: 0 };
  for (const vm of await t.list()) {
    if (!isJobVm(vm)) continue;
    await t.stop(vm.name, 10);
    const del = await t.delete(vm.name);
    if (del.code === 0) {
      d.log.write(`removed leftover VM ${vm.name}`);
      done.removed++;
    } else {
      d.log.write(`could not remove leftover VM ${vm.name}: ${del.stderr.trim().slice(0, 200)}`);
      done.failed++;
    }
  }
  return done;
}

function namesFile(d: LoopDeps): string {
  return join(d.paths.projectState, "images.json");
}

function readNames(d: LoopDeps): Record<string, string> {
  const raw = readStateJson<Record<string, unknown>>(namesFile(d)) ?? {};
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, clean(v).slice(0, 120)]));
}

function recordName(d: LoopDeps, ref: string, name: string): void {
  const all = { ...readNames(d), [ref]: name };
  writeFileSync(`${namesFile(d)}.tmp`, JSON.stringify(all), { mode: 0o600 });
  renameSync(`${namesFile(d)}.tmp`, namesFile(d));
}

export async function removeOldImages(d: LoopDeps, dry = false): Promise<string[]> {
  const notes: string[] = [];
  const t = engineOf(d);
  let vms;
  try {
    vms = await t.list();
  } catch {
    return notes;
  }
  const names = readNames(d);
  for (const vm of vms) {
    if (!vm.image || kindsOf(d.cfg).some((k) => forKind(d.cfg, k).image === vm.name)) continue;
    const name = clean(names[vm.name] ?? `${vm.name.replace(/@sha256:.*/, "").replace(/^ghcr\.io\/cirruslabs\//, "")}, an older image`);
    const gb = vm.sizeGB ? `, about ${vm.sizeGB} GB` : "";
    if (dry) {
      notes.push(`Old image ${name}${gb}.`);
      continue;
    }
    const del = await t.delete(vm.name);
    if (del.code !== 0) continue;
    notes.push(`Removed old image ${name}${gb ? `${gb} freed` : ""}.`);
  }
  if (notes.length && !dry) {
    writeState(d, { cleanup: notes.join(" "), cleanupAt: d.sys.now() });
    for (const n of notes) d.log.write(n);
  }
  return notes;
}

// A pull that stops starts again from the beginning.
export const PULL_CEILING_MS = 6 * 3600_000;

export async function pullImage(
  sys: Sys,
  engine: VmEngine,
  image: string,
  imageName: string,
  pullFile: string,
  stopIf: () => boolean | string = () => false,
): Promise<{ ok: boolean; error?: string; updated?: boolean }> {
  const rec = new PullRecorder(pullFile, imageName, () => sys.now(), image);
  let last = "";
  const p = engine.pull(image, (l) => {
    const t = clean(l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")).trim();
    if (t && !/^\d{1,3}%$/.test(t) && !/^pulling /.test(t)) last = t;
    rec.line(l);
  });
  let ended = false;
  let stopped = "";
  const done = (p.done ?? p.exited).then((c) => ((ended = true), c));
  const startedAt = sys.now();
  while (!ended) {
    const stop = stopIf();
    if (stop) {
      p.kill();
      await within(sys, done, 30_000);
      const why = typeof stop === "string" ? stop : "an update was installed";
      rec.finish(false, why, false);
      return { ok: false, updated: true, error: typeof stop === "string" ? `stopped: ${why}` : "stopped for an update" };
    }
    if (sys.now() - startedAt > PULL_CEILING_MS) {
      stopped = "the download ran for 6 hours, so it was stopped to start again";
      p.kill();
      break;
    }
    await within(sys, done, 10_000);
  }
  // After a kill, don't wait forever for output a child process might keep open.
  const code = stopped ? await Promise.race([done, p.exited.then(async (c) => (await within(sys, done, 30_000)) ?? c)]) : await done;
  if (code === 0 && !stopped) {
    rec.finish(true);
    return { ok: true };
  }
  const error = stopped || last.slice(0, 200) || `Tart stopped without a message (exit code ${code})`;
  rec.finish(false, error);
  return { ok: false, error };
}

export async function ensureImage(d: LoopDeps, stopIf: () => boolean | string = () => false): Promise<"ready" | "stopped"> {
  const vms = await engineOf(d).list();
  const name = d.cfg.imageName ?? d.cfg.image.split("@")[0]!;
  if (vms.some((v) => v.image && v.name === d.cfg.image)) {
    writeReady(d.paths.pull, name, d.sys.now(), d.cfg.image);
    return "ready";
  }
  recordName(d, d.cfg.image, name);
  // Room on top of the floor, so a pull never fills a disk other users share. A disk it can't read counts as full.
  const free = await freeGB(d.sys);
  const { needGB } = diskNeed({ ...d.checks, cfg: d.cfg, paths: d.paths }, 0, true);
  if (free === undefined || free < needGB) throw new Error(free === undefined ? "no room to download: could not read free disk" : `no room to download: ${free} GB free, ${needGB} GB needed`);
  d.log.write(`pulling ${name}`);
  writeState(d, { beat: beatFor("downloading", d.sys.now(), PULL_CEILING_MS + 10 * 60_000) });
  const res = await pullImage(d.sys, engineOf(d), d.cfg.image, name, d.paths.pull, stopIf);
  if (res.updated) {
    d.log.write(`stopped pulling ${name} ${res.error?.startsWith("stopped: ") ? `because ${res.error.slice(9)}` : "for an update"}`);
    return "stopped";
  }
  if (!res.ok) throw new Error(`tart pull failed: ${res.error}`);
  d.log.write(`pulled ${name}`);
  return "ready";
}

export const SLOT_KEYS = ["slot", "slotAt", "job", "vmKind", "vmSize", "size", "beside", "runner", "registeredAt", "waitingFor", "labels", "why", "beat"];
const SLOT_ORDER = ["running a job", "checks failed", "no public address", "proving Linux", "starting a VM", "waiting for a job", "waiting", "cleaning up", "idle"];

export function busiest(slots: Record<string, Record<string, unknown>>): Record<string, unknown> {
  const rank = (s: Record<string, unknown>) => {
    const i = SLOT_ORDER.indexOf(s.slot as string);
    return i < 0 ? SLOT_ORDER.length : i;
  };
  const [top] = Object.entries(slots).sort(([a, x], [b, y]) => rank(x) - rank(y) || Number(a) - Number(b));
  return Object.fromEntries(SLOT_KEYS.map((k) => [k, top?.[1][k]]));
}

function writeState(d: LoopDeps, patch: Record<string, unknown>): void {
  if (typeof patch.slot === "string" && !("beat" in patch)) {
    const limit = patch.slot === "running a job" ? ceilingMs(d.cfg) + 5 * 60_000 : undefined;
    patch = { ...patch, beat: beatFor(patch.slot, d.sys.now(), limit) };
  }
  const own: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) (SLOT_KEYS.includes(k) ? own : rest)[k] = v;
  writeLoopState(d.paths, rest, Object.keys(own).length ? { slot: d.slot, patch: own } : undefined);
}

function readState(d: LoopDeps): Record<string, unknown> {
  return readStateJson<Record<string, unknown>>(d.paths.loopState) ?? {};
}

export function writeLoopState(p: Paths, patch: Record<string, unknown>, slot?: { slot: number; patch: Record<string, unknown> }): void {
  const cur = readStateJson<Record<string, unknown>>(p.loopState) ?? {};
  const next = { ...cur, ...patch };
  if (slot) {
    const was = cur.slots && typeof cur.slots === "object" && !Array.isArray(cur.slots) ? (cur.slots as Record<string, Record<string, unknown>>) : {};
    const slots = { ...was, [String(slot.slot)]: { ...(was[String(slot.slot)] ?? {}), ...slot.patch } };
    Object.assign(next, { slots }, busiest(slots));
  }
  writeFileSync(`${p.loopState}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(`${p.loopState}.tmp`, p.loopState);
  mirrorJson(p, "loopState", next);
}

// launchd sends the loop's output nowhere, so the log and the state are the only trace.
export const LOOP_RESTART_S = 30; // the loop plist's ThrottleInterval
export function loopStopped(p: Paths, log: Log, e: unknown): number {
  const why = clean(log.redact(e instanceof Error ? e.message : String(e))).slice(0, 160) || "an error with no message";
  try {
    log.write(`loop stopped: ${why}`);
  } catch {}
  try {
    writeLoopState(p, { failing: `the loop stopped: ${why}. It starts again in ${LOOP_RESTART_S} s` });
  } catch {}
  return 1;
}

export async function guestReady(d: LoopDeps, vm: string, phase: string, exited: Promise<unknown>, cmd: string[] = ["/usr/bin/true"]): Promise<boolean> {
  const t = engineOf(d);
  const died = exited.then(
    () => "died" as const,
    () => "died" as const,
  );
  for (let i = 0; i < 60; i++) {
    writeState(d, { beat: beatFor(phase, d.sys.now()) });
    const r = await Promise.race([t.exec(vm, cmd, undefined, 15_000), died]);
    if (r === "died") return false;
    if (r.code === 0) return true;
    if ((await within(d.sys, died, 5000)) === "died") return false;
  }
  return false;
}

async function routerIPv4(d: LoopDeps): Promise<string | null> {
  const r = await d.sys.run("/sbin/route", ["-n", "get", "default"]);
  return /gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(r.stdout)?.[1] ?? null;
}

export type JobOutcome = "done" | "ceiling" | "no-guest" | "update" | "held-back" | "prestart-failed" | "failed" | "softnet-root" | "pressure" | "guard-closed" | "gave-way" | "halted";

export const HOLD_CHECK_MS = 30_000;
// GitHub may have given the runner a job a moment ago. After this many asks the VM goes anyway.
export const DRAIN_REFUSALS = 4;

export const SETUP_REFUSED = "the guest refused setup step";
export async function sealGuest(d: LoopDeps, vm: string): Promise<string> {
  const t = engineOf(d);
  const pw = randomBytes(24).toString("base64url");
  const guest = guestOf(d.cfg.kind);
  for (const [i, step] of guest.seal(pw).entries()) {
    const r = await t.exec(vm, step.cmd, step.stdin, 30_000);
    if (r.code !== 0 && !step.alsoOk?.includes(r.code)) return `${SETUP_REFUSED} ${i + 1} (exit ${r.code})`;
  }
  const ip = await t.ip(vm);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return "the VM's address could not be read";
  const tries = await Promise.all(guest.probePorts.map(async (port) => ({ port, r: await d.sys.tcpProbe(ip, port, 2000) })));
  const got = tries.filter((t) => t.r !== "timeout");
  return got.length ? got.map((t) => `${t.port} ${t.r}`).join(", ") : "blocked";
}

export function jobRecordResult(outcome: JobOutcome, runner: JobRecord["result"] | undefined, ran: boolean): JobRecord["result"] {
  if (outcome === "ceiling" || outcome === "pressure") return "stopped";
  if (runner) return runner;
  if (!ran) return outcome === "failed" || outcome === "no-guest" || outcome === "softnet-root" ? "box failure" : "no job";
  return outcome === "done" ? "finished" : outcome === "failed" ? "box failure" : "stopped";
}

// Rules that went missing while another VM also started or stopped count as this start's: the box fails closed.
// A clock the box can't read never lets a start pass, so no wall clock step hides a loss.
export const MONO_MISSES_ALARM = 12;
function clockUnread(d: LoopDeps, misses: number): void {
  const was = readState(d).clockUnread as { since?: number } | undefined;
  writeState(d, { clockUnread: { since: was?.since ?? d.sys.now(), misses } });
  if (misses !== MONO_MISSES_ALARM) return;
  d.log.write("the loop can't read the box's monotonic clock, so a job's ceilings wait until it reads again; type taskbox check");
  try {
    eventLog("loop", { dir: loopState(d.paths.state).events, owner: process.getuid?.() ?? 0 }, d.sys).write({ type: "job.clock-unread", actor: "taskbox", text: "The loop can't read the box's monotonic clock, so job ceilings wait until it reads again." });
  } catch {}
}

export function vmStartGuard(g: GuardRecord | undefined, startedAt: number, besides: VmWindow[] = [], startMono?: number): { read: boolean; rulesWentMissing: boolean; shared?: boolean } {
  const read = !!g && g.at > startedAt;
  const rulesWentMissing = !!g && g.missingAt !== undefined && (g.missingAt >= startedAt || g.missingUnread === true || startMono === undefined || (g.missingMono !== undefined && g.missingMono >= startMono));
  if (!rulesWentMissing) return { read, rulesWentMissing };
  const m = g!.missingAt!;
  const shared = besides.some((w) => w.from <= m && (w.to === undefined || w.to + GUARD_TICK_MS >= m));
  return { read, rulesWentMissing, ...(shared ? { shared } : {}) };
}

// Blocked by name: once tailscaled runs the box routes it, and a VM must reach no tailnet
// address, the box's own and 100.100.100.100 included.
export const TAILNET_RANGE = "100.64.0.0/10";

// Nothing on the box but DNS. The engine enforces it (for Tart, Softnet: tart.ts).
export function netFor(pub: string | string[]): NetPolicy {
  const pubs = (typeof pub === "string" ? [pub] : pub).map((p) => `${p}/32`);
  return { block: [...pubs, TAILNET_RANGE], isolatedFromBox: true, boxDns: true };
}

export const ceilingMs = (cfg: Config) => (cfg.jobTimeoutMinutes + 10) * 60_000;

function othersMB(d: LoopDeps): number {
  return (d.box?.othersUp(d.slot) ?? []).reduce((n, o) => n + (o.memoryMB ?? sizeOf(d.cfg, o.kind, o.size).vmMemoryMB), 0);
}

const NONE: WorkspacesNow = { views: [] };
export const heldNow = (d: Pick<LoopDeps, "workspaces" | "box" | "cfg">): number => heldOf(d.workspaces?.() ?? NONE, d.box?.count ?? slotCount(d.cfg));
const slotHeld = (d: LoopDeps): boolean => isHeld(d.slot, d.box?.count ?? slotCount(d.cfg), heldNow(d));

function roomWait(d: LoopDeps): { key: string; text: string } | undefined {
  const room = roomHeld(d.workspaces?.() ?? NONE);
  if (room.memoryMB <= 0 || !d.box) return undefined;
  const b = budgetOf(d.cfg, d.box.totalGB, d.box.logicalCpus);
  if (b.memoryMB === undefined) return undefined;
  const me = d.box.held.get(d.slot);
  const mine = me ? (me.memoryMB ?? sizeOf(d.cfg, me.kind, me.size).vmMemoryMB) : 0;
  if (othersMB(d) + mine + room.memoryMB <= b.memoryMB) return undefined;
  return { key: "workspace", text: `workspaces hold ${(room.memoryMB / 1024).toFixed(1)} GB of the VM budget, so this waiting VM gives them room` };
}

// A break-glass start counts while its note was written this boot with the guard down and no guard beat since.
export const gateOf = (d: Pick<LoopDeps, "paths" | "checks" | "box">): Gate => {
  const root = d.checks.rootUid ?? 0;
  const note = readStartedHere(d.paths, process.getuid?.() ?? 0);
  const counts = note && downAtNote(note, readBeat(watchPaths(d.paths).guardBeat, root), d.box?.boot);
  return controlGate(rootStateOf(d.paths).control, root, counts ? note.gen : undefined);
};
const quiet = (w: { key: string } | undefined) => w?.key === "paused" || w?.key === "workspace";

function drainOrHold(d: LoopDeps): { key: string; text: string } | undefined {
  const g = gateOf(d);
  if (g.wait) return g.wait;
  if (slotHeld(d)) return { key: "workspace", text: holdReason(d.workspaces?.() ?? NONE)!.text };
  return undefined;
}

export async function whyWait(d: LoopDeps, up = false): Promise<{ key: string; text: string } | undefined> {
  const hold = drainOrHold(d);
  if (hold) return hold;
  const room = up ? roomWait(d) : undefined;
  if (room) return room;
  if (readState(d).guardClosed === true && v2Seen(d.paths, d.checks.rootUid ?? 0)) writeState(d, { guardClosed: undefined });
  if (!d.cfg.vmnetPfProven && closedNow(d.paths, d.checks.rootUid ?? 0, process.getuid?.() ?? 0, d.cfg, readGuard(d.paths, d.sys.now(), d.checks.rootUid ?? 0)) && (await screenSharingOn(d.sys))) {
    return { key: "guard", text: "the guard's rules went missing when a VM started, so no VM starts while Screen Sharing is on" };
  }
  const mem = await (d.memory ?? (() => readMemory(d.sys)))();
  if (d.box && mem.totalGB !== undefined) d.box.totalGB = mem.totalGB;
  const short = up ? memoryShortWhileUp(mem) : memoryShort(mem, d.cfg.vmMemoryMB, othersMB(d), keepsOf(d.cfg, mem.totalGB ?? 0));
  if (short) return { key: "memory", text: `${short}, so the box starts no new VM` };
  return undefined;
}

// A Linux VM under a job's Softnet rules tries the box and its networks from inside. No runner, nothing from GitHub.
export function infraProofLine(held: boolean, detail: string, nextAt: number): { linuxProof?: string } {
  return held ? {} : { linuxProof: `couldn't run: ${detail}. It tries again at ${hhmm(nextAt)}` };
}

export const PROOF_INFRA_FAST = 4;
export type ProofRun = { ok: boolean; detail: string; notRun?: boolean; peers?: number; infra?: boolean };
export const loopAsks = (d: Pick<LoopDeps, "paths">) => ({ dir: loopState(d.paths.state).ops, owner: process.getuid?.() ?? 0 });
function selftestEvent(d: Pick<LoopDeps, "paths" | "sys">, result: "passed" | "failed" | "not-run", text: string, data: { why: string; ms: number; version?: string }, op?: string): void {
  try {
    eventLog("loop", { dir: loopState(d.paths.state).events, owner: process.getuid?.() ?? 0 }, d.sys).write({ type: `selftest.${result}`, actor: "taskbox", subject: "selftest", text: text.slice(0, 200), data, ...(op ? { op } : {}) });
  } catch {}
}

const trialChecked = new WeakMap<object, number>();
export const TRIAL_CHECK_MS = 3_600_000;
export async function autoTrial(d: LoopDeps, box: object): Promise<string | undefined> {
  const now = d.sys.now();
  if (now - (trialChecked.get(box) ?? -Infinity) < TRIAL_CHECK_MS) return undefined;
  trialChecked.set(box, now);
  const repo = d.cfg.publicRepo;
  const dir = linkTarget(d.paths.opt);
  const rec = dir ? readInstallRecord(dir, d.checks.rootUid ?? 0) : undefined;
  if (!repo || rec?.kind !== "ok") return undefined;
  const res = await d.sys.fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, { redirect: "error", signal: d.sys.timeout(30_000), headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "taskbox" } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const p = pick({ listed: listedReleases(await res.json()), installed: rec.value.version, channel: updateOf(d.cfg).channel, marks: { v: 1, bad: [] } });
  if (p.kind !== "take" || channelOf(p.version) !== "beta") return undefined;
  const ev = loopState(d.paths.state).events;
  if (trialOf({ dir: ev, owner: process.getuid?.() ?? 0 }, p.version) !== "none") return undefined;
  const asked = askLoop(loopAsks(d), "selftest-run", "release", { release: p.version }, now, "taskbox");
  if ("busy" in asked) return undefined;
  d.log.write(`release ${p.version} is new on this box's channel: trying it in taskbox's own VM before it installs (${asked.op.id})`);
  return p.version;
}

export async function releaseTrialStep(d: LoopDeps): Promise<void> {
  const asked = takeAsk(loopAsks(d), "release", () => d.sys.now());
  if (!asked) return;
  const version = typeof asked.op.params.release === "string" ? asked.op.params.release : "";
  const began = d.sys.now();
  asked.phase("proving", `trying ${version} in a macOS VM`);
  writeState(d, { slot: `trying ${version}`, slotAt: d.sys.now(), vmKind: "macos" });
  let r: TrialResult;
  try {
    r = await (d.tryRelease ?? ((v: string) => tryRelease(trialEnv(d, (t) => asked.progress(t), () => asked.cancelled()), v)))(version);
  } catch (e) {
    r = { ok: false, notRun: true, detail: `the trial errored: ${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
  const result = r.ok ? "passed" : r.notRun ? "not-run" : "failed";
  d.log.write(`release trial of ${version}: ${result}: ${r.detail}`);
  selftestEvent(d, result, `The trial of ${version} ${r.ok ? "passed" : r.notRun ? "didn't run" : "failed"}: ${r.detail}.`, { why: "release", ms: d.sys.now() - began, version }, asked.op.id);
  if (r.ok) asked.done({ detail: r.detail.slice(0, 200), version });
  else asked.fail(r.detail, { detail: r.detail.slice(0, 200), version });
  writeState(d, { slot: "idle", slotAt: d.sys.now(), vmKind: undefined });
}

function trialEnv(d: LoopDeps, progress: (t: string) => void, cancelled: () => boolean): TrialEnv {
  const mac = forKind(d.cfg, "macos");
  const t = engineOf(d);
  const repo = d.cfg.publicRepo;
  const vm = vmName(d.sys);
  const settings = (() => {
    const f = readInForce(settingsFilesForApp(d.paths.app));
    if (f.kind === "ok") return { text: JSON.stringify(f.value.doc), sha: f.value.sha };
    return { text: readFileSync(join(d.paths.app, "taskbox.json"), "utf8"), sha: "0".repeat(40) };
  })();
  let net: NetPolicy | undefined;
  return {
    engine: {
      clone: (image, name) => t.clone(image, name),
      size: (name, cpus, mem) => t.size(name, cpus, mem),
      start: (name, n) => t.start(name, net ?? n),
      exec: (name, cmd, stdin, ms) => t.exec(name, cmd, stdin, ms),
      stop: (name, s) => t.stop(name, s),
      delete: (name) => t.delete(name),
    },
    image: mac.image,
    cpus: mac.vmCpus,
    memoryMB: mac.vmMemoryMB,
    get net() {
      return net ?? netFor([]);
    },
    vm,
    async fetch(version) {
      if (!repo) throw new Error("taskbox.json names no publicRepo");
      net = netFor((await publicAddresses(d.sys, awayOf(d.cfg).publicAddress)).addresses);
      const rel = await publicRelease(d.sys, repo, `v${version}`);
      return { statement: rel.statement, signature: rel.signature, tarball: await rel.asset(`taskbox-v${version}.tar.gz`, TARBALL_LIMIT) };
    },
    async verify(r, version) {
      const dir = linkTarget(d.paths.opt);
      const rec = dir ? readInstallRecord(dir, d.checks.rootUid ?? 0) : undefined;
      const installed = rec?.kind === "ok" ? { version: rec.value.version, sha256: rec.value.sha256 } : null;
      const keygen: VerifyDeps = { run: (cmd, args, o) => d.sys.run(cmd, args, o) };
      const workRoot = join(d.paths.projectState, "trial");
      mkdirSync(workRoot, { recursive: true, mode: 0o700 });
      return verifyRelease(keygen, { statement: r.statement, signature: r.signature, workRoot, installed, want: version, channel: updateOf(d.cfg).channel, tarballSha256: createHash("sha256").update(r.tarball).digest("hex") });
    },
    settings: { ...settings, repo: d.cfg.settingsRepo ?? "example-org/settings" },
    ready: (name, exited) => guestReady(d, name, `trying a release`, exited),
    progress,
    cancelled,
  };
}

export async function proveLinux(d0: LoopDeps): Promise<ProofRun> {
  const d = kindDeps(d0, "linux", smallestSize(d0.cfg, "linux").name);
  const t = engineOf(d);
  const pubs = (await publicAddresses(d.sys, awayOf(d.cfg).publicAddress)).addresses;
  const pub = pubs[0];
  if (!pub) return { ok: false, detail: "the box's public address couldn't be read", infra: true };
  const net = netFor(pubs);
  const vm = vmName(d.sys);
  const occ = d.box?.held.get(d.slot);
  if (occ) occ.name = vm;
  let proc: { exited: Promise<number>; kill(): void } | undefined;
  const leave = d.box ? await d.box.enter(d.slot, d.sys, () => d.box!.halt !== undefined) : () => {};
  if (!leave) return { ok: false, detail: "another VM's start held the gate too long", notRun: true };
  if (d0.box) writeState(d0, { beat: beatFor("proving Linux", d0.sys.now()) });
  const why = drainOrHold(d0);
  if (why) {
    leave();
    return { ok: false, detail: why.text, notRun: true };
  }
  let startDone: ((now: number) => void) | undefined;
  let stopDone: ((now: number) => void) | undefined;
  try {
    if ((await t.clone(d.cfg.image, vm)).code !== 0) return { ok: false, detail: "tart clone failed", infra: true };
    if ((await t.size(vm, d.cfg.vmCpus, d.cfg.vmMemoryMB)).code !== 0) return { ok: false, detail: "tart set failed", infra: true };
    startDone = d.box?.window(d.slot, "start", d.sys.now());
    proc = t.start(vm, net);
    const up = await guestReady(d0, vm, "proving Linux", proc.exited);
    startDone?.(d.sys.now());
    leave();
    if (!up) return { ok: false, detail: "the Linux guest never answered", infra: true };
    const sealed = await sealGuest(d, vm);
    if (sealed.startsWith(SETUP_REFUSED)) return { ok: false, detail: `the Linux VM's setup failed: ${sealed}` };
    if (sealed !== "blocked") return { ok: false, detail: `the box could reach the Linux VM (${sealed})` };
    // Only a problem that halts the box says something about Softnet; any other couldn't tell.
    const engineWhy = await t.runtimeProblem();
    if (engineWhy) return { ok: false, detail: engineWhy.why, ...(engineWhy.halt ? {} : { infra: true }) };
    const peers: string[] = [];
    for (const o of d.box?.others(d.slot) ?? []) if (o.up && o.vm) peers.push((await t.ip(o.vm).catch(() => "")).trim());
    const peerList = peerTargets(peers);
    const targets = [...(await proofTargets(d.sys, pubs)), ...peerList];
    const r = await t.exec(vm, ["/bin/bash", "-s"], proofScript(targets), 600_000);
    if (r.code !== 0) return { ok: false, detail: `the proof script ended with exit ${r.code}` };
    const res = proofResult(targets, r.stdout);
    recordAgreement(d, t.evaluator(net), verdictWords(net), targets, r.stdout);
    const none = d.box && d.box.count > 1 && !peerList.length && res.ok ? "; no other job VM was up to try" : "";
    return { ...res, detail: `${res.detail}${none}`, peers: peerList.length };
  } finally {
    startDone?.(d.sys.now());
    leave();
    stopDone = d.box?.window(d.slot, "stop", d.sys.now());
    try {
      await t.stop(vm, 30);
      if (proc) {
        proc.kill();
        await within(d.sys, proc.exited, 30_000);
      }
      await t.delete(vm);
    } catch (e) {
      d.log.write(`cleaning up ${vm} failed: ${(e as Error).message}`);
    }
    stopDone?.(d.sys.now());
  }
}

export async function oneJob(d0: LoopDeps, installedCommit: () => string, startCommit: string, waits: Wait[] = [], turn: Turn = { kind: "macos" }): Promise<JobOutcome> {
  if (d0.box) writeState(d0, { beat: beatFor("waiting for the start gate", d0.sys.now(), GATE_CEILING_MS + 60_000) });
  const leave = d0.box ? await d0.box.enter(d0.slot, d0.sys, () => installedCommit() !== startCommit || d0.box!.halt !== undefined) : () => {};
  if (!leave) {
    d0.log.write(`slot ${d0.slot}: no VM started: another VM's start held the gate too long, or the loop is stopping`);
    return "held-back";
  }
  try {
    return await startAndRun(d0, installedCommit, startCommit, waits, turn, leave);
  } finally {
    leave();
  }
}

async function startAndRun(d0: LoopDeps, installedCommit: () => string, startCommit: string, waits: Wait[], turn: Turn, leave: () => void): Promise<JobOutcome> {
  const d = kindDeps(d0, turn.kind, turn.size);
  const kind = turn.kind;
  const others = d.box?.othersUp(d.slot) ?? [];
  const asked = d.sys.now();
  const phases: Phases = turn.queuedAt !== undefined && asked - turn.queuedAt <= 7 * 86_400_000 && turn.queuedAt <= asked ? { queued: Math.round(turn.queuedAt - asked) } : {};
  const mark = (p: keyof Phases) => (phases[p] = Math.max(0, Math.round(d.sys.now() - asked)));
  const guest = guestOf(kind);
  // Inside the gate, so exact: never a third macOS VM, whatever chose this one.
  if (kind === "macos" && others.filter((o) => o.kind === "macos").length >= MACOS_MAX) {
    d.log.write(`slot ${d.slot}: no VM started: ${MACOS_MAX} macOS VMs run already`);
    return "held-back";
  }
  if (d.box?.halt !== undefined) return "halted";
  const RUNNER_DIR = `${guest.home}/taskbox-runner`;
  const STATUS_FILE = `${guest.home}/taskbox-status.json`;
  let checks: Check[];
  try {
    const ctx = { ...d.checks, vmsRunning: others.length, downloadGB: d.box?.downloadGB ?? 0 };
    checks = d.prestart ? await d.prestart(ctx) : await runChecks(rows("prestart", ctx), ctx);
  } catch (e) {
    checks = [{ name: "Pre-start check", status: "FAIL", detail: `errored: ${(e as Error).message}` }];
  }
  if (!allOk(checks)) {
    const failed = checks.filter((c) => c.status === "FAIL").map((c) => c.name);
    // Room for one VM but not one more: a wait, never a FAIL.
    if (others.length && failed.length === 1 && failed[0] === "Free disk") {
      const detail = checks.find((c) => c.name === "Free disk")!.detail.split(". ")[0];
      d.log.write(`slot ${d.slot}: no VM started: no room for one more VM (${detail})`);
      writeState(d, { slot: "waiting", waitingFor: `no room on disk for one more VM: ${detail}`, slotAt: d.sys.now() });
      return "held-back";
    }
    d.log.write(`pre-start check failed: ${failed.join(", ")}`);
    writeState(d, { lastCheck: "FAIL", failed, slot: "checks failed", slotAt: d.sys.now() });
    return "prestart-failed";
  }
  const first = await whyWait(d);
  if (first) {
    d.log.write(`no VM started: ${first.text}`);
    return "held-back";
  }
  const imageWhy = (d.imageCheck ?? (() => engineOf(d).imageProblem(d.cfg.image)))();
  if (imageWhy === IMAGE_GONE && d.box) {
    d.box.missing.add(kind);
    d.log.write(`no VM started: the ${KIND_WORD[kind]} image went missing, so it is downloaded again`);
    writeState(d, { slot: "idle", slotAt: d.sys.now() });
    return "prestart-failed";
  }
  if (imageWhy) {
    d.log.write(`no VM started: ${imageWhy}`);
    writeState(d, { failing: `${imageWhy}, so the loop starts no VM` });
    return "failed";
  }
  const pubs = (await publicAddresses(d.sys, awayOf(d.cfg).publicAddress)).addresses;
  if (!pubs.length) {
    d.log.write("no VM started: could not read the box's public address");
    writeState(d, { slot: "no public address", slotAt: d.sys.now() });
    return "prestart-failed";
  }
  const net = netFor(pubs);
  if (d.box?.halt !== undefined) return "halted";
  writeState(d, { lastCheck: "OK", failed: [], slot: "starting a VM", slotAt: d.sys.now(), vmKind: kind, size: turn.size ?? DEFAULT_SIZE, waitingFor: undefined, ...(turn.why ? { why: turn.why } : {}), ...(d.box?.halt === undefined ? { failing: undefined } : {}) });

  // The head of main is for the status file only, so an odd head never stops a job.
  let mainHead = "unknown";
  let step = "token";
  try {
    const t = await d.gh.token("contents");
    step = "head";
    mainHead = (await d.gh.head(t, await d.gh.mainCommit(t))).sha;
  } catch (e) {
    // Until a repo has the releaseRepo name, GitHub refuses the token. The job goes on.
    d.log.write(step === "token" && repoMissing(e, "token") ? `the release repo ${d.cfg.org}/${releaseRepoOf(d.cfg)} isn't there yet, so the head of taskbox main isn't read` : `could not read the head of taskbox main: ${(e as Error).message}`);
  }
  const vm = vmName(d.sys);
  const own = d.box?.held.get(d.slot);
  if (own) own.name = vm; // before the clone, so the idle cleanup never takes it
  // The runner registers only its kind's labels (merge alone for a merge job), so GitHub sends it only those jobs.
  const labels = turn.labels?.length ? turn.labels : labelsFor(d.cfg, kind);
  const chain = d.chain ?? new RunnerChain(awayOf(d.cfg).githubFailures);
  let jit: Awaited<ReturnType<GitHub["jitConfig"]>>;
  try {
    jit = await chain.run(
      () => d.sys.now(),
      async () => {
        const runners = await d.gh.token("runners");
        const group = await d.gh.runnerGroupId(runners);
        return d.gh.jitConfig(runners, group, runnerNameFor(d.cfg, d.slot, vm), labels);
      },
    );
  } finally {
    writeState(d, { github: chain.record(d.sys.now()) });
  }
  writeState(d, { runner: vm, registeredAt: new Date(d.sys.now()).toISOString(), labels });

  const t = engineOf(d);
  let outcome: JobOutcome = "done";
  let vmStartedAt: number | undefined;
  let jobAt: number | undefined;
  let jobName: string | undefined;
  let result: JobRecord["result"] | undefined;
  let guardSeen: JobRecord["guard"] = "not read";
  let highest: Pressure | undefined;
  const samples: UsageSample[] = [];
  let sampling: Promise<void> | undefined;
  let sampledAt = 0;
  let beside: string[] | undefined;
  let vmProc: { exited: Promise<number>; kill(): void } | undefined;
  let startDone: ((now: number) => void) | undefined;
  let cloned = false;
  let from: Awaited<ReturnType<typeof cloneSource>> = { source: d.cfg.image };
  const hooks = d.hooks ?? jobHooks();
  const hookJob = { slot: d.slot, kind, vm, labels, ...(turn.className ? { className: turn.className } : {}) };
  let hooked = false;
  let guestUp: GuestAccess | undefined;
  try {
    const hold = await beforeStart(hooks, d, hookJob);
    if (hold) {
      d.log.write(`slot ${d.slot}: no VM started: ${hold}`);
      outcome = "held-back";
      return outcome;
    }
    hooked = true;
    cloned = true;
    const me = d.box?.held.get(d.slot);
    // vm is set once the guest answers, so the Linux proof never tries an address that isn't there yet.
    if (me) me.up = true;
    if (toolsOn(d.cfg, kind)) from = await cloneSource(d, kind);
    let clone = await t.clone(from.source, vm);
    if (clone.code !== 0 && from.base) {
      d.log.write(`could not clone ${from.source}, so the VM clones the image`);
      from = { source: d.cfg.image };
      clone = await t.clone(d.cfg.image, vm);
    }
    mark("cloned");
    writeState(d, { beat: beatFor("starting a VM", d.sys.now()) });
    if (clone.code !== 0) {
      if (d.box && (d.imageCheck ?? (() => engineOf(d).imageProblem(d.cfg.image)))() === IMAGE_GONE) d.box.missing.add(kind);
      throw new Error("tart clone failed");
    }
    const sized = await t.size(vm, d.cfg.vmCpus, d.cfg.vmMemoryMB);
    if (sized.code !== 0) throw new Error("tart set failed on the VM's size");
    const logins = await loginSessions(d.sys).catch(() => undefined);
    beside = logins?.known ? logins.users.filter((u) => u !== d.cfg.accounts.service) : undefined;
    const sharingAtStart = await screenSharingSeen(d.sys).catch(() => null);
    vmStartedAt = d.sys.now();
    const vmStartedMono = await monoNow(d.sys);
    startDone = d.box?.window(d.slot, "start", vmStartedAt);
    vmProc = t.start(vm, net);
    if (!(await guestReady(d, vm, "starting a VM", vmProc.exited))) {
      startDone?.(d.sys.now());
      outcome = "no-guest";
      return outcome;
    }
    // A VM start is when vmnet could reload pf. The guard reads its rules every 2 s, so by now it has
    // read them since the start; a time in missingAt after the start means they went missing then.
    const besides = (d.box?.windows ?? []).filter((w) => w.slot !== d.slot);
    const guardAtStart = vmStartGuard(readGuard(d.paths, d.sys.now(), d.checks.rootUid ?? 0), vmStartedAt, besides, vmStartedMono);
    const meUp = d.box?.held.get(d.slot);
    if (meUp) meUp.vm = vm;
    mark("guestUp");
    guestUp = { ip: () => t.ip(vm), exec: (cmd: string[], ms: number) => t.exec(vm, cmd, undefined, ms) };
    startDone?.(d.sys.now());
    guardSeen = guardAtStart.rulesWentMissing ? "rules went missing at start" : guardAtStart.read ? "ok" : "not read";
    writeState(d, { vmStartGuard: { ...guardAtStart, at: vmStartedAt, slot: d.slot } });
    try {
      recordStart(d.paths, { at: vmStartedAt, vm, sharing: sharingAtStart, ...(guardAtStart.rulesWentMissing ? { lost: true as const } : {}) });
    } catch (e) {
      d.log.write(`could not record the VM's start for the guard: ${(e as Error).message}`);
    }
    if (guardAtStart.rulesWentMissing) {
      d.log.write(
        guardAtStart.shared
          ? "the guard's pf rules went missing while this VM started and another VM started or stopped; the box can't tell which, so it counts as this start; the guard put them back"
          : "the guard's pf rules went missing while this VM started; the guard put them back",
      );
      // Until a box-check job shows VM starts leave the rules alone, fail closed: no VM while Screen Sharing is on.
      if (!d.cfg.vmnetPfProven) {
        if (await screenSharingOn(d.sys)) {
          d.log.write("VM deleted: the guard's rules went missing at its start while Screen Sharing is on");
          outcome = "guard-closed";
          return outcome;
        }
      }
    }
    leave();
    // The image ships an admin password everyone knows and SSH on, so SSH goes off and the password becomes one
    // nobody keeps. Softnet must then drop the box's tries at the guest's SSH and Screen Sharing ports: a refusal
    // or an answer means a box user could reach the guest, and the VM goes before the runner starts.
    const sealed = await sealGuest(d, vm);
    writeState(d, { hostToVM: sealed });
    // A setup step the guest refused is this VM's failure, never a sign the box could reach it.
    if (sealed.startsWith(SETUP_REFUSED)) {
      outcome = "failed";
      d.log.write(`the VM was deleted before its runner started: ${sealed}`);
      return outcome;
    }
    if (sealed !== "blocked") {
      outcome = "failed";
      d.log.write(`FAIL: the box could reach the VM (${sealed}), so it was deleted before its runner started`);
      writeState(d, { failing: `The box could reach the VM (${sealed}), so the loop starts no VM` });
      return outcome;
    }
    const engineWhy = await t.runtimeProblem();
    if (engineWhy?.halt) {
      outcome = "softnet-root";
      d.log.write(`FAIL: ${engineWhy.why.toLowerCase()}`);
      writeState(d, { failing: `${engineWhy.why}, so the loop stopped and starts no VM` });
      return outcome;
    }
    if (engineWhy) {
      outcome = "failed";
      d.log.write(`the VM was deleted before its runner started: ${engineWhy.why}`);
      return outcome;
    }
    // Only once the guest is sealed, so the wait never runs with the image's SSH and password in place.
    if (guest.ready && !(await guestReady(d, vm, "starting a VM", vmProc.exited, guest.ready))) {
      d.log.write(`the ${KIND_WORD[kind]} guest never got ready (${guest.ready[0]})`);
      outcome = "no-guest";
      return outcome;
    }

    const status = {
      installedCommit: startCommit,
      mainHead,
      checks: checks.map((c) => ({ name: c.name, status: c.status })),
      [kind === "macos" ? "macos" : "boxMacos"]: (await d.sys.run("/usr/bin/sw_vers", ["-productVersion"])).stdout.trim(),
      routerIPv4: await routerIPv4(d),
      boxIPv4: d.sys.localIPv4().filter((a) => a !== "127.0.0.1"),
      ...t.netRecord(net),
      guardAtStart,
      hostToVM: sealed,
      // Read from every interface, so Tailscale on another utun is still probed.
      tailscaleIPv4: tunAddress((await d.sys.run("/sbin/ifconfig", []).catch(() => ({ stdout: "" }))).stdout),
      vm: { kind, cpus: d.cfg.vmCpus, memoryMB: d.cfg.vmMemoryMB },
    };
    await t.exec(vm, ["/bin/sh", "-c", `cat > ${STATUS_FILE}`], JSON.stringify(status));
    const tarball = new Uint8Array(readFileSync(d.paths.runnerTarball));
    const copy = await t.exec(vm, ["/bin/sh", "-c", `mkdir -p ${RUNNER_DIR} && tar -xzf - -C ${RUNNER_DIR}`], tarball);
    if (copy.code !== 0) throw new Error("copying the runner into the VM failed");
    if (from.base && (await t.exec(vm, ["/bin/sh", "-s"], runnerEnvScript(RUNNER_DIR)).catch(() => ({ code: -1 }))).code !== 0) d.log.write(`the runner wasn't told about the tools in ${from.source}; its job runs without TASKBOX_TOOLS`);

    if (d.box?.halt !== undefined) {
      outcome = "halted";
      return outcome;
    }
    const beforeRunner = await whyWait(d, true);
    if (beforeRunner) {
      d.log.write(`VM deleted before its runner started: ${beforeRunner.text}`);
      outcome = "held-back";
      return outcome;
    }

    // The runner config goes in on stdin, never as an argument on the box. A login shell gives jobs the image's PATH.
    let started: number | undefined;
    mark("sealed");
    const readyAt = d.sys.now();
    mark("runnerStarted");
    const meReady = d.box?.held.get(d.slot);
    if (meReady) meReady.readyAt = readyAt;
    const runner = t.execStream(vm, [...guest.loginShell, `IFS= read -r c && cd ${RUNNER_DIR} && exec ./run.sh --jitconfig "$c"`], jit.encoded + "\n", (line) => {
      result = runnerResult(line) ?? result;
      const m = /Running job:\s*(.+)$/.exec(line);
      if (started === undefined && m) {
        started = d.sys.now();
        jobAt = started;
        mark("jobStarted");
        if (d.box && started - readyAt <= timingsOf(d.cfg).busyWithinSeconds * 1000) {
          d.box.fastAt[kind] = started;
          d.box.sizeTime(kind, turn.size, "fastAt", started);
        }
        d.box?.jobStarted(kind, started, labels);
        jobName = clean(m[1]!).slice(0, 120);
        jobStarted(hooks, d, { ...hookJob, at: started, name: jobName, ...(guestUp ? { guest: guestUp } : {}) });
        const me = d.box?.held.get(d.slot);
        if (me) me.job = true;
        writeState(d, { why: undefined, slot: "running a job", job: clean(m[1]!).slice(0, 120), slotAt: started, vmSize: `${sizeWord(kind, turn.size)}, ${d.cfg.vmCpus} CPUs, ${d.cfg.vmMemoryMB / 1024} GB`, beside });
      }
    });
    writeState(d, { slot: "waiting for a job", slotAt: d.sys.now() });
    let exited = false;
    void runner.exited.then(() => (exited = true));
    const ceiling = ceilingMs(d.cfg);
    const booted = d.sys.now();
    // Caps are on the monotonic clock alone, so a wall clock step ends no job (core/boot.ts).
    let bootedMono: number | undefined;
    let startedMono: number | undefined;
    let monoMisses = 0;
    let giveWayAskedAt = 0;
    let queueAskedAt = booted;
    let wantGiveWay = false;
    let askedAt = booted - HOLD_CHECK_MS;
    let drainRefusals = 0;
    let keepForDrain = false;
    let beatAt = booted;
    let forced = false;
    while (!exited) {
      await d.sys.sleep(5000);
      if (started !== undefined && !forced) {
        const by = gateOf(d).forcing;
        if (by) {
          forced = true;
          const id = jobOfVm(vm);
          const r = id ? await stopJob({ paths: d.paths, engine: t, now: () => d.sys.now() }, { id, vm }, by) : await t.stop(vm, 10).then((x) => ({ stopped: x.code === 0, why: clean(x.stderr).slice(0, 160) || `tart stop answered ${x.code}` }), (e: Error) => ({ stopped: false, why: clean(e.message).slice(0, 160) }));
          d.log.write(r.stopped ? `${by} stopped the job's VM${id ? "" : ` ${vm}, which has no job id`}` : `${by} couldn't stop the job's VM: ${r.why}`);
        }
      }
      if (started === undefined && d.sys.now() - beatAt >= 60_000) {
        beatAt = d.sys.now();
        writeState(d, { beat: beatFor("waiting for a job", beatAt) });
      }
      if (started !== undefined && !sampling && samples.length < MAX_SAMPLES && d.sys.now() - sampledAt >= SAMPLE_EVERY_MS) {
        sampledAt = d.sys.now();
        sampling = t
          .usage(vm, guest.usage, SAMPLE_LIMIT_MS)
          .then((u) => {
            const size = forKind(d.cfg, kind);
            if (u && plausible(u, size.vmCpus, size.vmMemoryMB)) samples.push(u);
          })
          .catch(() => {})
          .finally(() => (sampling = undefined));
      }
      const mono = await monoNow(d.sys);
      if (mono === undefined) {
        monoMisses++;
        if (monoMisses % MONO_MISSES_ALARM === 0) clockUnread(d, monoMisses);
      } else {
        if (monoMisses >= MONO_MISSES_ALARM) writeState(d, { clockUnread: undefined });
        monoMisses = 0;
        bootedMono ??= mono;
        if (started !== undefined) startedMono ??= mono;
        if (mono - bootedMono > d.cfg.vmMaxHours * 3600_000) {
          outcome = "ceiling";
          runner.kill();
          break;
        }
        if (startedMono !== undefined && mono - startedMono > ceiling) {
          outcome = "ceiling";
          runner.kill();
          break;
        }
      }
      if (started === undefined && (installedCommit() !== startCommit || d.box?.halt !== undefined)) {
        outcome = d.box?.halt !== undefined ? "halted" : "update";
        runner.kill();
        break;
      }
      // GitHub refuses to delete a runner it has given a job moments ago, so a refusal means a job
      // may be coming: the VM waits and asks again in 30 s.
      if (started === undefined && turn.giveWayAfterMs !== undefined && d.sys.now() - booted > turn.giveWayAfterMs) wantGiveWay = true;
      if (started === undefined && !wantGiveWay && turn.giveWay && d.sys.now() - queueAskedAt >= QUEUE_POLL_MS) {
        queueAskedAt = d.sys.now();
        wantGiveWay = await turn.giveWay().catch(() => false);
      }
      if (started === undefined && wantGiveWay && d.sys.now() - giveWayAskedAt >= HOLD_CHECK_MS) {
        giveWayAskedAt = d.sys.now();
        const freed = await d.gh
          .token("runners")
          .then((tk) => d.gh.deleteRunner(tk, jit.runnerId))
          .then(
            () => true,
            (e: Error) => (d.log.write(`the VM kept waiting: GitHub didn't delete its runner (${e.message})`), false),
          );
        if (freed && started === undefined) {
          outcome = "gave-way";
          if (d.box) {
            d.box.gaveWay[kind] = (d.box.gaveWay[kind] ?? 0) + 1;
            d.box.gaveWayAt[kind] = d.sys.now();
            d.box.sizeTime(kind, turn.size, "gaveWayAt", d.box.gaveWayAt[kind]);
            const now = d.sys.now();
            const was = readStateJson<{ gaveWayLog?: unknown }>(d.paths.loopState)?.gaveWayLog;
            const log = (Array.isArray(was) ? was : []).filter((x): x is { at: number; kind: string } => !!x && typeof x === "object" && Number.isFinite((x as { at?: unknown }).at) && now - (x as { at: number }).at < 7 * 86_400_000);
            writeLoopState(d.paths, { gaveWay: { ...d.box.gaveWay, since: d.box.startedAt }, gaveWayLog: [...log, { at: now, kind }].slice(-500) });
          }
          runner.kill();
          break;
        }
      }
      if (d.sys.now() - askedAt < HOLD_CHECK_MS) continue;
      askedAt = d.sys.now();
      // At the top level the job ends: the guest's memory stays resident and other users' apps would be swapped out.
      const mem = await (d.memory ?? (() => readMemory(d.sys)))();
      if (mem.pressure !== undefined && (highest === undefined || mem.pressure > highest)) highest = mem.pressure;
      if (mem.pressure === 4) {
        d.log.write("memory pressure is very high, so the box ended the VM");
        outcome = "pressure";
        runner.kill();
        break;
      }
      if (started === undefined) {
        const w = await whyWait(d, true);
        if (d.box) showHold(d, d.box);
        keepForDrain = false;
        const freeing = quiet(w);
        if (!freeing) drainRefusals = 0;
        if (freeing && started === undefined) {
          const freed = await d.gh
            .token("runners")
            .then((tk) => d.gh.deleteRunner(tk, jit.runnerId))
            .then(
              () => true,
              (e: Error) => (d.log.write(`the VM kept waiting through the ${w?.key === "workspace" ? "hold for a workspace" : "pause"}: GitHub didn't delete its runner (${e.message})`), false),
            );
          if (!freed) drainRefusals++;
          keepForDrain = !freed && drainRefusals < DRAIN_REFUSALS;
        }
        if (w && started === undefined && !keepForDrain) {
          d.log.write(`VM deleted while it waited for a job: ${w.text}`);
          outcome = "held-back";
          runner.kill();
          break;
        }
        const sharing = d.sharing ? await d.sharing() : await sharingOff(d.checks).catch((e: Error) => ({ status: "FAIL", detail: `errored: ${e.message}` }));
        if (sharing.status === "FAIL" && started === undefined) {
          d.log.write("VM deleted while it waited for a job: the sharing check failed");
          writeState(d, { lastCheck: "FAIL", failed: ["Sharing services off"], slot: "checks failed", slotAt: d.sys.now() });
          outcome = "prestart-failed";
          runner.kill();
          break;
        }
      }
    }
    // No job and no result: GitHub refused the runner, or its pin is too old.
    if (started === undefined && result === undefined && outcome === "done") {
      outcome = "failed";
      d.log.write("the runner exited before it took a job");
    }
    if (started !== undefined) {
      mark("jobDone");
      writeState(d, { lastJob: new Date(started).toISOString(), lastJobResult: outcome });
    }
    return outcome;
  } catch (e) {
    outcome = "failed";
    if (!cloned) throw e;
    d.log.write(`error: ${(e as Error).message}`);
    return outcome;
  } finally {
    startDone?.(d.sys.now());
    let deleted = { code: -1 };
    try {
      writeState(d, { slot: "cleaning up", slotAt: d.sys.now(), vmSize: undefined, beside: undefined });
    } catch {}
    if (hooked && guestUp) await runnerEnded(hooks, d, { ...hookJob, guest: guestUp }).catch(() => {});
    const stopDone = d.box?.window(d.slot, "stop", d.sys.now());
    try {
      await t.stop(vm, 30);
      // A killed tart run holds the VM until it ends, and Tart won't delete a VM still held.
      if (vmProc) {
        vmProc.kill();
        await within(d.sys, vmProc.exited, 30_000);
      }
      deleted = await t.delete(vm);
      if (deleted.code === 0) mark("deleted");
    } catch (e) {
      d.log.write(`cleaning up ${vm} failed: ${(e as Error).message}`);
    } finally {
      stopDone?.(d.sys.now());
    }
    // A VM that gave way ran no job and has no line, else it would fill the list every few minutes.
    const line: JobRecord | undefined =
      vmStartedAt !== undefined && outcome !== "gave-way"
        ? {
            v: 1,
            id: jobOfVm(vm),
            vm,
            startedAt: vmStartedAt,
            jobAt,
            endedAt: d.sys.now(),
            repo: d.cfg.jobsFrom,
            vmKind: kind,
            slot: d.box && d.box.count > 1 ? d.slot : undefined,
            job: jobName,
            result: jobRecordResult(outcome, result, jobAt !== undefined),
            why: outcome === "done" ? undefined : outcome,
            vmDeleted: deleted.code === 0,
            guard: guardSeen,
            cpus: d.cfg.vmCpus,
            memoryMB: d.cfg.vmMemoryMB,
            beside,
            pressure: highest === undefined ? undefined : pressureWord(highest),
            waits: waits.length ? waits : undefined,
            phases: Object.keys(phases).length ? phases : undefined,
            className: turn.className,
            labels,
            usage: summarise(samples),
            tools: from.gen,
          }
        : undefined;
    const extra = hooked ? await afterEnd(hooks, d, { ...hookJob, outcome, vmDeleted: deleted.code === 0, ...(line ? { record: { ...line } } : {}) }).catch(() => ({})) : {};
    if (line) {
      try {
        appendJob(d.paths, withHookFields(line, extra));
      } catch (e) {
        d.log.write(`could not record the job for taskbox job list: ${(e as Error).message}`);
      }
    }
    if (outcome !== "done") {
      await d.gh
        .token("runners")
        .then((t) => d.gh.deleteRunner(t, jit.runnerId))
        .catch((e) => d.log.write(`could not delete runner ${jit.runnerId}: ${(e as Error).message}`));
    }
    d.log.write(`job ${vm} ${outcome}`);
    writeState(d, { slot: "idle", slotAt: d.sys.now(), vmKind: undefined, size: undefined, job: undefined, runner: undefined, registeredAt: undefined, labels: undefined });
  }
}

export const PEER_WAIT_MS = 30 * 60_000;
export const PEER_TRIES = 3;

interface LoopShared {
  box: Slots;
  startCommit: string;
  commitNow: () => string;
  updated: () => boolean;
  held: Set<Kind>;
  pullWhy: Map<Kind, string>;
  refetch: Set<Kind>;
  nextPull: Map<Kind, number>;
  pulling: boolean;
  proving: boolean;
  nextProof: number;
  proofInfra: number;
  proofDue: () => boolean;
  peerTries: number;
  served: () => Kind[];
  choose: KindChooser;
}

export async function runLoop(d: LoopDeps): Promise<number> {
  mirrorPull(d.paths.pull, (s) => mirrorJson(d.paths, "pull", s));
  mirrorPull(d.paths.pullLinux, (s) => mirrorJson(d.paths, "pullLinux", s));
  const commitNow = () => readJson<Installed>(d.paths.installed).commit;
  const startCommit = commitNow();
  const n = slotCount(d.cfg);
  const box = d.box ?? new Slots(n);
  box.boot ??= await bootId(d.sys);
  const chain = d.chain ?? new RunnerChain(awayOf(d.cfg).githubFailures);
  // The guard restarts a loop whose beat it reads stale twice, and the cleanup below can take that long.
  try {
    writeLoopState(d.paths, { slots: { "1": { beat: beatFor("starting the loop", d.sys.now()) } }, slotCount: n });
  } catch {}
  await cleanLeftovers(d);
  writeLoopState(d.paths, { slot: "idle", slotAt: d.sys.now(), job: undefined, failing: undefined, waitingFor: undefined, kindPaused: undefined, kindChoice: undefined, slots: {}, slotCount: n, vmKind: undefined, vmSize: undefined, beside: undefined, github: undefined, imageBroken: undefined, drainingSince: undefined, heldKind: undefined, heldFor: undefined });
  writeLoopState(d.paths, { beatGraceMs: awayOf(d.cfg).heartbeatGraceMinutes * 60_000, endingAt: undefined, endingUntil: undefined });
  noteGuardRestart({ ...d, rootUid: d.checks.rootUid }, d.sys.now());
  writeState({ ...d, slot: 1 }, { beat: beatFor("starting the loop", d.sys.now()) });
  // A stuck slot ends the loop, so launchd starts it again and the start cleans up. The timer never writes a beat.
  const selfWatch: SelfWatch = { live: new Set(), started: false, lastTick: null, halted: () => box.halt !== undefined };
  const selfCheck = d.sys.every(SELF_CHECK_MS, () => {
    checkSelf(d, selfWatch);
    try {
      showHold(d, box);
    } catch {}
  });
  const updated = () => commitNow() !== startCommit || (d.relabel?.() ?? false);
  const proven = () => proofHolds(readProof(d.paths.projectState), forKind(d.cfg, "linux").image, installedCommit(d.paths.installed));
  const kept = readProof(d.paths.projectState);
  writeLoopState(d.paths, { linuxProof: kept ? `${proven() ? "passed" : kept.ok ? "passed for an older image or install, so it runs again" : "FAIL"}: ${kept.detail}` : undefined });
  if (kindsOf(d.cfg).length > servedKinds(d).length) d.log.write("Linux jobs wait for the Linux runner: type taskbox update once more as your admin user");
  let how = "";
  const ev = {
    now: () => d.sys.now(),
    mode: (m: string) => {
      if (m === how) return;
      how = m;
      d.log.write(m === "source" ? "choosing by the job source's waiting jobs" : m.startsWith("follow: ") ? `following the jobs the VMs take: ${m.slice(8)}` : `taking turns: ${m.replace(/^turns: /, "")}`);
      writeLoopState(d.paths, { kindChoice: m });
    },
    why: (slot: number, why: string) => writeState({ ...d, slot }, { why: clean(why).slice(0, 200) }),
    paused: (k: Kind, until: number, why: string) => {
      d.log.write(`FAIL: ${why}, so the box starts none until ${new Date(until).toISOString()}`);
      writeLoopState(d.paths, { kindPaused: `${why}, so the box starts no ${KIND_WORD[k]} VM for an hour` });
    },
    resumed: (k: Kind) => {
      d.log.write(`${KIND_WORD[k]} VMs run jobs again`);
      writeLoopState(d.paths, { kindPaused: undefined });
    },
  };
  const source: JobSource = d.source ?? new NoSource();
  box.startedAt = d.sys.now();
  box.logicalCpus ??= await readLogicalCpus(d.sys);
  let peerWaitFrom: number | undefined;
  const peerUp = () => [...box.held.values()].some((o) => o.up && o.vm);
  const peerReady = () => {
    if (n === 1 || peerUp()) {
      peerWaitFrom = undefined;
      return true;
    }
    peerWaitFrom ??= d.sys.now();
    return d.sys.now() - peerWaitFrom >= PEER_WAIT_MS;
  };
  const c: LoopShared = {
    box,
    startCommit,
    commitNow,
    updated,
    held: new Set<Kind>(),
    pullWhy: new Map<Kind, string>(),
    refetch: new Set<Kind>(),
    nextPull: new Map<Kind, number>(),
    pulling: false,
    proving: false,
    nextProof: 0,
    proofInfra: 0,
    peerTries: 0,
    proofDue: () => !gateOf(d).wait && heldNow({ ...d, box }) === 0 && c.held.has("linux") && servedKinds(d).includes("linux") && (readAsk(loopAsks(d), "selftest") !== undefined || (d.sys.now() >= c.nextProof && (!proven() ? peerReady() : n > 1 && c.peerTries < PEER_TRIES && !readProof(d.paths.projectState)?.peers && peerUp()))),
    served: () => servedKinds(d).filter((k) => c.held.has(k) && (k !== "linux" || proven())),
    choose:
      d.chooseKind ??
      schedule({
        cfg: d.cfg,
        source,
        ev,
        slots: n,
        occupants: () => [...box.held.values()],
        claim: (o) => box.held.set(o.slot, o),
        history: () => box.history(kindsOf(d.cfg), (k) => sizesOf(d.cfg, k).map((z) => z.name)),
        budget: () => lessHeld(budgetOf(d.cfg, box.totalGB, box.logicalCpus), roomHeld(d.workspaces?.() ?? NONE)),
        held: () => heldNow({ ...d, box }),
        seen: (s) => {
          noteSource(d, s);
        },
      }),
  };
  // A worker that throws stops the others' waiting VMs; running jobs finish before the error goes on.
  selfWatch.started = true;
  let results: PromiseSettledResult<number>[];
  try {
    results = await Promise.allSettled(
      Array.from({ length: n }, (_, i) => {
        selfWatch.live.add(i + 1);
        return slotWorker({ ...d, slot: i + 1, box, chain }, c)
          .catch((e: unknown) => {
            box.fatal ??= e;
            box.halt ??= RESTART;
            markEnding(d);
            throw e;
          })
          .finally(() => {
            selfWatch.live.delete(i + 1);
            // Its last beat goes, so the guard's watch never takes a returned worker for a frozen loop (loopwatch.ts).
            writeLoopState(d.paths, {}, { slot: i + 1, patch: { beat: undefined } });
          });
      }),
    );
  } finally {
    selfCheck();
  }
  if (box.fatal !== undefined) throw box.fatal;
  for (const r of results) if (r.status === "fulfilled" && r.value === 0) return 0;
  return RESTART;
}

function showHold(d: Pick<LoopDeps, "paths" | "workspaces">, box: Slots): void {
  const r = holdReason(d.workspaces?.() ?? NONE);
  const key = r ? `${r.kind}:${r.text}` : undefined;
  if (key === box.holdShown) return;
  box.holdShown = key;
  writeLoopState(d.paths, { heldKind: r?.kind, heldFor: r?.text });
}

async function slotWorker(d: LoopDeps, c: LoopShared): Promise<number> {
  const multi = c.box.count > 1;
  let last: { kind: Kind; outcome: JobOutcome } | undefined;
  let waits: Wait[] = [];
  let waiting: { key: string; since: number } | undefined;
  let heldEmptyShown: boolean | undefined;
  for (;;) {
    if (c.box.halt !== undefined) return c.box.halt;
    if (c.updated()) return RESTART;
    const w = await whyWait(d);
    showHold(d, c.box);
    // Checked though only an empty slot reaches here: the guard lets a waiting Whole go active on it.
    const heldEmpty = (w?.key === "workspace" || (w?.key === "paused" && slotHeld(d))) && !c.box.held.has(d.slot);
    if (heldEmpty !== heldEmptyShown) {
      heldEmptyShown = heldEmpty;
      writeLoopState(d.paths, {}, { slot: d.slot, patch: { heldEmpty: heldEmpty || undefined } });
    }
    if (w?.key === "paused") {
      c.box.drained.add(d.slot);
      // Stopped: the loop exits 0, and launchd keeps it down until taskbox start.
      if (c.box.drained.size === c.box.count && c.box.halt === undefined) {
        const g = gateOf(d);
        if (g.gen >= 0 && c.box.emptyFor !== g.gen) {
          c.box.emptyFor = g.gen;
          writeLoopState(d.paths, { controlEmpty: g.gen });
        }
        if (g.stopped) {
          d.log.write("stopped: every job finished, so the loop stops until taskbox start");
          markEnding(d);
          c.box.halt = 0;
          return 0;
        }
      }
    } else c.box.drained.delete(d.slot);
    if (w) {
      if (waiting?.key !== w.key) {
        if (waiting) waits.push({ why: waiting.key, minutes: Math.round((d.sys.now() - waiting.since) / 60_000) });
        waiting = { key: w.key, since: d.sys.now() };
        if (d.slot === 1 || w.key === "memory" || w.key === "workspace") d.log.write(`${multi ? `slot ${d.slot}: ` : ""}no new VM: ${w.text}`);
      }
      writeState(d, { slot: "waiting", waitingFor: w.text, slotAt: waiting.since });
      await d.sys.sleep(HOLD_CHECK_MS);
      continue;
    }
    if (waiting) {
      waits.push({ why: waiting.key, minutes: Math.round((d.sys.now() - waiting.since) / 60_000) });
      if (d.slot === 1 || waiting.key === "memory" || waiting.key === "workspace") d.log.write(`${multi ? `slot ${d.slot}: ` : ""}starting VMs again`);
      writeState(d, { slot: "idle", waitingFor: undefined, slotAt: d.sys.now() });
      waiting = undefined;
    }
    for (const k of c.box.missing) {
      c.held.delete(k);
      c.nextPull.delete(k);
      c.box.missing.delete(k);
      c.refetch.add(k);
    }
    const askedPull = (k: Kind) => readAsk(loopAsks(d), `image-${k}`) !== undefined;
    for (const k of kindsOf(d.cfg)) if (c.held.has(k) && askedPull(k)) takeAsk(loopAsks(d), `image-${k}`, () => d.sys.now())?.done({ text: "it was held already" });
    const due = kindsOf(d.cfg).filter((k) => !c.held.has(k) && ((c.nextPull.get(k) ?? 0) <= d.sys.now() || askedPull(k)));
    let stoppedToWait = false;
    if (due.length && !c.pulling) {
      c.pulling = true;
      try {
        const listed = new Set((await engineOf(d).list().catch(() => [])).filter((v) => v.image).map((v) => v.name));
        const onDisk = (k: Kind) => (listed.has(forKind(d.cfg, k).image) ? 0 : 1);
        for (const k of due.sort((a, b) => onDisk(a) - onDisk(b))) {
          c.box.downloadGB = forKind(d.cfg, k).imageGB ?? 0;
          const asked: AskSteps | undefined = takeAsk(loopAsks(d), `image-${k}`, () => d.sys.now());
          asked?.phase("downloading", "starting");
          let cancelled = false;
          let said = "";
          const onPull = () => {
            if (!asked) return false;
            if (asked.cancelled()) return (cancelled = true), "the pull was cancelled";
            const line = pullLine(readPull(kindDeps(d, k).paths.pull), d.sys.now()).slice(0, 120);
            if (line !== said) asked.progress((said = line));
            return false;
          };
          const got = await ensureImage(kindDeps({ ...d, checks: { ...d.checks, vmsRunning: c.box.othersUp(d.slot).length } }, k), () => c.updated() || c.box.halt !== undefined || (gateOf(d).wait && "the box isn't active (taskbox pause, drain or stop); it starts again after") || (slotHeld(d) && "a workspace holds the box; it starts again after") || onPull())
            .finally(() => (c.box.downloadGB = 0))
            .catch((e: Error) => {
              const why = `the ${KIND_WORD[k]} image: ${e.message}`;
              d.log.write(why);
              c.pullWhy.set(k, why);
              return "failed" as const;
            });
          if (got === "failed") asked?.fail(c.pullWhy.get(k) ?? "the download failed");
          if (got === "stopped" && cancelled) {
            c.nextPull.set(k, d.sys.now() + 10 * 60_000);
            continue;
          }
          if (got === "stopped" && c.box.halt === undefined && !c.updated() && (gateOf(d).wait || slotHeld(d))) {
            stoppedToWait = true;
            break;
          }
          if (got === "stopped") return c.box.halt ?? RESTART;
          if (got === "ready" && c.refetch.has(k)) {
            // Tart may list an image whose files are gone, which another fetch won't mend.
            c.refetch.delete(k);
            const kd = kindDeps(d, k);
            if ((kd.imageCheck ?? (() => engineOf(kd).imageProblem(kd.cfg.image)))() === IMAGE_GONE) {
              d.log.write(`the ${KIND_WORD[k]} image is listed, but its files are missing`);
              writeState(d, { imageBroken: `the ${KIND_WORD[k]} image is listed, but its files are missing, so the loop starts none of its VMs` });
              c.nextPull.set(k, d.sys.now() + 3600_000);
              continue;
            }
            writeState(d, { imageBroken: undefined });
          }
          if (got === "ready") {
            asked?.done({ text: forKind(d.cfg, k).image.split("@")[0]! });
            c.held.add(k);
            c.pullWhy.delete(k);
            await removeOldImages(d);
          } else c.nextPull.set(k, d.sys.now() + (c.held.size ? 3600_000 : 10 * 60_000));
        }
      } finally {
        c.pulling = false;
      }
    }
    if (stoppedToWait) continue;
    if (toolsOn(d.cfg) && (await toolsStep(d, c))) continue;
    if (!c.proving && c.held.has("macos")) await autoTrial(d, c.box).catch((e: Error) => d.log.write(`the release trial check failed: ${String(e?.message ?? e).slice(0, 120)}`));
    if (!c.proving && readAsk(loopAsks(d), "release") !== undefined && !gateOf(d).wait && heldNow({ ...d, box: c.box }) === 0 && c.held.has("macos")) {
      c.proving = true;
      const mac = forKind(d.cfg, "macos");
      c.box.held.set(d.slot, { slot: d.slot, kind: "macos", labels: [], job: true, up: true, size: DEFAULT_SIZE, memoryMB: mac.vmMemoryMB, cpus: mac.vmCpus });
      try {
        await releaseTrialStep(d);
      } finally {
        c.box.release(d.slot, d.sys.now());
        c.proving = false;
      }
      continue;
    }
    if (c.proofDue() && !c.proving) {
      c.proving = true;
      const asked = takeAsk(loopAsks(d), "selftest", () => d.sys.now());
      const why = asked ? "asked" : "scheduled";
      const began = d.sys.now();
      const ms = () => d.sys.now() - began;
      asked?.phase("proving", "starting a Linux VM under a job's network rules");
      const small = smallestSize(d.cfg, "linux");
      c.box.held.set(d.slot, { slot: d.slot, kind: "linux", labels: [], job: true, up: true, size: small.name, memoryMB: small.vmMemoryMB, cpus: small.vmCpus });
      try {
        const dl = kindDeps(d, "linux", small.name);
        const ctx = { ...dl.checks, vmsRunning: c.box.others(d.slot).length };
        const pre = await (dl.prestart ? dl.prestart(ctx) : runChecks(rows("prestart", ctx), ctx)).catch(() => [{ name: "Pre-start check", status: "FAIL" as const, detail: "errored" }]);
        if (!allOk(pre)) {
          d.log.write(`no Linux proof: a check failed (${pre.filter((x) => x.status === "FAIL").map((x) => x.name).join(", ")})`);
          asked?.fail(`a check failed before the VM started: ${pre.filter((x) => x.status === "FAIL").map((x) => x.name).join(", ")}`);
          c.nextProof = d.sys.now() + 10 * 60_000;
          await d.sys.sleep(60_000);
          continue;
        }
        d.log.write("proving a Linux VM under Softnet reaches nothing on the box or the LAN");
        writeState(d, { slot: "proving Linux", slotAt: d.sys.now(), vmKind: "linux" });
        const r: ProofRun = await (d.proveLinux ?? (() => proveLinux(d)))().catch((e: Error) => ({ ok: false, detail: `the proof errored: ${e.message}`, infra: true }));
        if (r.notRun) {
          d.log.write(`no Linux proof yet: ${r.detail}`);
          selftestEvent(d, "not-run", `The selftest didn't run: ${r.detail}.`, { why, ms: ms() }, asked?.op.id);
          asked?.fail(`it didn't run: ${r.detail}`);
          writeState(d, { slot: "idle", slotAt: d.sys.now(), vmKind: undefined });
          c.nextProof = d.sys.now() + 10 * 60_000;
          continue;
        }
        // A proof that couldn't run says nothing about Softnet, so the last result stands.
        if (r.infra) {
          c.proofInfra++;
          const wait = c.proofInfra > PROOF_INFRA_FAST ? 3600_000 : awayOf(d.cfg).proofRetryMinutes * 60_000;
          c.nextProof = d.sys.now() + wait;
          d.log.write(`the Linux proof couldn't run: ${r.detail}`);
          selftestEvent(d, "not-run", `The selftest couldn't run: ${r.detail}.`, { why, ms: ms() }, asked?.op.id);
          asked?.fail(`it couldn't run: ${r.detail}`);
          const held = proofHolds(readProof(d.paths.projectState), forKind(d.cfg, "linux").image, installedCommit(d.paths.installed));
          writeState(d, { ...infraProofLine(held, r.detail, c.nextProof), slot: "idle", slotAt: d.sys.now(), vmKind: undefined });
          continue;
        }
        c.proofInfra = 0;
        const image = forKind(d.cfg, "linux").image;
        writeProof(d.paths.projectState, { v: 1, at: d.sys.now(), ok: r.ok, image, commit: installedCommit(d.paths.installed), detail: r.detail, ...(r.peers !== undefined ? { peers: r.peers } : {}) });
        d.log.write(`${r.ok ? "Linux proof passed" : "FAIL: Linux proof"}: ${r.detail}`);
        selftestEvent(d, r.ok ? "passed" : "failed", `The selftest ${r.ok ? "passed" : "failed"}: ${r.detail}.`, { why, ms: ms() }, asked?.op.id);
        if (asked) {
          if (r.ok) asked.done({ detail: r.detail.slice(0, 200) });
          else asked.fail(r.detail, { detail: r.detail.slice(0, 200) });
        }
        writeState(d, { linuxProof: `${r.ok ? "passed" : "FAIL"}: ${r.detail}`, slot: "idle", slotAt: d.sys.now(), vmKind: undefined });
        if (!r.ok) c.nextProof = d.sys.now() + PROOF_RETRY_MS;
        else if (c.box.count > 1 && !r.peers) {
          c.nextProof = d.sys.now() + PEER_WAIT_MS;
          if (++c.peerTries >= PEER_TRIES) d.log.write(`the Linux proof tried no other job VM ${PEER_TRIES} times, so it stops trying until the loop restarts`);
        }
        continue;
      } finally {
        c.box.release(d.slot, d.sys.now());
        c.proving = false;
      }
    }
    if (!c.box.held.has(d.slot) && d.sys.now() - c.box.leakCheckAt >= LEAK_CHECK_MS) await cleanLeakedVms({ ...d, box: c.box });
    const chosen = await c.choose(last, c.served(), d.slot);
    const budgetNow = holdsLine(budgetOf(d.cfg, c.box.totalGB, c.box.logicalCpus), [...c.box.held.values()]);
    if (budgetNow !== c.box.budgetShown) {
      c.box.budgetShown = budgetNow;
      writeLoopState(d.paths, { budget: budgetNow });
    }
    // A waiting VM gives way once the proof is due; with more than one slot, only the highest, and only when none is free.
    const proofWants = () => {
      if (!c.proofDue() || c.proving) return false;
      if (slotHeld(d)) return false;
      if (!multi) return true;
      if (c.box.held.size < c.box.count) return false;
      const idle = [...c.box.held.values()].filter((o) => !o.job).sort((a, b) => b.slot - a.slot);
      return idle[0]?.slot === d.slot;
    };
    const turn: Turn | undefined =
      chosen && {
        ...chosen,
        giveWay: async () => proofWants() || (chosen.giveWay ? await chosen.giveWay() : false),
      };
    if (!turn) {
      if (multi && c.served().length) writeState(d, { slot: "idle", waitingFor: undefined, slotAt: d.sys.now(), vmKind: undefined });
      else writeState(d, { slot: "waiting", waitingFor: (!c.served().length && [...c.pullWhy.values()].join("; ")) || "no kind of VM can start now", slotAt: d.sys.now() });
      await d.sys.sleep(multi ? QUEUE_POLL_MS : 60_000);
      continue;
    }
    const z = sizeOf(d.cfg, turn.kind, turn.size);
    c.box.held.set(d.slot, { slot: d.slot, kind: turn.kind, labels: turn.labels?.length ? turn.labels : labelsFor(d.cfg, turn.kind), job: false, since: c.box.held.get(d.slot)?.since ?? d.sys.now(), size: z.name, memoryMB: z.vmMemoryMB, cpus: z.vmCpus });
    let outcome: JobOutcome;
    try {
      outcome = await oneJob(d, c.commitNow, c.startCommit, waits.slice(-10), turn);
    } catch (e) {
      d.log.write(`error: ${(e as Error).message}`);
      outcome = "prestart-failed";
    } finally {
      c.box.release(d.slot, d.sys.now());
    }
    last = { kind: turn.kind, outcome };
    if (outcome === "gave-way") continue;
    waits = [];
    if (outcome === "update" || outcome === "halted") return c.box.halt ?? RESTART;
    // Softnet must drop root once the guest is up. Exit 0, so launchd does not restart the loop
    // and the box shows offline until someone at the box looks.
    if (outcome === "softnet-root") {
      c.box.halt = 0;
      markEnding(d);
      return 0;
    }
    if (outcome === "held-back" || outcome === "guard-closed") await d.sys.sleep(HOLD_CHECK_MS);
    else if (outcome !== "done" && outcome !== "ceiling") await d.sys.sleep(60_000);
  }
}
