// `taskbox status -w`: one screen that stays open and shows what the box is doing, redrawn every two
// seconds. It only reads files the loop writes, so it never slows or changes the box.
import { serviceName } from "./names.ts";
import { type Beat, readBeat } from "./beat.ts";
import { type GitHubRecord, readGitHubRecord } from "./ghfail.ts";
import { readStateJson } from "./config.ts";
import { KIND_WORD } from "./config.ts";
import { activePull, clean, type PullState, pullLine, readPull } from "./progress.ts";
import { computeState } from "./state.ts";
import { stoppedLine } from "./availability.ts";
import { type Clock, realClock } from "./clock.ts";
import { status } from "./copy/index.ts";

export interface LoopView {
  drainingSince?: number;
  heldKind?: string;
  heldFor?: string;
  slot?: string;
  slotAt?: number;
  job?: string;
  lastJob?: string;
  lastJobResult?: string;
  lastCheck?: string;
  failed?: string[];
  runner?: string;
  cleanup?: string;
  cleanupAt?: number;
  waitingFor?: string;
  vmSize?: string;
  beside?: string[];
  vmKind?: string;
  size?: string;
  budget?: string;
  kindPaused?: string;
  kindChoice?: string;
  linuxProof?: string;
  slots?: Record<string, SlotView>;
  slotCount?: number;
  github?: GitHubRecord;
  beatGraceMs?: number;
  imageBroken?: string;
  selfRestartCount?: number;
  selfRestartSince?: number;
  endingAt?: number;  // the loop is ending on purpose (a halt), so nothing restarts it
  sourceReadAt?: number;
  sourceFailures?: number;
  sourceFailingSince?: number;
  sourceWhy?: string;
  sourceKind?: import("./source.ts").SourceKind;
  sourceRetryAt?: number;
  endingUntil?: number; // the latest it should take to end; past it, the guard ends it (passes/ending.ts)
  watchKickSeen?: number;
}

export interface SlotView {
  slot?: string;
  slotAt?: number;
  job?: string;
  vmKind?: string;
  vmSize?: string;
  size?: string;
  beside?: string[];
  waitingFor?: string;
  why?: string;
  beat?: Beat;
}

function readSlots(v: unknown): Record<string, SlotView> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, SlotView> = {};
  for (const [k, x] of Object.entries(v).slice(0, 9)) {
    if (!/^[1-9]$/.test(k) || !x || typeof x !== "object" || Array.isArray(x)) continue;
    const s: Record<string, unknown> = {};
    const beat = readBeat((x as Record<string, unknown>).beat);
    if (beat) s.beat = beat;
    for (const [f, y] of Object.entries(x)) {
      if (!["slot", "slotAt", "job", "vmKind", "vmSize", "size", "beside", "waitingFor", "why"].includes(f)) continue;
      if (typeof y === "string") s[f] = clean(y).slice(0, 200);
      else if (typeof y === "number" && Number.isFinite(y)) s[f] = y;
      else if (Array.isArray(y)) s[f] = y.filter((z) => typeof z === "string").map((z) => clean(z).slice(0, 80)).slice(0, 20);
    }
    out[k] = s as SlotView;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => Number(a) - Number(b)));
}

export function slotsShown(loop: LoopView): [string, SlotView][] {
  return (loop.slotCount ?? 1) > 1 && loop.slots ? Object.entries(loop.slots) : [];
}

export function runningJobs(loop: LoopView): SlotView[] {
  const all = loop.slots ? Object.values(loop.slots).filter((s) => s.slot === "running a job") : [];
  return all.length ? all : loop.slot === "running a job" ? [loop] : [];
}

export function kindPrefix(loop: { vmKind?: string }): string {
  return loop.vmKind === "linux" || loop.vmKind === "macos" ? `${KIND_WORD[loop.vmKind]}: ` : "";
}

// Text is cut at 200 characters, except the Linux proof's, which names every target it tried.
const LONG_TEXT: Record<string, number> = { linuxProof: 500 };
export function readLoop(file: string): LoopView & { failing?: string } {
  return loopFrom(readStateJson<Record<string, unknown>>(file) ?? {});
}
export function loopFrom(v: unknown): LoopView & { failing?: string } {
  const raw = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = clean(v).slice(0, LONG_TEXT[k] ?? 200);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === "string").map((x) => clean(x).slice(0, 80)).slice(0, 20);
  }
  const slots = readSlots(raw.slots);
  if (slots) out.slots = slots;
  const github = readGitHubRecord(raw.github);
  if (github) out.github = github;
  return out as LoopView & { failing?: string };
}

function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return status.agoSeconds(s);
  const m = Math.round(s / 60);
  return m < 90 ? status.agoMinutes(m) : status.agoHours(Math.round(m / 60));
}

