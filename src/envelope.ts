// The answers envelope every --json command prints. src/schema.ts reads it.
import { UPDATE_OR_BUG_LINE } from "./bug.ts";
import type { ErrorBody } from "./command.ts";
import { cli, common } from "./copy/index.ts";

export const ANSWERS_V4 = 4;
// Reads N-1 too, so a box one version behind still answers.
export const WRITES = [4] as const;
export const READS = [4, 3] as const;
export const LINE_MAX = 120;
export const LINES_MAX = 200;

export interface BoxId {
  name: string | null;
  installId: string | null;
  release: string | null;
}

export interface Envelope {
  answers: number;
  command: string;
  box: BoxId | null;
  at: string;
  ok: boolean;
  exit: number;
  changed: boolean;
  op: { id: string; state: string } | null;
  result: Record<string, unknown> | null;
  lines: string[];
  error: ErrorBody | null;
  next: string[];
  final: boolean;
}

export const cleanLine = (v: string) => v.replace(/[^\x20-\x7e]+/g, " ").replace(/ {2,}/g, " ").trimEnd().slice(0, LINE_MAX);

// A longer text keeps its end too, where the Now / Did / Next record is.
export function capLines(lines: readonly string[], command: string): string[] {
  const out = lines.map(cleanLine);
  if (out.length <= LINES_MAX) return out;
  const head = 150;
  const tail = LINES_MAX - head - 1;
  return [...out.slice(0, head), cleanLine(cli.linesLeftOut(out.length - head - tail, command.replace(/\./g, " "))), ...out.slice(-tail)];
}

// Only a command the box itself has goes in, so no text a job wrote can name one.
export function nextOf(lines: readonly string[], known: (words: string[]) => string | undefined): string[] {
  const line = [...lines].reverse().find((l) => l.startsWith(common.nextLabel));
  if (!line) return [];
  const out: string[] = [];
  for (const m of line.matchAll(/taskbox((?: -?[a-z][a-z0-9-]*)+)/g)) {
    const words = m[1]!.trim().split(" ");
    // Longest match: "taskbox update first" is taskbox update.
    for (let k = words.length; k > 0; k--) {
      const path = known(words.slice(0, k));
      if (path === undefined) continue;
      if (!out.includes(`taskbox ${path}`)) out.push(`taskbox ${path}`);
      break;
    }
  }
  return out.slice(0, 5);
}

export function agree(theirs: readonly number[], mine: readonly number[] = WRITES): number | undefined {
  return [...mine].sort((a, b) => b - a).find((v) => theirs.includes(v));
}

// "4,3" or "4".
export function versionsOf(v: string): number[] | undefined {
  if (!/^[1-9]\d{0,2}(,[1-9]\d{0,2}){0,4}$/.test(v)) return undefined;
  return v.split(",").map(Number);
}

// The side with the older versions updates.
export function gapError(theirs: readonly number[], mine: readonly number[] = WRITES): ErrorBody {
  const older = Math.max(...theirs) < Math.max(...mine) ? cli.theController : cli.theBox;
  return { code: "failed", message: cli.versionGap(mine.join(" and "), theirs.join(" and ")), fix: cli.updateThe(older), who: "waits" };
}

export function envelope(e: { command: string; box: BoxId | null; at: number; exit: number; changed?: boolean; result?: Record<string, unknown> | null; lines: readonly string[]; error?: ErrorBody | null; next?: string[]; final?: boolean }): Envelope {
  const error = e.error ? { ...e.error, message: cleanLine(e.error.message), fix: e.error.fix === null ? null : cleanLine(e.error.fix) } : null;
  return {
    answers: ANSWERS_V4,
    command: e.command,
    box: e.box,
    at: new Date(e.at).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ok: e.exit === 0,
    exit: e.exit,
    changed: e.changed ?? false,
    op: null,
    result: e.result ?? null,
    lines: capLines(e.lines, e.command),
    error,
    next: e.next ?? [],
    final: e.final ?? true,
  };
}

export function resultOf(v3: Record<string, unknown>): Record<string, unknown> {
  const { answers: _a, kind: _k, ...rest } = v3;
  return rest;
}

export function errorFromV3(word: unknown): ErrorBody {
  const why: Record<string, string> = {
    "state-unreadable": cli.errStateUnreadable,
    "jobs-unreadable": cli.errJobsUnreadable,
    unreadable: cli.errSettingsUnreadable,
    usage: cli.errUsage,
  };
  const w = typeof word === "string" ? word : "";
  return { code: w === "usage" ? "usage" : "failed", message: why[w] ?? cli.errNoAnswer, fix: w === "usage" ? null : UPDATE_OR_BUG_LINE, who: w === "usage" ? null : "waits" };
}
