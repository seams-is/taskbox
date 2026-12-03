// The move as its child runs it over a MigrateEnv (test/migrate.test.ts): steps run in the journal's order and resume after a crash.
// Rollback clock: the old watcher's deadline is paused while an old job runs; a failing step or proof sets it to now so the old watcher takes the box back.
import type { Report } from "../core/child.ts";
import type { Json } from "../core/statement.ts";
import { addNote, finished, type Journal, nextStep, type Step } from "./journal.ts";
import { hhmm } from "../clock.ts";

export const MIGRATE_PHASES = ["taking-over", "reading", "waiting-v2", "migrating", "proving", "proved"];
const PHASE: Record<Step, string> = { loop: "taking-over", read: "reading", keys: "reading", "v2-jobs": "waiting-v2", "v3-loop": "migrating", settings: "migrating", tools: "migrating", accounts: "migrating", daemons: "migrating", events: "migrating", tidy: "migrating", proof: "proving" };
export const PAUSE_MS = 70 * 60_000;
export const CAP_MS = 3 * 60 * 60_000;
export const POLL_MS = 5_000;
export const TRIES = 3;
export const RETRY_MS = 30_000;
// An old job lasts at most jobTimeoutMinutes plus 10. Past this, a job running at the swap could outlast the pause.
export const PAUSE_ROOM_MIN = 110;

export interface Watch {
  deadline: number;
  placedAt: number;
  proved?: boolean;
}

export interface V2Loop {
  running: boolean;
  jobs: number;
  since?: number;
}

export type Proof = { kind: "pass"; text: string; evidence: string[]; waived?: string[] } | { kind: "fail"; why: string; evidence: string[] };

export type StepRun = () => Promise<string | undefined>;

export interface MigrateEnv {
  now(): number;
  sleep(ms: number): Promise<void>;
  report(r: Report): void;
  log(line: string): void;
  stillHere(): boolean;
  journal(): Journal;
  saveJournal(j: Journal): void;
  watch(): Watch | undefined;
  setDeadline(deadline: number): Promise<void>;
  steps: Record<Exclude<Step, "v2-jobs" | "proof">, StepRun>;
  v2Loop(): Promise<V2Loop>;
  v2JobLimitMinutes(): number | undefined;
  prove(): Promise<Proof>;
  endWatch(): Promise<void>;
}

type Ended = { state: "succeeded" | "failed"; why?: string; result?: Record<string, Json> };

export function clockDeadline(w: Watch, now: number, v2Running: boolean): number {
  if (!v2Running) return w.deadline;
  return Math.max(w.deadline, Math.min(now + PAUSE_MS, w.placedAt + CAP_MS));
}

export function clockLine(w: Watch, v2: V2Loop | undefined): string {
  const cap = hhmm(w.placedAt + CAP_MS);
  if (v2?.running && v2.jobs > 0) {
    const n = v2.jobs === 1 ? "1 job" : `${v2.jobs} jobs`;
    return `waiting for ${n} of v2.6.1 to end${v2.since ? ` (started ${hhmm(v2.since)})` : ""}. If it isn't done by ${hhmm(w.deadline)}, the box goes back to 2.6.1 by itself. That time moves on while the wait lasts, up to ${cap}.`;
  }
  if (v2?.running) return `waiting for v2.6.1's loop to end. If it isn't done by ${hhmm(w.deadline)}, the box goes back to 2.6.1 by itself. That time moves on while the wait lasts, up to ${cap}.`;
  return `If it isn't done by ${hhmm(w.deadline)}, the box goes back to 2.6.1 by itself.`;
}

const say = (e: MigrateEnv, text: string) => e.report({ progress: { text: text.replace(/[^\x20-\x7e]/g, " ").slice(0, 120) } });
const event = (e: MigrateEnv, type: string, text: string, data?: Record<string, Json>) => e.report({ event: { type, text: text.slice(0, 240), ...(data ? { data } : {}) } });

class Gone extends Error {}

function mark(e: MigrateEnv, change: (j: Journal) => Journal): Journal {
  const j = change(e.journal());
  e.saveJournal(j);
  return j;
}

async function giveUp(e: MigrateEnv, why: string): Promise<Ended> {
  mark(e, (j) => ({ ...j, failed: why.slice(0, 240) }));
  const w = e.watch();
  if (w && !w.proved) await e.setDeadline(Math.min(w.deadline, e.now()));
  event(e, "takeover.gave-up", `The upgrade to v3 stopped: ${why}. v2.6.1's rollback watcher takes the box back within a minute.`.slice(0, 240));
  return { state: "failed", why: `${why}; v2.6.1's rollback watcher takes the box back`.slice(0, 240) };
}

