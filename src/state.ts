// The box's state for one project, as one word with what it means and the one next step. Every command ends with it, watch and status lead with it,
// and the root update daemon writes the same record to the taskbox status issue.
import { serviceName } from "./names.ts";
import { BUG, BUG_IF_STAYS, REPORT } from "./bug.ts";
import { beatState, restartsState } from "./beat.ts";
import { githubState } from "./ghfail.ts";
import { clean, type PullState, pullLine } from "./progress.ts";
import { stoppedLine } from "./availability.ts";
import { type LoopView, runningJobs } from "./watch.ts";
import { hhmm } from "./clock.ts";

export type StateWord = "Stopped" | "Downloading" | "Ready" | "Running" | "Waiting" | "Updating" | "Needs you" | "Failing";

export interface State {
  word: StateWord;
  detail: string;
  next: string;
  notify: boolean;
  asIs?: boolean; // the detail starts with a user name, so it keeps its case
}

export const NOTHING = "Nothing to do.";
// The fix for an update that stopped between the old layout and the links. Plain taskbox works then:
// /etc/paths.d still puts /opt/taskbox/bin on every login shell's PATH.
export const UPDATE_FIX = "Switch to your admin user and type taskbox update.";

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
  return `${detail}; ${who} ${others.length > 1 ? "are" : "is"} logged in too, sharing the box's memory and disk with the VM`;
}

function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "under a minute" : m < 90 ? `${m} min` : `${Math.round(m / 60)} h`;
}

export const softnetFix = () => `As ${serviceName()}, type taskbox start to run jobs again. Every VM's start checks Softnet again. If it stops again, this is a bug in taskbox. ${REPORT} Add what taskbox logs says about the process`;

export const serviceAwayLine = (s: string) => `nobody is logged in as ${s}, so the loop isn't running`;
// Fast user switching keeps the one at the screen logged in, so the box stays theirs to use.
export const switchUserHow = (s: string) => [`To log in as ${s} without logging out: System Settings, Control Centre, Fast User Switching, Show in Menu Bar, then pick ${s} from the menu.`, "Or the Apple menu, Lock Screen, Switch User."];
export const serviceAwayFix = (s: string) => `Log in as ${s} at the box. To keep the box free, type taskbox pause after. ${switchUserHow(s).join(" ")}`;

export function computeState(i: StateInputs): State {
  const s = stateOf(i);
  return i.sourceLine && ["Running", "Waiting", "Ready"].includes(s.word) ? { ...s, detail: `${s.detail}; ${i.sourceLine}` } : s;
}
function stateOf(i: StateInputs): State {
  const s = withHold(baseState(i), i.loop);
  const since = i.loop.drainingSince;
  if (since === undefined || (s.word !== "Running" && s.word !== "Waiting" && s.word !== "Downloading")) return s;
  const at = since > 0 ? ` since ${hhmm(since)}` : "";
  if (s.word === "Downloading") return { word: "Waiting", detail: `draining${at}: the download stopped, and starts again after taskbox resume; no new job starts`, next: "Nothing to do: it ends by itself. taskbox resume cancels the drain.", notify: false };
  return { ...s, detail: s.word === "Waiting" ? `draining${at}: no new job starts` : `${s.detail}; draining${at}: no new job starts once ${s.detail.startsWith("1 job") || !/^\d+ jobs/.test(s.detail) ? "this job finishes" : "these jobs finish"}`, next: "Nothing to do: it ends by itself. taskbox resume cancels the drain." };
}

// A Whole the person approved is expected: CI paused for it, never a failure. A newer workspaces state holds no slot, so the word stays.
export const HOLD_NEXT = "Nothing to do. CI starts again by itself once the workspace pauses or is done.";
export const STALE_NEXT = "Restart the Mac if it stays so.";
function withHold(s: State, loop: LoopView): State {
  const why = clean(loop.heldFor);
  if (!why || !["Running", "Waiting", "Ready", "Downloading"].includes(s.word)) return s;
  if (loop.heldKind === "newer") return { ...s, detail: `${s.detail}; ${why}. ${UPDATE_FIX.replace(/\.$/, "")}`, notify: false };
  if (loop.heldKind === "bad") return { word: "Failing", detail: why, next: BUG, notify: true };
  if (loop.heldKind === "stale") return { word: "Failing", detail: why, next: STALE_NEXT, notify: true };
  if (loop.heldKind !== "workspace") return s;
  if (s.word === "Running") return { ...s, detail: `${s.detail}; ${why}: running jobs finish, and no new job starts`, next: HOLD_NEXT };
  return { word: "Waiting", detail: s.word === "Downloading" ? `${why}: the download starts again after` : why, next: HOLD_NEXT, notify: false, asIs: false };
}

