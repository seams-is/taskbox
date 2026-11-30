// control.json (root's, written only by the guard) is the truth: written first, then the op it names, and every
// guard tick reconciles the two, so a power cut between the writes leaves nothing running it doesn't name.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { duration, type ErrorCode } from "./command.ts";
import { AGENT_LABEL, LAUNCHCTL_MS, type Paths } from "./config.ts";
import { STALE_MS } from "./guardwatch.ts";
import { bootId, isBootId, monoNow } from "./core/boot.ts";
import type { HandlerCtx, Answer } from "./core/dispatch.ts";
import type { EventLog } from "./core/events.ts";
import { isId, type Rand, realRand } from "./core/ids.ts";
import { begin, end as endOp, listOps, type Op, opEvent, readOp, toPhase, withProgress, writeOp } from "./core/ops.ts";
import { type RootState, rootStateOf } from "./core/paths.ts";
import { isObj, plain, type Read, readOwnedJson, withLock, writeOwnedText, type WriteRules } from "./core/rootfile.ts";
import type { Json } from "./core/statement.ts";
import { serviceName } from "./names.ts";
import { opType } from "./optypes/index.ts";
import { clean } from "./progress.ts";
import type { Sys } from "./sys.ts";

export interface StopDeps {
  sys: Sys;
  paths: Paths;
  uid: number;
  say(line: string): void;
  // The loop ends without deleting them, so they would keep their disk, and any still running their memory and CPUs.
  cleanVms?(): Promise<{ removed: number; failed: number }>;
  log?(line: string): void;
}

const domain = (uid: number) => `gui/${uid}`;

// A loaded label can run again by itself, so stop takes out every one.
async function loadedLabels(sys: Pick<Sys, "run">, uid: number, labels: string[]): Promise<{ label: string; state: string }[]> {
  const out: { label: string; state: string }[] = [];
  for (const label of labels) {
    const r = await sys.run("/bin/launchctl", ["print", `${domain(uid)}/${label}`], { timeoutMs: 5_000 });
    if (r.code === 0) out.push({ label, state: /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim() ?? "" });
  }
  return out;
}

export const STOP_WAIT_MS = 30_000;

export async function loopRunning(sys: Pick<Sys, "run">, uid: number): Promise<boolean> {
  return (await loadedLabels(sys, uid, [AGENT_LABEL])).some((l) => l.state === "running");
}

export function readStopped(paths: Pick<Paths, "installId">, rootUid = 0): { at: number } | undefined {
  const r = readControl(rootStateOf(paths).control, rootUid);
  return r.kind === "ok" && r.value.availability === "stopped" ? { at: r.value.since } : undefined;
}

export function stoppedLine(at: number): string {
  const t = new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `stopped by taskbox stop at ${t}. Type taskbox start as ${serviceName()}, or from the controller, and it carries on.`;
}

// Only the guard writes control.json, so the next login runs the loop if it says active.
export async function stopHere(d: StopDeps): Promise<number> {
  if (!(await loadedLabels(d.sys, d.uid, [AGENT_LABEL])).length) {
    d.say("The loop isn't running here already.");
    return 0;
  }
  // Counted in passes, so a slow launchctl can't stretch it far past STOP_WAIT_MS and no clock step moves it.
  let refused: string | undefined;
  let told = false;
  for (let pass = 0; ; pass++) {
    const loaded = await loadedLabels(d.sys, d.uid, [AGENT_LABEL]);
    if (!loaded.length) break;
    if (pass >= STOP_WAIT_MS / 1_000) {
      const why = refused ?? `launchd still has it ${STOP_WAIT_MS / 1000} s after it was taken out`;
      d.log?.(`stop: ${loaded.map((l) => `${l.label} (${l.state})`).join(", ")} still loaded: ${why}`);
      d.say(`Could not stop the loop (${why}). Log out ${d.paths.service}: that stops it too.`);
      return 1;
    }
    for (const { label } of loaded.filter((l) => l.state !== "SIGTERMed")) {
      const r = await d.sys.run("/bin/launchctl", ["bootout", `${domain(d.uid)}/${label}`], { timeoutMs: LAUNCHCTL_MS });
      if (r.code !== 0 && refused === undefined) refused = clean(r.stderr.trim()).slice(0, 120) || `launchctl exit ${r.code}`;
    }
    if (!told && pass >= 2) {
      d.say("Waiting for the loop to end.");
      told = true;
    }
    await d.sys.sleep(1_000);
  }
  // Only now: a VM is never removed while a loop may still use it.
  if (d.cleanVms) {
    const r = await d.cleanVms().catch((e: unknown) => (d.log?.(`stop: checking for the loop's VMs failed: ${e instanceof Error ? e.message : String(e)}`), undefined));
    if (!r) d.say("Couldn't check for VMs the loop left. taskbox logs says why.");
    else {
      if (r.removed) d.say(`Removed the ${r.removed === 1 ? "VM" : `${r.removed} VMs`} the loop left.`);
      if (r.failed) d.say(`${r.failed === 1 ? "A VM" : `${r.failed} VMs`} the loop left couldn't be removed. Type taskbox prune to try again.`);
    }
  }
  d.say(`Stopped here, at the box. control.json isn't changed while the guard is down, so logging in as ${d.paths.service} again starts the loop.`);
  return 0;
}

