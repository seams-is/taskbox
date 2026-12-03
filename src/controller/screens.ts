// Everything the box sent is scrubbed again here, whatever the schema already allowed.
import type { BoxCheck, Jobs, Log, Status } from "./schema.ts";
import { scrub } from "./scrub.ts";
import { hhmm } from "../clock.ts";
import { common, controller } from "../copy/index.ts";

export interface Screen {
  lines: string[];
  code: number;
}

export function header(boxes: string | string[] | null, version: string): string {
  const list = boxes === null ? [] : typeof boxes === "string" ? [boxes] : boxes;
  return controller.screenHeader(list.length > 1 ? controller.screenHeaderBoxes(list.join(", ")) : controller.screenHeaderBox(list[0] ?? controller.screenHeaderNone), version);
}

// Text leaves the header out: each command's own lines name the box and the version it needs. --json keeps it.
const HEADER_START = controller.screenHeader("\0", "").split("\0")[0]!;
export const isHeader = (l: string) => l.startsWith(HEADER_START);

// The Now / Did / Next record for --json, as on a box (state.ts footer).
export const footer = (now: string, did: string, next: string) => ["", `${common.nowLabel}${scrub(now)}`, `${common.didLabel}${scrub(did)}`, `${common.nextLabel}${scrub(next)}`];

const MONTHS = controller.months;
const two = (n: number) => String(n).padStart(2, "0");
export const dayTime = (ms: number | null) => {
  if (ms === null) return controller.timeNotKnown;
  const d = new Date(ms);
  return controller.dayTime(two(d.getDate()), MONTHS[d.getMonth()]!, hhmm(ms));
};
const minutes = (from: number | null, to: number | null) => (from !== null && to !== null && to >= from ? controller.minutes(Math.max(1, Math.round((to - from) / 60_000))) : "");

export function nowLine(s: Status): string {
  if (s.state === null) return controller.nowUnknownState;
  if (s.state === "Running" && s.jobs.length > 1) return controller.nowRunningJobs(s.jobs.length);
  const name = s.jobs[0]?.name ?? s.job;
  if (s.state === "Running" && name) return controller.nowRunning(scrub(name, 80));
  return controller.nowState(s.state);
}

export function nextFor(s: Status): string {
  switch (s.state) {
    case "Needs you":
      return controller.nextNeedsYou;
    case "Failing":
      return controller.nextFailing;
    case "Stopped":
      return controller.nextStopped;
    case "Downloading":
      return controller.nextDownloading;
    case null:
      return controller.typeCheckNext;
    default:
      return controller.nothingToDo;
  }
}

export function statusBody(s: Status, own: string): string[] {
  const out: string[] = [];
  out.push(controller.statusState(s.state ?? controller.statusNotKnown));
  if (s.slots.total > 1) out.push(controller.statusSlots(s.slots.busy, s.slots.total));
  const running = s.jobs.length ? s.jobs : s.state === "Running" ? [{ name: s.job, kind: null, since: null }] : [];
  for (const j of running) out.push(controller.statusJob(j.name ? scrub(j.name, 120) : controller.nameNotKnown, j.kind ? controller.statusJobKind(j.kind) : "", j.since !== null ? controller.statusJobSince(hhmm(j.since)) : ""));
  if (s.lastJob) out.push(controller.statusLastJob(dayTime(s.lastJob.at), s.lastJob.result ?? controller.statusResultNotKnown));
  if (s.othersLoggedIn > 0) out.push(controller.statusOthers(s.othersLoggedIn));
  const rel = s.release ?? controller.boxListReleaseUnknown;
  out.push(controller.statusBox(rel, s.commit ? controller.statusBoxCommit(s.commit) : "", s.release && s.release !== own ? controller.statusBoxController(own) : ""));
  if (typeof s.timings === "string" && s.timings) out.push(controller.statusTimings(scrub(s.timings, 300)));
  return out;
}

export function jobsBody(j: Jobs): string[] {
  if (!j.jobs.length) return [controller.jobsNone];
  return j.jobs.map((r) =>
    [dayTime(r.startedAt), r.result ?? controller.jobsRunning, minutes(r.jobAt ?? r.startedAt, r.endedAt), scrub(r.name, 120) || controller.nameNotKnown, r.vmDeleted ? controller.jobsVmDeleted : r.endedAt !== null ? controller.jobsVmNotDeleted : ""].filter(Boolean).join("  "),
  );
}

export function logBody(l: Log): string[] {
  if (!l.lines.length) return [controller.logNone];
  return l.lines.map((e) => controller.logLine(e.at !== null ? hhmm(e.at) : controller.logNoTime, scrub(e.text, 120)));
}

export function boxChecksBody(checks: BoxCheck[]): string[] {
  return checks.flatMap((c) => [
    controller.boxCheckLine((c.status ?? controller.boxCheckNoStatus).padEnd(4), scrub(c.name, 60), c.detail ? controller.boxCheckDetail(scrub(c.detail, 120)) : ""),
    ...(c.status === "FAIL" && c.fix ? [controller.boxCheckFix(scrub(c.fix, 120))] : []),
  ]);
}
