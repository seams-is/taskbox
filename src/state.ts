// The box's state for one project, as one word with what it means and the one next step. Every command's --json carries it, watch and status lead with it,
// and the root update daemon writes the same record to the taskbox status issue.
import { serviceName } from "./names.ts";
import { BUG, BUG_IF_STAYS, REPORT } from "./bug.ts";
import { beatState, restartsState } from "./beat.ts";
import { githubState } from "./ghfail.ts";
import { clean, type PullState, pullLine } from "./progress.ts";
import { stoppedLine } from "./availability.ts";
import { type LoopView, runningJobs } from "./watch.ts";
import { hhmm } from "./clock.ts";
import { common, status } from "./copy/index.ts";
import { jsonOnly } from "./help.ts";

export type StateWord = "Stopped" | "Downloading" | "Ready" | "Running" | "Waiting" | "Updating" | "Needs you" | "Failing";

export interface State {
  word: StateWord;
  detail: string;
  next: string;
  notify: boolean;
  asIs?: boolean; // the detail starts with a user name, so it keeps its case
}

export const NOTHING = common.nothingToDo;
// The fix for an update that stopped between the old layout and the links. Plain taskbox works then:
// /etc/paths.d still puts /opt/taskbox/bin on every login shell's PATH.
export const UPDATE_FIX = common.updateFix;

export interface StateInputs {
  now: number;
  loopRunning?: boolean;
  stoppedAt?: number;
  pull?: PullState;
  loop: LoopView & { failing?: string };
  updating?: string;
  others?: string[];
  unfinished?: boolean;
  service?: string;
  serviceAway?: boolean; // read as anyone but the service: the service has no login session, so the loop can't be running
  guardStaleSince?: number;
  sourceLine?: string;
  unwatched?: boolean;
}

function alongside(detail: string, others?: string[]): string {
  if (!others?.length) return detail;
  const who = others.join(" and ");
  return status.alongside(detail, who, others.length > 1 ? status.alongsideAre : status.alongsideIs);
}

function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 1 ? status.agoUnderAMinute : m < 90 ? status.agoMinutes(m) : status.agoHours(Math.round(m / 60));
}

export const softnetFix = () => status.softnetFix(serviceName(), REPORT);

export const serviceAwayLine = (s: string) => status.serviceAwayLine(s);
// Fast user switching keeps the one at the screen logged in, so the box stays theirs to use.
export const switchUserHow = (s: string) => [status.switchUserSettings(s), status.switchUserMenu];
export const serviceAwayFix = (s: string) => status.serviceAwayFix(s, switchUserHow(s).join(" "));

export function computeState(i: StateInputs): State {
  const s = stateOf(i);
  return i.sourceLine && ["Running", "Waiting", "Ready"].includes(s.word) ? { ...s, detail: `${s.detail}; ${i.sourceLine}` } : s;
}
function stateOf(i: StateInputs): State {
  const s = withHold(baseState(i), i.loop);
  const since = i.loop.drainingSince;
  if (since === undefined || (s.word !== "Running" && s.word !== "Waiting" && s.word !== "Downloading")) return s;
  const at = since > 0 ? status.drainSince(hhmm(since)) : "";
  if (s.word === "Downloading") return { word: "Waiting", detail: status.drainDownload(at), next: status.drainNext, notify: false };
  return { ...s, detail: s.word === "Waiting" ? status.drainWaiting(at) : status.drainRunning(s.detail, at, s.detail.startsWith("1 job") || !/^\d+ jobs/.test(s.detail) ? status.drainOneJob : status.drainManyJobs), next: status.drainNext };
}

// A Whole the person approved is expected: CI paused for it, never a failure. A newer workspaces state holds no slot, so the word stays.
export const HOLD_NEXT = status.holdNext;
export const STALE_NEXT = status.staleNext;
function withHold(s: State, loop: LoopView): State {
  const why = clean(loop.heldFor);
  if (!why || !["Running", "Waiting", "Ready", "Downloading"].includes(s.word)) return s;
  if (loop.heldKind === "newer") return { ...s, detail: status.heldNewer(s.detail, why, UPDATE_FIX.replace(/\.$/, "")), notify: false };
  if (loop.heldKind === "bad") return { word: "Failing", detail: why, next: BUG, notify: true };
  if (loop.heldKind === "stale") return { word: "Failing", detail: why, next: STALE_NEXT, notify: true };
  if (loop.heldKind !== "workspace") return s;
  if (s.word === "Running") return { ...s, detail: status.heldRunning(s.detail, why), next: HOLD_NEXT };
  return { word: "Waiting", detail: s.word === "Downloading" ? status.heldDownloading(why) : why, next: HOLD_NEXT, notify: false, asIs: false };
}