function baseState(i: StateInputs): State {
  if (i.updating) return { word: "Updating", detail: `installing ${clean(i.updating)}`, next: NOTHING, notify: false };
  // A Softnet that stayed root stops the loop for good: nothing restarts it, so the person is told how to.
  if (i.loop.failing && /^Softnet runs as root/.test(i.loop.failing)) {
    return { word: "Failing", detail: clean(i.loop.failing), next: softnetFix(), notify: true };
  }
  if (i.loop.failing) return { word: "Failing", detail: clean(i.loop.failing) || "the loop stopped itself", next: BUG, notify: false };
  if (i.loop.kindPaused) return { word: "Failing", detail: clean(i.loop.kindPaused), next: `Nothing to do: after the hour the box tries that kind's VMs again. ${BUG_IF_STAYS}`, notify: false };
  if (i.loop.imageBroken) return { word: "Failing", detail: clean(i.loop.imageBroken), next: `Nothing to do: the box fetches the image again within the hour. ${BUG_IF_STAYS}`, notify: true };
  if (i.pull && i.pull.state === "failed" && i.pull.failures >= 3) {
    return { word: "Failing", detail: `the download of ${clean(i.pull.image)} has stopped ${i.pull.failures} times in a row`, next: `Nothing to do: it starts again within a minute. ${BUG_IF_STAYS}`, notify: false };
  }
  if (i.unfinished) return { word: "Needs you", detail: "the update isn't finished", next: UPDATE_FIX, notify: true };
  // The loop runs in the service's login session, so a missing session comes first, as after a reboot or a log out to keep the box free.
  if (i.serviceAway) return { word: "Needs you", detail: serviceAwayLine(i.service ?? serviceName()), next: serviceAwayFix(i.service ?? serviceName()), notify: true };
  // Stopped only after taskbox stop, by control.json, so it reads stopped even when the loop can't be
  // asked (root, during update and undo).
  if (i.loopRunning !== true && i.stoppedAt !== undefined) return { word: "Stopped", detail: stoppedLine(i.stoppedAt), next: "Type taskbox start.", notify: false };
  if (i.loopRunning === false) return { word: "Needs you", detail: "the loop isn't running, and nobody stopped it", next: "Type taskbox start.", notify: true };
  // A slot whose heartbeat is past its deadline plus the grace: the loop has stopped moving, though launchd may still say it runs.
  const again = restartsState(i.loop, i.now);
  if (again) return { ...again, notify: true };
  const stale = beatState(i.loop, i.now);
  if (stale) return { ...stale, notify: true };
  if (i.unwatched) return { word: "Needs you", detail: "guardwatch isn't installed, so nothing restarts the guard if it sticks", next: UPDATE_FIX, notify: true };
  if (i.guardStaleSince !== undefined) return { word: "Failing", detail: `the guard hasn't moved since ${hhmm(i.guardStaleSince)}`, next: "Waits by itself: guardwatch restarts it within a few minutes. If this stays, at the box: as your admin user, type taskbox update.", notify: true };
  if (i.loop.lastCheck === "FAIL") {
    return { word: "Needs you", detail: `a check failed: ${clean((i.loop.failed ?? []).join(", "))}`, next: "Type taskbox check: each FAIL line has its fix.", notify: true };
  }
  if (i.pull && i.pull.state !== "ready") return { word: "Downloading", detail: alongside(pullLine(i.pull, i.now, i.loopRunning, i.stoppedAt), i.others), next: "Nothing to do. taskbox status -w shows it live.", notify: false };
  const gh = githubState(i.loop.github, i.now);
  if (gh?.word === "Failing") return { word: gh.word, detail: gh.detail, next: gh.next, notify: true };
  if (i.loop.slot === "waiting" && i.loop.waitingFor) {
    return { word: "Waiting", detail: clean(i.loop.waitingFor), next: "Nothing to do. It carries on by itself.", notify: false };
  }
  // The loop blocks the box's public address for each VM, so it starts none until it can read it.
  if (i.loop.slot === "no public address") {
    return { word: "Waiting", detail: "the box can't read its public address, so it starts no VM. It tries again in a minute", next: "Nothing to do. It carries on by itself once the network is back.", notify: false };
  }
  const running = runningJobs(i.loop);
  if (running.length > 1) {
    const each = running.map((r) => `${clean(r.job ?? "a job")}${r.slotAt ? `, for ${ago(i.now - r.slotAt)}` : ""}`);
    return { word: "Running", detail: alongside(`${running.length} jobs: ${each.slice(0, -1).join("; ")} and ${each.at(-1)}`, i.others), next: NOTHING, notify: false };
  }
  if (i.loop.slot === "running a job") {
    const size = i.loop.vmSize ? `: ${clean(i.loop.vmSize)}` : "";
    return { word: "Running", detail: alongside(`${clean(i.loop.job ?? "a job")}${i.loop.slotAt ? `, for ${ago(i.now - i.loop.slotAt)}` : ""}${size}`, i.others), next: NOTHING, notify: false };
  }
  if (gh?.word === "Waiting") return { word: "Waiting", detail: gh.detail, next: gh.next, notify: false };
  const what = i.loop.vmKind === "linux" ? "the Linux VM" : i.pull ? clean(i.pull.image) : undefined;
  return { word: "Ready", detail: alongside(what ? `${what}, waiting for a job` : "waiting for a job", i.others), next: NOTHING, notify: false };
}

export function headline(s: State): string {
  const d = clean(s.detail) || "no detail";
  return `${s.word}. ${s.asIs ? d : `${d[0]!.toUpperCase()}${d.slice(1)}`}.`;
}

export function footer(s: State, did: string, next = s.next): string[] {
  return ["", `Now: ${headline(s)}`, `Did: ${clean(did)}`, `Next: ${clean(next)}`];
}
