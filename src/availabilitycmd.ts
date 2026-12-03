// Each is a request in the service spool, which the guard takes and answers.
import { type Action, argsProblem, changeControl, launchLoop, readControl, requestOf, running, startHere, stopHere } from "./availability.ts";
import type { BoxCtx, Outcome } from "./command.ts";
import { duration, EXIT } from "./command.ts";
import { err } from "./cmdkit.ts";
import { rootState } from "./core/paths.ts";
import { argsOf } from "./core/statement.ts";
import { readStateJson } from "./config.ts";
import { switchUserHow } from "./state.ts";
import { askGuard, followOp, guardDown, type Interrupt, onInterrupt, WATCH_MS } from "./opcmd.ts";
import { availability } from "./copy/index.ts";

export const FIRST_LINE = availability.stopFirstLine;

const NEXT: Record<Action, string> = { pause: availability.nextAfterPause, drain: availability.nextAfterDrain, stop: availability.nextAfterStop, resume: availability.nextAfterResume, start: availability.nextAfterStart };
const DID: Record<Action, string> = { pause: availability.didPause, drain: availability.didDrain, stop: availability.didStop, resume: availability.didResume, start: availability.didStart };
const DONE = { drain: availability.doneDrain, stop: availability.doneStop };

// Pause and resume are availability, not security: an admin at the box's own screen runs them through sudo, unsigned.
// Over SSH they still need an approver key's signature. Every other action is the service account's or the controller's.
async function localAdmin(c: BoxCtx, action: Action): Promise<string | undefined> {
  const name = c.env.SUDO_USER;
  if (!name || name === "root" || !/^[a-z_][a-z0-9_.-]{0,31}$/.test(name)) return availability.notYours(action, c.S);
  const { isAdmin } = await import("./elevate.ts");
  if (!(await isAdmin(c.ops.sys, name).catch(() => false))) return availability.notYours(action, c.S);
  const { overSsh } = await import("./cmdkit.ts");
  if (await overSsh(c)) return availability.adminOverSsh(action);
  return undefined;
}

// As root, through the lock on control.json, as an update's own drain and resume do (update/box.ts).
async function adminApply(c: BoxCtx, action: "pause" | "resume", args: Record<string, unknown>): Promise<Outcome> {
  const s = rootState(c.root);
  const rootUid = c.deps.rootUid ?? 0;
  const { eventLog } = await import("./core/events.ts");
  const { uidOf } = await import("./accounts.ts");
  const kick = async () => {
    const uid = await uidOf(c.ops.sys, c.own.service).catch(() => undefined);
    return uid === undefined ? availability.serviceUidUnreadable : launchLoop({ sys: c.ops.sys, paths: c.own, uid });
  };
  const events = eventLog("guard", { dir: s.events, owner: rootUid, ...(c.chown ? { chown: c.chown } : {}) }, c.ops.sys);
  const before = readControl(s.control, rootUid);
  const r = await changeControl({ sys: c.ops.sys, state: s, rootUid, ...(c.chown ? { chown: c.chown } : {}), events, log: () => {}, kick }, requestOf(action, args, availability.actorAnAdmin));
  c.say(r.said);
  if (!r.ok) return { exit: EXIT.failed, ...(r.op ? { result: { op: r.op } } : {}), error: err(r.code ?? "failed", r.said) };
  const changed = r.changed && (before.kind !== "ok" || before.value.gen !== r.state.gen);
  if (action === "pause" && changed) for (const l of [availability.pauseLeaveLoggedIn(c.S), ...switchUserHow(c.S)]) c.say(l);
  return { exit: EXIT.ok, changed, result: { availability: r.state.availability }, did: changed ? DID[action] : availability.nothingChanged, next: NEXT[action] };
}