function baseState(i: StateInputs): State {
  if (i.updating) return { word: "Updating", detail: status.updatingDetail(clean(i.updating)), next: NOTHING, notify: false };
  // A Softnet that stayed root stops the loop for good: nothing restarts it, so the person is told how to.
  if (i.loop.failing && /^Softnet runs as root/.test(i.loop.failing)) {
    return { word: "Failing", detail: clean(i.loop.failing), next: softnetFix(), notify: true };
  }
  if (i.loop.failing) return { word: "Failing", detail: clean(i.loop.failing) || status.loopStoppedItself, next: BUG, notify: false };
  if (i.loop.kindPaused) return { word: "Failing", detail: clean(i.loop.kindPaused), next: status.kindPausedNext(BUG_IF_STAYS), notify: false };
  if (i.loop.imageBroken) return { word: "Failing", detail: clean(i.loop.imageBroken), next: status.imageBrokenNext(BUG_IF_STAYS), notify: true };
  if (i.pull && i.pull.state === "failed" && i.pull.failures >= 3) {
    return { word: "Failing", detail: status.downloadStopped(clean(i.pull.image), i.pull.failures), next: status.downloadStoppedNext(BUG_IF_STAYS), notify: false };
  }
  if (i.unfinished) return { word: "Needs you", detail: status.updateNotFinished, next: UPDATE_FIX, notify: true };
  // The loop runs in the service's login session, so a missing session comes first, as after a reboot or a log out to keep the box free.
  if (i.serviceAway) return { word: "Needs you", detail: serviceAwayLine(i.service ?? serviceName()), next: serviceAwayFix(i.service ?? serviceName()), notify: true };
  // Stopped only after taskbox stop, by control.json, so it reads stopped even when the loop can't be
  // asked (root, during update and undo).
  if (i.loopRunning !== true && i.stoppedAt !== undefined) return { word: "Stopped", detail: stoppedLine(i.stoppedAt), next: status.typeStart, notify: false };
  if (i.loopRunning === false) return { word: "Needs you", detail: status.loopNotRunning, next: status.typeStart, notify: true };
  // A slot whose heartbeat is past its deadline plus the grace: the loop has stopped moving, though launchd may still say it runs.
  const again = restartsState(i.loop, i.now);
  if (again) return { ...again, notify: true };
  const stale = beatState(i.loop, i.now);
  if (stale) return { ...stale, notify: true };
  if (i.unwatched) return { word: "Needs you", detail: status.guardwatchMissing, next: UPDATE_FIX, notify: true };
  if (i.guardStaleSince !== undefined) return { word: "Failing", detail: status.guardStale(hhmm(i.guardStaleSince)), next: status.guardStaleNext, notify: true };
  if (i.loop.lastCheck === "FAIL") {
    return { word: "Needs you", detail: status.checkFailed(clean((i.loop.failed ?? []).join(", "))), next: status.checkFailedNext, notify: true };
  }
  if (i.pull && i.pull.state !== "ready") return { word: "Downloading", detail: alongside(pullLine(i.pull, i.now, i.loopRunning, i.stoppedAt), i.others), next: status.downloadingNext, notify: false };
  const gh = githubState(i.loop.github, i.now);
  if (gh?.word === "Failing") return { word: gh.word, detail: gh.detail, next: gh.next, notify: true };
  if (i.loop.slot === "waiting" && i.loop.waitingFor) {
    return { word: "Waiting", detail: clean(i.loop.waitingFor), next: status.waitingNext, notify: false };
  }
  // The loop blocks the box's public address for each VM, so it starts none until it can read it.
  if (i.loop.slot === "no public address") {
    return { word: "Waiting", detail: status.noPublicAddress, next: status.noPublicAddressNext, notify: false };
  }
  const running = runningJobs(i.loop);
  if (running.length > 1) {
    const each = running.map((r) => (r.slotAt ? status.jobFor(clean(r.job ?? status.aJob), ago(i.now - r.slotAt)) : clean(r.job ?? status.aJob)));
    return { word: "Running", detail: alongside(status.runningJobs(running.length, each.slice(0, -1).join("; "), each.at(-1)!), i.others), next: NOTHING, notify: false };
  }
  if (i.loop.slot === "running a job") {
    const size = i.loop.vmSize ? status.jobSize(clean(i.loop.vmSize)) : "";
    return { word: "Running", detail: alongside(`${i.loop.slotAt ? status.jobFor(clean(i.loop.job ?? status.aJob), ago(i.now - i.loop.slotAt)) : clean(i.loop.job ?? status.aJob)}${size}`, i.others), next: NOTHING, notify: false };
  }
  if (gh?.word === "Waiting") return { word: "Waiting", detail: gh.detail, next: gh.next, notify: false };
  const what = i.loop.vmKind === "linux" ? status.theLinuxVm : i.pull ? clean(i.pull.image) : undefined;
  return { word: "Ready", detail: alongside(what ? status.readyWaiting(what) : status.waitingForAJob, i.others), next: NOTHING, notify: false };
}

export function headline(s: State): string {
  const d = clean(s.detail) || status.noDetail;
  return status.headline(s.word, s.asIs ? d : `${d[0]!.toUpperCase()}${d.slice(1)}`);
}

// The record each command's lines end with, for --json. Text leaves out its labels (help.ts textSinks), and the state's own
// next step after another command unless the box needs someone.
export function footer(s: State, did: string, next?: string): string[] {
  const n = next !== undefined ? clean(next) : s.word === "Needs you" || s.word === "Failing" ? clean(s.next) : jsonOnly(clean(s.next));
  return ["", `${common.nowLabel}${headline(s)}`, `${common.didLabel}${clean(did)}`, `${common.nextLabel}${n}`];
}
