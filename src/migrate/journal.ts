// The upgrade's journal in root's state, 0644 so the loop's gate and taskbox status read it. Every step is idempotent, so one whose effect landed before its line was written runs again harmlessly.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isObj, plain, readOwnedJson, time, writeOwnedText, type WriteRules } from "../core/rootfile.ts";
import { update } from "../copy/index.ts";

export const STEPS = ["loop", "read", "keys", "v2-jobs", "v3-loop", "settings", "tools", "accounts", "daemons", "events", "tidy", "proof"] as const;
export type Step = (typeof STEPS)[number];

export interface Journal {
  v: 1;
  tag: string;
  to: string;
  back: string;
  startedAt: number;
  done: Partial<Record<Step, number>>;
  project?: string;
  lifted?: true;
  v2Jobs?: { seen: number; since?: number; endedAt?: number };
  notes?: string[];
  tries?: { step: Step; n: number; why: string };
  failed?: string;
}

export const JOURNAL_MAX = 64 * 1024;
export const journalPath = (stateDir: string) => join(stateDir, "migrate-v3.json");

const steps = new Set<string>(STEPS);
export function parseJournal(v: unknown): Journal | string {
  if (!isObj(v) || v.v !== 1) return update.journalNotOurs;
  if (!plain(v.tag, 30) || !plain(v.to, 300) || !plain(v.back, 300) || !time(v.startedAt)) return update.journalNoUpgrade;
  if (!isObj(v.done) || !Object.entries(v.done).every(([k, at]) => steps.has(k) && time(at))) return update.journalBadSteps;
  if (v.project !== undefined && !plain(v.project, 64)) return update.journalBadProject;
  if (v.lifted !== undefined && v.lifted !== true) return update.journalBadGate;
  if (v.notes !== undefined && !(Array.isArray(v.notes) && v.notes.length <= 20 && v.notes.every((n) => plain(n, 240)))) return update.journalBadNotes;
  if (v.failed !== undefined && !plain(v.failed, 240)) return update.journalBadReason;
  return v as unknown as Journal;
}

export type JournalRead = { kind: "missing" } | { kind: "ok"; value: Journal } | { kind: "bad"; why: string };
export function readJournal(stateDir: string, rootUid = 0): JournalRead {
  return readOwnedJson(journalPath(stateDir), { owner: rootUid, max: JOURNAL_MAX }, parseJournal);
}

export function asideJournal(stateDir: string, j: Journal, w: Pick<WriteRules, "chown" | "owner">): string {
  const path = join(stateDir, `migrate-v3.${j.tag.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);
  writeOwnedText(path, `${JSON.stringify(j)}\n`, { mode: 0o644, ...w });
  return path;
}

export function writeJournal(stateDir: string, j: Journal, w: Pick<WriteRules, "chown" | "owner">): void {
  writeOwnedText(journalPath(stateDir), `${JSON.stringify(j)}\n`, { mode: 0o644, ...w });
}

export const nextStep = (j: Pick<Journal, "done">): Step | undefined => STEPS.find((s) => j.done[s] === undefined);
export const finished = (j: Pick<Journal, "done">) => j.done.proof !== undefined;
export const addNote = (j: Journal, line: string): Journal => ({ ...j, notes: [...(j.notes ?? []).filter((n) => n !== line), line.replace(/[^\x20-\x7e]/g, " ").slice(0, 240)].slice(-20) });

// Why the guard holds the upgrade, beside the journal at 0644 so status reads it. waits is false while a child runs.
export interface Held {
  tag: string;
  why: string;
  waits: boolean;
}
const heldPath = (stateDir: string) => join(stateDir, "migrate-v3.held.json");
export function writeHeld(stateDir: string, h: Held | undefined, w: Pick<WriteRules, "chown" | "owner">): void {
  if (!h) return rmSync(heldPath(stateDir), { force: true });
  writeOwnedText(heldPath(stateDir), `${JSON.stringify({ ...h, why: h.why.replace(/[^\x20-\x7e]/g, " ").slice(0, 240) })}\n`, { mode: 0o644, ...w });
}
export function readHeld(stateDir: string, rootUid = 0): Held | undefined {
  const r = readOwnedJson(heldPath(stateDir), { owner: rootUid, max: 4096 }, (v) => (isObj(v) && plain(v.tag, 30) && plain(v.why, 240) && typeof v.waits === "boolean" ? (v as unknown as Held) : update.heldNotOurs));
  return r.kind === "ok" ? r.value : undefined;
}