const SLOT_WORDS: Record<string, string> = {
  "starting a VM": status.slotStarting,
  "waiting for a job": status.slotReady,
  "proving Linux": status.slotProvingLinux,
  "baking tools": status.slotBakingTools,
  "running a job": status.slotRunning,
  "cleaning up": status.slotCleaningUp,
  idle: status.slotIdle,
  "checks failed": status.slotChecksFailed,
  "no public address": status.slotNoPublicAddress,
  waiting: status.slotWaiting,
};

export function vmWords(loop: SlotView, now: number): string {
  const waiting = loop.slot === "waiting" && loop.waitingFor ? status.noNewVm(clean(loop.waitingFor)) : undefined;
  const words = waiting ?? (loop.slot ? (SLOT_WORDS[loop.slot] ?? loop.slot) : status.slotNotStarted);
  const size = loop.vmSize ? status.vmSize(clean(loop.vmSize), loop.beside?.length ? status.vmBeside(loop.beside.join(" and ")) : "") : "";
  const job = loop.slot === "running a job" && loop.job ? status.vmJob(clean(loop.job), size) : "";
  const since = loop.slotAt ? status.vmFor(ago(now - loop.slotAt)) : "";
  const kind = loop.slot && loop.slot !== "idle" && !waiting ? kindPrefix(loop).replace(/: $/, loop.size && loop.size !== "default" ? status.kindSize(clean(loop.size)) : ": ") : "";
  return `${kind}${words}${job}${since}`;
}

export function downloadLine(pull: PullState | undefined, _loop: LoopView, now: number, loopRunning?: boolean, stoppedAt?: number): string {
  return pullLine(pull, now, loopRunning, stoppedAt);
}

export const readLoopState = readLoop;

export function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

export function screen(o: { pullFile: string; pullLinuxFile?: string; loopFile: string; now: number; loopRunning?: boolean; stoppedAt?: number; others?: string[]; unfinished?: boolean }): string[] {
  const pull = readPull(o.pullFile);
  const linux = o.pullLinuxFile ? readPull(o.pullLinuxFile) : undefined;
  const loop = readLoop(o.loopFile);
  const st = computeState({ now: o.now, loopRunning: o.loopRunning, stoppedAt: o.stoppedAt, pull: activePull(pull, linux), loop, others: o.others, unfinished: o.unfinished });
  const lines = [status.watchHead(st.word, st.next), "", status.watchNote(clock(o.now)), ""];
  if (o.unfinished) lines.push(status.watchUpdate);
  lines.push(status.watchDownload(downloadLine(pull, loop, o.now, o.loopRunning, o.stoppedAt)));
  if (linux) lines.push(status.watchLinux(pullLine(linux, o.now, o.loopRunning, o.stoppedAt)));
  if (o.others?.length) lines.push(status.watchOthers(o.others.join(" and ")));
  if (o.loopRunning !== undefined) {
    const stopped = o.loopRunning === false && o.stoppedAt !== undefined;
    lines.push(status.watchLoop(o.loopRunning ? status.loopRunning : stopped ? stoppedLine(o.stoppedAt!) : status.loopNotRunningAt(serviceName())));
  }
  const shown = slotsShown(loop);
  const why = (s: SlotView) => (s.why ? [`${" ".repeat(11)}${status.watchWhy(clean(s.why))}`] : []);
  if (shown.length) for (const [k, s] of shown) lines.push(`${status.watchVmLabel(k).padEnd(11)}${vmWords(s, o.now)}`, ...why(s));
  else if (pull?.state === "ready" || loop.slot) lines.push(status.watchVm(vmWords(loop, o.now)), ...why(loop));
  if (loop.budget) lines.push(status.watchBudget(clean(loop.budget)));
  if (loop.lastCheck === "FAIL") lines.push(status.watchChecksFailed(clean((loop.failed ?? []).join(", "))));
  else if (loop.lastCheck === "OK") lines.push(status.watchChecksOk);
  if (loop.cleanup && loop.cleanupAt && o.now - loop.cleanupAt < 24 * 3600_000) lines.push(status.watchCleanup(clean(loop.cleanup)));
  lines.push(status.watchLastJob(loop.lastJob ? `${clean(loop.lastJob)}${loop.lastJobResult ? `, ${clean(loop.lastJobResult)}` : ""}` : status.noJobYet));
  return lines;
}

export async function watch(o: { pullFile: string; pullLinuxFile?: string; loopFile: string; loopRunning: () => Promise<boolean | undefined>; stoppedAt?: () => number | undefined; others?: () => Promise<string[]>; unfinished?: () => boolean; extra?: () => string[]; clock?: Clock; draw: (lines: string[]) => void; rounds?: number }): Promise<void> {
  const clock = o.clock ?? realClock;
  for (let i = 0; i < (o.rounds ?? Infinity); i++) {
    if (i > 0) await clock.sleep(2000);
    const lines = screen({ ...o, now: clock.now(), loopRunning: await o.loopRunning(), stoppedAt: o.stoppedAt?.(), others: await o.others?.(), unfinished: o.unfinished?.() });
    lines.push(...(o.extra?.() ?? []).map((l) => `  ${l}`));
    o.draw(lines);
  }
}