async function runStep(e: MigrateEnv, step: Exclude<Step, "v2-jobs" | "proof">): Promise<string | undefined> {
  for (let n = 1; ; n++) {
    if (!e.stillHere()) throw new Gone();
    try {
      return await e.steps[step]();
    } catch (x) {
      const why = String((x as Error)?.message ?? x).replace(/[^\x20-\x7e]/g, " ").slice(0, 160);
      e.log(`step ${step} failed (try ${n} of ${TRIES}): ${why}`);
      mark(e, (j) => ({ ...j, tries: { step, n, why } }));
      if (n >= TRIES) throw new Error(`step ${step} failed ${TRIES} times: ${why}`);
      await e.sleep(RETRY_MS);
    }
  }
}

async function v2Jobs(e: MigrateEnv): Promise<void> {
  const limit = e.v2JobLimitMinutes();
  if (limit !== undefined && limit > PAUSE_ROOM_MIN) mark(e, (j) => addNote(j, `needs-you: a v2 job may outlast the upgrade's rollback clock: v2.6.1's jobs may run ${limit} minutes, and the pause lasts at most ${PAUSE_ROOM_MIN}`));
  let said = "";
  for (;;) {
    if (!e.stillHere()) throw new Gone();
    const v2 = await e.v2Loop();
    const w = e.watch();
    if (w && !w.proved) {
      const d = clockDeadline(w, e.now(), v2.running);
      if (d !== w.deadline) await e.setDeadline(d);
      const line = clockLine({ ...w, deadline: d }, v2);
      if (line !== said) say(e, line);
      said = line;
    }
    const seen = e.journal().v2Jobs?.seen ?? 0;
    if (v2.jobs > seen) mark(e, (j) => ({ ...j, v2Jobs: { seen: v2.jobs, ...(v2.since !== undefined ? { since: v2.since } : {}) } }));
    if (!v2.running) {
      const at = e.now();
      mark(e, (j) => ({ ...j, v2Jobs: { seen: j.v2Jobs?.seen ?? 0, ...(j.v2Jobs?.since !== undefined ? { since: j.v2Jobs.since } : {}), endedAt: at } }));
      return;
    }
    await e.sleep(POLL_MS);
  }
}

export async function runMigration(e: MigrateEnv): Promise<Ended> {
  try {
    let j = e.journal();
    if (j.failed) return giveUp(e, j.failed);
    let phase = "";
    while (!finished(j)) {
      const step = nextStep(j)!;
      if (PHASE[step] !== phase) {
        phase = PHASE[step];
        e.report({ phase });
      }
      if (step === "v2-jobs") await v2Jobs(e);
      else if (step === "proof") {
        const p = await e.prove();
        if (p.kind === "fail") return giveUp(e, `v3 failed its proof: ${p.why}`);
        await e.endWatch();
        event(e, "takeover.proved", `v3 is proved: ${p.text}. v2.6.1's watch has ended; v2.6.1 stays kept for taskbox rollback --to 2.6.1.`, { evidence: p.evidence, ...(p.waived?.length ? { waived: p.waived } : {}) });
      } else {
        const note = await runStep(e, step);
        if (note) mark(e, (x) => addNote(x, note));
        if (step === "tidy") mark(e, (x) => ({ ...x, lifted: true }));
      }
      const at = e.now();
      j = mark(e, (x) => {
        const { tries: _, ...rest } = x;
        return { ...rest, done: { ...x.done, [step]: at } };
      });
    }
    e.report({ phase: "proved" });
    const took = j.done.proof! - j.startedAt;
    const v2 = j.v2Jobs;
    event(e, "takeover.done", `The box upgraded to ${j.tag} in ${Math.round(took / 60_000)} minutes${v2?.seen ? `, after ${v2.seen} v2 job${v2.seen === 1 ? "" : "s"} ended` : ""}.`, { tookMs: took, v2Jobs: v2?.seen ?? 0, ...(v2?.endedAt !== undefined ? { v2EndedAt: v2.endedAt } : {}) });
    return { state: "succeeded", why: `proved: ${j.tag}`, result: { installed: j.tag, tookMs: took, v2Jobs: v2?.seen ?? 0, notes: j.notes ?? [] } };
  } catch (x) {
    if (x instanceof Gone) return { state: "failed", why: "the box went back to v2.6.1, so the upgrade ended" };
    return giveUp(e, String((x as Error)?.message ?? x).slice(0, 200));
  }
}