export async function launchLoop(d: Pick<StopDeps, "sys" | "paths" | "uid">): Promise<string | undefined> {
  if (await loopRunning(d.sys, d.uid)) return undefined;
  const boot = await d.sys.run("/bin/launchctl", ["bootstrap", domain(d.uid), d.paths.agentPlist], { timeoutMs: LAUNCHCTL_MS });
  if (boot.code !== 0) await d.sys.run("/bin/launchctl", ["kickstart", `${domain(d.uid)}/${AGENT_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
  for (let i = 0; i < 10 && !(await loopRunning(d.sys, d.uid)); i++) await d.sys.sleep(500);
  if (await loopRunning(d.sys, d.uid)) return undefined;
  return clean(boot.stderr.trim()).slice(0, 120) || `launchctl exit ${boot.code}`;
}

// The note counts only while it was written with the guard down and the guard hasn't beaten since.
// Root never writes in the service's home, so a new gen leaves the note naming nothing.
export interface StartedHere {
  v: 1;
  gen: number;
  boot: string;
  mono: number;
}
export const startedHereFile = (p: Pick<Paths, "loopState">) => join(dirname(p.loopState), "started-here.json");
const hereOf = (v: unknown): StartedHere | string => (isObj(v) && Object.keys(v).sort().join(",") === "boot,gen,mono,v" && v.v === 1 && Number.isSafeInteger(v.gen) && isBootId(v.boot) && Number.isSafeInteger(v.mono) ? (v as unknown as StartedHere) : "it isn't a start note taskbox writes");
export function readStartedHere(p: Pick<Paths, "loopState">, owner: number): StartedHere | undefined {
  const r = readOwnedJson(startedHereFile(p), { owner, max: 256 }, hereOf);
  return r.kind === "ok" ? r.value : undefined;
}
export function downAtNote(note: StartedHere, beat: { boot: string; mono: number } | undefined, boot: string | undefined): boolean {
  if (boot === undefined || note.boot !== boot) return false;
  return !beat || beat.boot !== boot || note.mono - beat.mono > STALE_MS;
}

// Runs past a stopped, draining or paused state the guard can't change yet.
export async function startHere(d: StopDeps & { rootUid?: number }): Promise<number> {
  const c = readControl(rootStateOf(d.paths).control, d.rootUid ?? 0);
  const [boot, mono] = [await bootId(d.sys), await monoNow(d.sys)];
  if (c.kind === "ok" && c.value.availability !== "active" && boot && mono !== undefined) writeOwnedText(startedHereFile(d.paths), JSON.stringify({ v: 1, gen: c.value.gen, boot, mono }), { mode: 0o644, owner: d.uid });
  if (await loopRunning(d.sys, d.uid)) {
    d.say("The loop runs already. It takes jobs as if active until the guard is back, which then writes the start.");
    return 0;
  }
  const why = await launchLoop(d);
  if (why) {
    d.say(`Could not start the loop (${why}). Log out ${d.paths.service} and log in again: that starts it.`);
    return 1;
  }
  d.say("Started here, at the box. The guard writes the start in control.json once it is back.");
  return 0;
}

export const AVAILABILITY = ["active", "paused", "draining", "drained", "stopped"] as const;
export type Availability = (typeof AVAILABILITY)[number];
export const ACTIONS = ["pause", "drain", "resume", "stop", "start"] as const;
export type Action = (typeof ACTIONS)[number];
export const CONTROL_V = 1;
export const CONTROL_MAX = 4096;
export const REASON_MAX = 120;

export interface MonoAt {
  boot: string;
  mono: number;
}

export interface Control {
  v: 1;
  availability: Availability;
  gen: number;
  since: number;
  actor: string;
  reason?: string;
  op?: string;
  stop?: true;
  force?: true;
  timeout?: string;
  forceAt?: MonoAt; // on this boot's monotonic clock, so no clock step forces one early
  forcing?: true;
}

export const initialControl = (): Control => ({ v: 1, availability: "active", gen: 0, since: 0, actor: "taskbox" });

const ACTOR = /^[a-z][a-z0-9 ,.():+/=_-]{0,119}$/i;
export function parseControl(v: unknown): Control | string {
  if (!isObj(v)) return "it isn't an object";
  const allowed = new Set(["v", "availability", "gen", "since", "actor", "reason", "op", "stop", "force", "timeout", "forceAt", "forcing"]);
  if (!Object.keys(v).every((k) => allowed.has(k))) return "it has fields taskbox doesn't write";
  if (v.v !== CONTROL_V) return "its version isn't one taskbox reads";
  if (!(AVAILABILITY as readonly unknown[]).includes(v.availability)) return "its availability isn't one taskbox reads";
  if (!Number.isSafeInteger(v.gen) || (v.gen as number) < 0) return "its gen isn't a count";
  if (!Number.isSafeInteger(v.since) || (v.since as number) < 0) return "its since isn't a time";
  if (typeof v.actor !== "string" || !ACTOR.test(v.actor)) return "its actor isn't a short line";
  if (v.reason !== undefined && !plain(v.reason, REASON_MAX)) return "its reason isn't a short line";
  if (v.op !== undefined && !isId("op", v.op)) return "its op isn't an op id";
  for (const k of ["stop", "force", "forcing"] as const) if (v[k] !== undefined && v[k] !== true) return `its ${k} isn't true`;
  if (v.timeout !== undefined && (typeof v.timeout !== "string" || duration(v.timeout) === undefined)) return "its timeout isn't a duration";
  if (v.forceAt !== undefined && !(isObj(v.forceAt) && isBootId(v.forceAt.boot) && Number.isSafeInteger(v.forceAt.mono) && Object.keys(v.forceAt).length === 2)) return "its forceAt isn't a point on the box's clock";
  const draining = v.availability === "draining";
  if ((v.op !== undefined) !== draining) return "only a drain or a stop in progress has an op";
  if (!draining && (v.stop || v.force || v.forceAt || v.forcing || v.timeout)) return "only a drain or a stop in progress is forced or stops";
  if (v.force && !v.forceAt) return "a forced one has no deadline";
  return v as unknown as Control;
}

export function readControl(path: string, rootUid = 0): Read<Control> {
  return readOwnedJson(path, { owner: rootUid, max: CONTROL_MAX }, parseControl);
}

type Forced = { force?: true; timeout?: string; timeoutMs?: number };

export type ControlRequest =
  | { kind: "pause"; actor: string; reason?: string }
  | ({ kind: "drain"; actor: string; reason?: string } & Forced)
  | ({ kind: "stop"; actor: string } & Forced)
  | { kind: "resume"; actor: string; onlyOp?: string }
  | { kind: "start"; actor: string; onlyOp?: string }
  | { kind: "empty"; gen: number }
  | { kind: "tick" };

const TAKES: Record<Action, readonly string[]> = { pause: ["reason"], drain: ["timeout", "force", "reason"], resume: [], stop: ["timeout", "force"], start: [] };
export function argsProblem(action: Action, args: Record<string, unknown>): string | undefined {
  const takes = TAKES[action];
  for (const k of Object.keys(args)) if (!takes.includes(k)) return takes.length ? `${action} takes ${takes.map((t) => `--${t}`).join(", ")} only` : `${action} takes no flags`;
  if (args.reason !== undefined && (!plain(args.reason, REASON_MAX) || !String(args.reason).trim())) return `--reason is a line of at most ${REASON_MAX} printable characters`;
  if (args.force !== undefined && args.force !== true) return "--force takes no value";
  if (args.timeout !== undefined && (typeof args.timeout !== "string" || duration(args.timeout) === undefined)) return "--timeout takes a duration, such as 30m";
  if (action === "drain" && args.force === true && (args.timeout === undefined || duration(String(args.timeout)) === 0)) return "drain --force needs --timeout: it stops what is left when that runs out";
  return undefined;
}

export function requestOf(action: Action, args: Record<string, unknown>, actor: string): ControlRequest {
  const forced = (): Forced => (args.force === true ? { force: true, ...(args.timeout !== undefined ? { timeout: String(args.timeout), timeoutMs: duration(String(args.timeout))! } : {}) } : {});
  const reason = args.reason !== undefined ? { reason: String(args.reason).trim() } : {};
  if (action === "pause") return { kind: "pause", actor, ...reason };
  if (action === "drain") return { kind: "drain", actor, ...reason, ...forced() };
  if (action === "stop") return { kind: "stop", actor, ...forced() };
  return { kind: action, actor };
}

export interface Applied {
  state: Control;
  changed: boolean;
  ok: boolean;
  code?: ErrorCode;
  said: string;
  start?: { type: "drain" | "stop"; params: Record<string, Json> };
  ended?: { op: string; state: "succeeded" | "cancelled"; why: string };
  events: { type: string; text: string }[];
  kick?: true;
  params?: Record<string, Json>;
}

export interface ControlNow {
  wall: number;
  at?: MonoAt;
}

const busy = (s: Control, said: string): Applied => ({ state: s, changed: false, ok: false, code: "busy", said, events: [] });
const same = (s: Control, said: string, extra: Partial<Applied> = {}): Applied => ({ state: s, changed: false, ok: true, said, events: [], ...extra });
const whatOf = (s: Control) => (s.stop ? "stop" : "drain");
const sameAsk = (a: Forced, b: Forced) => !!a.force === !!b.force && (!a.force || (a.timeout === undefined ? 0 : duration(a.timeout)) === (b.timeout === undefined ? 0 : duration(b.timeout)));

// Every change moves gen on, so a report the loop made of an older state never counts.
export function applyControl(s: Control, r: ControlRequest, now: ControlNow): Applied {
  const next = (to: Availability, actor: string, extra: Partial<Control> = {}): Control => ({ v: 1, availability: to, gen: s.gen + 1, since: now.wall, actor, ...extra });
  const forceOf = (q: Forced): Partial<Control> => {
    if (!q.force) return {};
    // With no timeout, a forced stop stops what runs at once.
    return { force: true, ...(q.timeout !== undefined ? { timeout: q.timeout } : {}), forceAt: { boot: now.at!.boot, mono: now.at!.mono + (q.timeoutMs ?? 0) } };
  };
  const paramsOf = (q: Forced): Record<string, Json> => ({ force: q.force === true, ...(q.force && q.timeout !== undefined ? { timeout: q.timeout } : {}) });
  const ending = (why: string, state: "succeeded" | "cancelled" = "cancelled") => (s.op ? { ended: { op: s.op, state, why } } : {});
  switch (r.kind) {
    case "pause": {
      if (s.availability === "active") return { state: next("paused", r.actor, r.reason ? { reason: r.reason } : {}), changed: true, ok: true, said: "Paused: the box takes no new jobs, and running jobs carry on. taskbox resume undoes it.", events: [{ type: "pause.paused", text: `The box was paused by ${r.actor}${r.reason ? `: ${r.reason}` : ""}.` }] };
      return same(s, s.availability === "stopped" ? "The loop is stopped already. taskbox start starts it." : `The box is ${s.availability} already, so it takes no new jobs.`);
    }
    case "drain":
    case "stop": {
      const want = paramsOf(r);
      // A forced one is timed on this boot's mono: with no reading it is refused, never accepted to force nothing.
      if (r.force && !now.at) return { state: s, changed: false, ok: false, code: "failed", said: `The box's clock can't be read, so a forced ${r.kind} can't be timed. Ask again in a minute, or without --force.`, events: [] };
      if (s.availability === "stopped") return same(s, "The loop is stopped already. taskbox start starts it.");
      if (r.kind === "drain" && s.availability === "drained") return same(s, "Drained already: no job runs, and none starts until taskbox resume.");
      if (s.availability === "draining") {
        const mine = r.kind === whatOf(s);
        if (r.kind === "stop" && !s.stop) {
          return { state: next("draining", r.actor, { stop: true, ...forceOf(r) }), changed: true, ok: true, said: "Stopping: running jobs finish, then the loop stops. taskbox start cancels it.", start: { type: "stop", params: want }, ...ending("taskbox stop took it over"), events: [{ type: "stop.started", text: `${r.actor} started a stop, which takes the drain over.` }] };
        }
        if (!mine) return busy(s, `A stop (${s.op}) is running. taskbox start cancels it.`);
        const had: Forced = { ...(s.force ? { force: true } : {}), ...(s.timeout !== undefined ? { timeout: s.timeout } : {}) };
        if (sameAsk(had, r)) return same(s, `The ${r.kind} (${s.op}) is running already.`, { ok: true });
        if (!s.force && r.force) return { state: { ...s, gen: s.gen + 1, ...forceOf(r) }, changed: true, ok: true, params: want, said: `The ${r.kind} now stops what is left ${r.timeoutMs ? `in ${r.timeout}` : "at once"}.`, events: [{ type: `${r.kind}.forced`, text: `${r.actor} made the ${r.kind} stop what is left ${r.timeoutMs ? `in ${r.timeout}` : "at once"}.` }] };
        return busy(s, `A ${r.kind} (${s.op}) is running with other settings. taskbox op show ${s.op} -w follows it.`);
      }
      const reason = r.kind === "drain" && r.reason ? { reason: r.reason } : s.reason && s.availability === "paused" ? { reason: s.reason } : {};
      const state = next("draining", r.actor, { ...reason, ...(r.kind === "stop" ? { stop: true as const } : {}), ...forceOf(r) });
      const said = r.kind === "stop" ? "Stopping: running jobs finish, then the loop stops. taskbox start cancels it." : "Draining: running jobs finish, and no new one starts. taskbox resume cancels it.";
      return { state, changed: true, ok: true, said, start: { type: r.kind, params: want }, events: [{ type: `${r.kind}.started`, text: `${r.actor} started a ${r.kind}${r.kind === "drain" && r.reason ? `: ${r.reason}` : ""}.` }] };
    }
    case "resume": {
      if (s.availability === "active") return same(s, "The box is active already.");
      if (s.availability === "stopped") return { state: s, changed: false, ok: false, code: "failed", said: "The loop is stopped. taskbox start starts it.", events: [] };
      if (s.availability === "draining" && s.stop) return busy(s, `A stop (${s.op}) is running. taskbox start cancels it.`);
      return { state: next("active", r.actor), changed: true, ok: true, said: s.availability === "draining" ? "Drain cancelled: the box takes new jobs again." : "Resumed: the box takes new jobs again.", ...ending(`cancelled by ${r.actor}`), events: [{ type: "resume.resumed", text: `${r.actor} resumed the box${s.availability === "draining" ? ", which cancels the drain" : ""}.` }] };
    }
    case "start": {
      if (s.availability === "active") return same(s, "The box is active already.", { kick: true });
      const cancels = s.availability === "draining" ? `, which cancels the ${whatOf(s)}` : "";
      const said = s.availability === "stopped" ? "Starting the loop: the box takes new jobs again." : s.availability === "draining" ? `${s.stop ? "Stop" : "Drain"} cancelled: the box takes new jobs again.` : "Started: the box takes new jobs again.";
      return { state: next("active", r.actor), changed: true, ok: true, said, kick: true, ...ending(`cancelled by ${r.actor}`), events: [{ type: "start.started", text: `${r.actor} started the box${cancels}.` }] };
    }
    case "empty": {
      if (s.availability !== "draining" || r.gen !== s.gen) return same(s, "");
      if (s.stop) return { state: next("stopped", s.actor), changed: true, ok: true, said: "Stopped: every job finished, and the loop stops.", ...ending("the loop stopped", "succeeded"), events: [{ type: "stop.stopped", text: "Every job finished, so the loop stops until taskbox start." }] };
      return { state: next("drained", s.actor, s.reason ? { reason: s.reason } : {}), changed: true, ok: true, said: "Drained: no job runs.", ...ending("drained", "succeeded"), events: [{ type: "drain.drained", text: "Every job finished: the box is drained, and takes none until taskbox resume." }] };
    }
    case "tick": {
      if (s.availability !== "draining" || !s.force || s.forcing || !s.forceAt) return same(s, "");
      // Another boot: the restart ended every job already, so there is nothing to force.
      if (!now.at || now.at.boot !== s.forceAt.boot || now.at.mono < s.forceAt.mono) return same(s, "");
      return { state: { ...s, gen: s.gen + 1, forcing: true }, changed: true, ok: true, said: "", events: [{ type: `${whatOf(s)}.forcing`, text: `The ${whatOf(s)} reached its deadline, so the box stops the jobs still running.` }] };
    }
  }
}

export function running(slots: unknown): string[] {
  if (!slots || typeof slots !== "object" || Array.isArray(slots)) return [];
  return Object.values(slots as Record<string, { slot?: unknown; job?: unknown }>)
    .filter((x) => x && x.slot === "running a job")
    .map((x) => (typeof x.job === "string" ? x.job.replace(/[^\x20-\x7e]/g, " ").slice(0, 40) : "a job"));
}

export interface Gate {
  wait?: { key: "paused"; text: string };
  gen: number;
  stopped: boolean;
  forcing?: "a forced drain" | "a forced stop";
}
export function controlGate(path: string, rootUid = 0, startedHere?: number): Gate {
  const r = readControl(path, rootUid);
  if (r.kind === "missing") return { gen: 0, stopped: false };
  if (r.kind === "ok" && startedHere === r.value.gen && r.value.availability !== "active") return { gen: r.value.gen, stopped: false };
  if (r.kind === "bad") return { wait: { key: "paused", text: `the box's control.json can't be read (${r.why}), so no VM starts. The guard puts it right; taskbox check says why` }, gen: -1, stopped: false };
  const c = r.value;
  const why = c.reason ? ` (${clean(c.reason).slice(0, REASON_MAX)})` : "";
  const text: Record<Availability, string> = {
    active: "",
    paused: `taskbox pause${why}: no new jobs until taskbox resume`,
    draining: c.stop ? "taskbox stop: running jobs finish, then the loop stops" : `taskbox drain${why}: running jobs finish, and no new one starts`,
    drained: `drained${why}: no new jobs until taskbox resume`,
    stopped: "taskbox stop: the loop stops until taskbox start",
  };
  return { ...(c.availability !== "active" ? { wait: { key: "paused" as const, text: text[c.availability] } } : {}), gen: c.gen, stopped: c.availability === "stopped", ...(c.forcing ? { forcing: c.stop ? ("a forced stop" as const) : ("a forced drain" as const) } : {}) };
}

export function availabilityLine(path: string, rootUid = 0): string | undefined {
  const r = readControl(path, rootUid);
  if (r.kind === "missing") return undefined;
  if (r.kind === "bad") return `not known: control.json can't be read (${r.why}), so no new job starts`;
  const c = r.value;
  if (c.availability === "active") return undefined;
  const t = new Date(c.since).toISOString().slice(11, 16);
  const what = c.availability === "draining" && c.stop ? "stopping" : c.availability;
  return `${what} since ${t} UTC, by ${clean(c.actor).slice(0, 60)}${c.reason ? `: ${clean(c.reason).slice(0, REASON_MAX)}` : ""}${c.op ? ` (${c.op})` : ""}${c.forcing ? ", stopping the jobs left" : ""}`;
}

export interface ControlDeps {
  sys: Pick<Sys, "run" | "now">;
  state: Pick<RootState, "control" | "ops">;
  rootUid: number;
  chown?: WriteRules["chown"];
  events: Pick<EventLog, "write">;
  log(line: string): void;
  kick?(): Promise<string | undefined>;
  rand?: Rand;
}

export interface Changed {
  ok: boolean;
  code?: ErrorCode;
  said: string;
  changed: boolean;
  op?: string;
  state: Control;
}

export async function controlNow(sys: Pick<Sys, "run" | "now">): Promise<ControlNow> {
  const [boot, mono] = [await bootId(sys), await monoNow(sys)];
  return { wall: sys.now(), ...(boot && mono !== undefined ? { at: { boot, mono } } : {}) };
}

const opsOf = (d: Pick<ControlDeps, "state" | "rootUid" | "chown">) => ({ dir: d.state.ops, owner: d.rootUid, ...(d.chown ? { chown: d.chown } : {}) });
const writeControl = (d: Pick<ControlDeps, "state" | "rootUid" | "chown">, s: Control) => writeOwnedText(d.state.control, `${JSON.stringify(s)}\n`, { mode: 0o644, owner: d.rootUid, ...(d.chown ? { chown: d.chown } : {}) });

// A cut between any two writes leaves control.json the truth, and reconcileOps the rest.
export async function changeControl(d: ControlDeps, r: ControlRequest, now?: ControlNow, o: { kick?: boolean } = {}): Promise<Changed> {
  const at = now ?? (await controlNow(d.sys));
  const ops = opsOf(d);
  const actor = "actor" in r ? r.actor : "taskbox";
  const out = await withLock(d.state.control, async (): Promise<Changed & { kick?: true }> => {
    const got = readControl(d.state.control, d.rootUid);
    if (got.kind === "bad") throw new Error(`control.json can't be read: ${got.why}`);
    const s = got.kind === "ok" ? got.value : initialControl();
    if ((r.kind === "resume" || r.kind === "start") && r.onlyOp !== undefined && s.op !== r.onlyOp) {
      const was = readOp(ops, r.onlyOp);
      if (was.kind === "ok" && was.value.state === "running") {
        const done = endOp(was.value, "cancelled", at.wall, { why: `cancelled by ${actor}; control.json didn't name it` });
        writeOp(ops, done);
        tell(d, opEvent(was.value, done));
      }
      return { ok: true, said: `The ${was.kind === "ok" ? was.value.type : "op"} ${r.onlyOp} is cancelled. control.json didn't name it, so the box's availability is as it was.`, changed: false, state: s };
    }
    // An update or a rollback past its drain holds the box down until it ends.
    if (r.kind === "start" || r.kind === "resume") {
      const holding = listOps(ops).ops.find((x) => x.state === "running" && (x.type === "update" || x.type === "rollback") && x.phases.indexOf(x.phase) > x.phases.indexOf("draining") && r.actor !== `${x.type} ${x.id}`);
      if (holding) return { ok: false, code: "busy", said: `The box is down for the ${holding.type} ${holding.id}, which is ${holding.phase}, and starts again when it ends. taskbox op show ${holding.id} -w follows it.`, changed: false, state: s, op: holding.id };
    }
    const a = applyControl(s, r, at);
    if (!a.changed) return { ok: a.ok, ...(a.code ? { code: a.code } : {}), said: a.said, changed: false, ...(s.op ? { op: s.op } : {}), state: s, ...(a.kick ? { kick: true as const } : {}) };
    let state = a.state;
    let begun: Op | undefined;
    if (a.start) {
      const running = listOps(ops).ops.filter((x) => x.state === "running" && x.id !== s.op);
      const b = begin(running, opType(a.start.type), { subject: "box", params: a.start.params, actor }, at.wall, d.rand ?? realRand);
      if (b.kind !== "start") return { ok: false, code: "busy", said: b.kind === "busy" ? b.why : `A ${b.op.type} (${b.op.id}) is running already.`, changed: false, state: s };
      begun = b.op;
      state = { ...state, op: b.op.id };
    }
    writeControl(d, state);
    mkdirSync(d.state.ops, { recursive: true, mode: 0o755 });
    let carried: Op["progress"] = null;
    if (a.ended) {
      const was = readOp(ops, a.ended.op);
      if (was.kind === "ok") {
        carried = was.value.progress;
        const done = endOp(was.value, a.ended.state, at.wall, { why: a.ended.why });
        writeOp(ops, done);
        tell(d, opEvent(was.value, done));
      } else d.log(`the ${a.ended.op} record couldn't be read (${was.kind === "bad" ? was.why : "missing"}); the next pass ends it if it runs`);
    }
    if (begun) {
      const op = carried ? withProgress(begun, carried) : begun;
      writeOp(ops, op);
      tell(d, opEvent(undefined, op));
    }
    if (state.op && (a.params || (state.forcing && !s.forcing))) {
      const was = readOp(ops, state.op);
      if (was.kind === "ok" && was.value.state === "running") {
        let moved: Op = a.params ? { ...was.value, params: a.params } : was.value;
        if (state.forcing && !s.forcing) moved = toPhase(moved, "forcing", { text: "stopping the jobs still running" });
        writeOp(ops, moved);
        tell(d, opEvent(was.value, moved));
      }
    }
    for (const e of a.events) tell(d, { type: e.type, text: e.text, subject: "box", actor, ...(state.op ? { op: state.op } : {}) });
    return { ok: a.ok, said: a.said, changed: true, ...(state.op ? { op: state.op } : {}), state, ...(a.kick ? { kick: true as const } : {}) };
  });
  const { kick, ...rest } = out;
  if (kick && d.kick && o.kick !== false) {
    const why = await d.kick().catch((e: unknown) => String((e as Error)?.message ?? e).slice(0, 120));
    if (why) return { ...rest, ok: false, code: "failed", said: `${rest.said} But the loop couldn't be started: ${why}. Log out the service account and log in again: that starts it.`.slice(0, 240) };
  }
  return rest;
}

export async function cancelControlOp(c: HandlerCtx, op: Op, verb: "resume" | "start", actor: string): Promise<Answer> {
  const { uidOf } = await import("./accounts.ts");
  const kick = async () => {
    const uid = await uidOf(c.sys, c.p.service).catch(() => undefined);
    return uid === undefined ? "the service account's uid can't be read" : launchLoop({ sys: c.sys, paths: c.p, uid });
  };
  const x = await changeControl({ sys: c.sys, state: c.state, rootUid: c.rootUid, ...(c.chown ? { chown: c.chown } : {}), events: c.events, log: c.log, kick }, { kind: verb, actor, onlyOp: op.id });
  return x.ok ? { ok: true, said: x.said } : { ok: false, code: x.code ?? "failed", said: x.said };
}

export function reconcileOps(d: Pick<ControlDeps, "state" | "rootUid" | "chown" | "events" | "log">, now: number): string[] {
  const ctl = readControl(d.state.control, d.rootUid);
  if (ctl.kind === "bad") return [];
  const named = ctl.kind === "ok" ? ctl.value.op : undefined;
  const ops = opsOf(d);
  const did: string[] = [];
  for (const op of listOps(ops).ops) {
    if (op.state !== "running" || (op.type !== "drain" && op.type !== "stop") || op.id === named) continue;
    const done = endOp(op, "failed", now, { why: "control.json doesn't name it: the box stopped between two writes, or control.json was written again" });
    writeOp(ops, done);
    tell(d, opEvent(op, done));
    did.push(`ended the ${op.type} ${op.id}, which control.json doesn't name`);
  }
  if (named && ctl.kind === "ok" && readOp(ops, named).kind === "missing") {
    const c = ctl.value;
    const b = begin([], opType(c.stop ? "stop" : "drain"), { subject: "box", params: { force: c.force === true, ...(c.force && c.timeout !== undefined ? { timeout: c.timeout } : {}) }, actor: c.actor }, c.since || now);
    if (b.kind === "start") {
      mkdirSync(d.state.ops, { recursive: true, mode: 0o755 });
      const op: Op = { ...b.op, id: named, ...(c.forcing ? { phase: "forcing" } : {}) };
      writeOp(ops, op);
      tell(d, opEvent(undefined, op));
      did.push(`wrote the ${op.type} ${named} control.json names, which had no record`);
    }
  }
  return did;
}

function tell(d: Pick<ControlDeps, "events" | "log">, e: { type: string; text: string; subject?: string; actor: string; op?: string } | undefined): void {
  if (!e) return;
  try {
    d.events.write({ ...e, text: e.text.slice(0, 240) });
  } catch (x) {
    d.log(`an event wasn't written (${e.type}): ${String((x as Error)?.message ?? x).slice(0, 120)}`);
  }
}

// Written over as paused, so the box never takes jobs on a state nobody can read.
export function healControl(d: Pick<ControlDeps, "state" | "rootUid" | "chown" | "events" | "log">, now: number): boolean {
  const r = readControl(d.state.control, d.rootUid);
  if (r.kind !== "bad") return false;
  d.log(`control.json couldn't be read (${r.why}), so it is written again as paused`);
  const s: Control = { v: 1, availability: "paused", gen: Math.max(1, now), since: now, actor: "taskbox", reason: "control.json couldn't be read" };
  writeControl(d, s);
  tell(d, { type: "pause.paused", text: `The box paused itself: control.json couldn't be read (${r.why}). taskbox resume undoes it.`, subject: "box", actor: "taskbox" });
  for (const l of reconcileOps(d, now)) d.log(l);
  return true;
}