export async function availabilityRun(c: BoxCtx, action: Action, o: { interrupt?: Interrupt } = {}): Promise<Outcome> {
  if ((action === "pause" || action === "resume") && (c.uid === 0 || c.uid === c.deps.rootUid) && c.uid !== c.cu) {
    const no = await localAdmin(c, action);
    if (no) {
      c.say(no);
      return { exit: EXIT.failed, error: err("denied", no, "at-the-box") };
    }
    const args = argsOf(c);
    const bad = argsProblem(action, args);
    if (bad) {
      c.say(availability.argsProblemLine(`${bad[0]!.toUpperCase()}${bad.slice(1)}`));
      return { exit: EXIT.usage, error: err("usage", bad) };
    }
    return adminApply(c, action, args);
  }
  if (c.cu === undefined || c.uid !== c.cu) {
    const line = availability.notYours(action, c.S);
    c.say(line);
    return { exit: EXIT.failed, error: err("denied", line, "at-the-box") };
  }
  const args = argsOf(c);
  const bad = argsProblem(action, args);
  if (bad) {
    c.say(availability.argsProblemLine(`${bad[0]!.toUpperCase()}${bad.slice(1)}`));
    return { exit: EXIT.usage, error: err("usage", bad) };
  }
  if (action === "stop") c.say(FIRST_LINE);
  const s = rootState(c.root);
  const rootUid = c.deps.rootUid ?? 0;
  const jobs = () => running(readStateJson<{ slots?: unknown }>(c.own.loopState)?.slots);
  if (action === "stop" && args.force === true && c.flags.yes === undefined && jobs().length) {
    if (c.deps.terminal?.() === false) {
      const line = availability.forceNoTerminal;
      c.say(line);
      return { exit: EXIT.usage, error: err("usage", line, "at-the-box") };
    }
    const n = jobs().length;
    const a = (await c.ask(availability.forceAsk(n === 1 ? availability.forceJobRunning : availability.forceJobsRunning(n), jobs().join(", "), n === 1 ? availability.forceIt : availability.forceThem, args.timeout ? availability.forceAfter(String(args.timeout)) : availability.forceNow))).trim().toLowerCase();
    if (a !== "yes") {
      c.say(availability.notStopped);
      return { exit: EXIT.failed, did: availability.nothingChanged };
    }
  }
  const down = await guardDown(c);
  if (down) return breakGlass(c, action, args, down);
  const before = readControl(s.control, rootUid);
  const r = await askGuard(c, "service", action, args);
  if (!r.ok) return r.out;
  const out = r.outcome;
  c.say(out.said);
  if (!out.ok) return { exit: out.code === "expired" ? EXIT.denied : EXIT.failed, result: { request: r.id, ...(out.op ? { op: out.op } : {}) }, error: err(out.code ?? "failed", out.said) };
  const after = readControl(s.control, rootUid);
  const changed = after.kind === "ok" && (before.kind !== "ok" || before.value.gen !== after.value.gen);
  // The loop runs in the service's login session: paused, it keeps beating, so an update can prove.
  if (action === "pause" && changed) for (const l of [availability.pauseLeaveLoggedIn(c.S), ...switchUserHow(c.S)]) c.say(l);
  const result = { request: r.id, ...(out.op ? { op: out.op } : {}), availability: after.kind === "ok" ? after.value.availability : "active" };
  if ((action === "drain" || action === "stop") && out.op && c.flags.detach === undefined) {
    const limit = typeof c.flags.timeout === "string" ? duration(c.flags.timeout)! : 0;
    const undo = action === "drain" ? availability.undoDrain : availability.undoStop;
    c.say(availability.ctrlC(action, undo));
    const interrupt = o.interrupt ?? onInterrupt();
    try {
      return { ...(await followOp(c, out.op, { polls: limit ? Math.ceil(limit / WATCH_MS) : 0, interrupt, again: availability.askAgain(action), undo, done: DONE[action] })), changed, did: DID[action] };
    } finally {
      if (!o.interrupt) interrupt.off();
    }
  }
  if (out.op) c.say(availability.itsOp(out.op, action));
  return { exit: EXIT.ok, changed, result, did: changed ? DID[action] : availability.nothingChanged, next: NEXT[action] };
}

// The guard is down: stop --force and start act on the loop here. control.json is root's and isn't changed.
async function breakGlass(c: BoxCtx, action: Action, args: Record<string, unknown>, why: string): Promise<Outcome> {
  const sd = { sys: c.ops.sys, paths: c.own, uid: c.uid, say: c.say, rootUid: c.deps.rootUid ?? 0 };
  if (action === "stop" && args.force === true) {
    c.say(availability.guardDownStopHere(why));
    const { loadConfig } = await import("./config.ts");
    const { Log } = await import("./log.ts");
    const { cleanLeftovers } = await import("./loop.ts");
    const log = new Log(c.own.log);
    const code = await stopHere({ ...sd, log: (l) => log.write(l), cleanVms: async () => cleanLeftovers({ sys: c.ops.sys, cfg: loadConfig(c.own.app, c.own.boxSettings), paths: c.own, log }) });
    return { exit: code, changed: code === 0, did: code === 0 ? availability.didStopHere : availability.nothingChanged };
  }
  if (action === "start") {
    c.say(availability.guardDownStartHere(why));
    const code = await startHere(sd);
    return { exit: code, changed: code === 0, did: code === 0 ? availability.didStartHere : availability.nothingChanged };
  }
  const line = availability.guardDownNothingTakes(why, action);
  c.say(line);
  return { exit: EXIT.failed, error: err("failed", line, "at-the-box") };
}
