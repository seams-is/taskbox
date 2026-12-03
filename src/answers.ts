// What a controller reads from a box. Every field is picked by name: nothing else the box
// holds reaches an answer. Text is the box's or a job's, so it is printable ASCII, cut to 120 characters.
import type { Check } from "./checks.ts";
import type { Installed } from "./config.ts";
import { type JobRecord, PHASES, validLabels, validPhases } from "./jobs.ts";
import type { Criterion, KindTimings, Spread, Suggestion } from "./timings.ts";
import type { State } from "./state.ts";
import { type LabelUsage, validUsage } from "./usage.ts";
import { KINDS, OUTCOMES, RESULTS, STATUSES, WORDS } from "./schema.ts";
import { readOwnedText } from "./core/rootfile.ts";
import { scrubText } from "./shared.ts";
import { settings as settingsText, status as statusText } from "./copy/index.ts";

export const ANSWERS = 3;
export const TEXT_MAX = 120;

export function text(v: unknown, max = TEXT_MAX): string {
  if (typeof v !== "string") return "";
  return v.replace(/[^\x20-\x7e]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max);
}

const time = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | null => (typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : null);

export interface Hello {
  answers: number;
  kind: "hello";
  role: "box";
  release: string | null;
  installId: string | null;
}

export function helloAnswer(installed: Installed | undefined, installId: string | undefined): Hello {
  const tag = typeof installed?.tag === "string" && /^v\d+\.\d+\.\d+$/.test(installed.tag) ? installed.tag : null;
  return { answers: ANSWERS, kind: "hello", role: "box", release: tag, installId: installId ?? null };
}

export { KINDS, OUTCOMES, RESULTS, STATUSES, WORDS };

// The screen's sentences are left out: they can name the box's users.
export interface StatusInputs {
  state: State;
  installed: Installed | undefined;
  othersLoggedIn: number;
  job: string | undefined;
  lastJob: string | undefined;
  lastJobResult: string | undefined;
  jobs?: { name?: string; kind?: string; since?: number }[];
  slots?: { total: number; busy: number };
}

const count = (v: unknown, max: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, max) : 0);

export function statusAnswer(i: StatusInputs) {
  const last = i.lastJob ? Date.parse(i.lastJob) : NaN;
  return {
    answers: ANSWERS,
    kind: "status",
    state: oneOf(i.state.word, WORDS),
    othersLoggedIn: Number.isInteger(i.othersLoggedIn) && i.othersLoggedIn >= 0 ? Math.min(i.othersLoggedIn, 99) : 0,
    job: i.state.word === "Running" ? text(i.job) || null : null,
    release: helloAnswer(i.installed, undefined).release,
    commit: typeof i.installed?.commit === "string" && /^[0-9a-f]{7,40}$/.test(i.installed.commit) ? i.installed.commit.slice(0, 12) : null,
    lastJob: Number.isFinite(last) ? { at: time(last), result: oneOf(i.lastJobResult, OUTCOMES) } : null,
    jobs: i.state.word === "Running" ? (i.jobs ?? (i.job ? [{ name: i.job }] : [])).slice(0, 9).map((j) => ({ name: text(j.name) || null, kind: oneOf(j.kind, KINDS), since: time(j.since) })) : [],
    slots: { total: Math.max(1, count(i.slots?.total, 9)), busy: count(i.slots?.busy, 9) },
  };
}

// An error line for --json: the reason is one of taskbox's own words, never an error's text.
export const errorAnswer = (error: "state-unreadable" | "jobs-unreadable" | "unreadable" | "usage") => ({ answers: ANSWERS, kind: "error", error });


const inRange = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null);
const mb = (v: unknown) => { const x = inRange(v, 4_194_304); return x === null ? null : Math.round(x); };
const cpus = (v: unknown) => { const x = inRange(v, 1024); return x === null ? null : Math.round(x * 10) / 10; };

export function jobsAnswer(records: JobRecord[]) {
  return {
    answers: ANSWERS,
    kind: "jobs",
    jobs: records.map((r) =>
      ({ kind: "job", startedAt: time(r.startedAt), jobAt: time(r.jobAt), endedAt: time(r.endedAt), name: text(r.job) || null, result: oneOf(r.result, RESULTS), vmDeleted: r.vmDeleted === true, phases: phasesOf(r.phases), vmKind: oneOf(r.vmKind ?? "macos", KINDS), slot: Number.isInteger(r.slot) ? r.slot! : null, className: typeof r.className === "string" && /^[a-z][a-z0-9-]{0,30}$/.test(r.className) ? r.className : null, labels: validLabels(r.labels) ? [...r.labels] : null, usage: usageOf(r.usage) }),
    ),
  };
}

function phasesOf(p: unknown): Record<string, number> | null {
  if (!validPhases(p)) return null;
  return Object.fromEntries(PHASES.filter((k) => p[k] !== undefined).map((k) => [k, p[k]!]));
}

function usageOf(u: unknown) {
  if (!validUsage(u)) return null;
  return { samples: u.samples, memPeakMB: mb(u.memPeakMB), memP90MB: mb(u.memP90MB), memTotalMB: mb(u.memTotalMB), cpuPeak: cpus(u.cpuPeak), cpuP90: cpus(u.cpuP90), cpus: cpus(u.cpus) };
}

export function timingsAnswer(kinds: KindTimings[], sug: Suggestion[], accept: Criterion[] = [], usage: LabelUsage[] = []) {
  const sp = (x?: Spread) => (x ? { n: x.n, median: Math.round(x.median), p90: Math.round(x.p90) } : null);
  return {
    answers: ANSWERS,
    kind: "timings",
    kinds: kinds.map((k) => ({ kind: oneOf(k.kind, KINDS), jobs: k.jobs, boot: sp(k.boot), wait: sp(k.wait), ready: sp(k.ready), run: sp(k.run), cleanup: sp(k.cleanup) })),
    settings: sug.map((s) => ({ name: s.setting, now: s.now, suggests: s.suggests ?? null })),
    acceptance: accept.map((c) => ({ id: text(c.id, 30), status: oneOf(c.status, ["PASS", "FAIL", "NOT MEASURED"] as const), value: text(c.value, 60), limit: text(c.limit, 30) })),
    usage: usage.map((u) => ({
      label: text(u.label),
      jobs: Number.isInteger(u.jobs) ? inRange(u.jobs, 1_000_000) : null,
      memPeakMB: { median: mb(u.memPeak.median), p90: mb(u.memPeak.p90) },
      cpuPeak: { median: cpus(u.cpuPeak.median), p90: cpus(u.cpuPeak.p90) },
      memTotalMB: mb(u.memTotalMB),
      cpus: cpus(u.cpus),
    })),
  };
}

export function logAnswer(lines: { at: number; text: string }[]) {
  return { answers: ANSWERS, kind: "log", lines: lines.map((l) => ({ at: time(l.at), text: text(l.text) })) };
}


// Who reads a check's detail and fix. "all": root and the service account. "agent": the box's own agent
// account, which paired controllers reach, and an admin at the box, who could read it all through sudo: detail
// and fix, with secrets taken out (secretsOut). "names": anyone
// else, names and results only, since a detail can name the box's users. The names and results are taskbox's own.
export type CheckReader = "all" | "agent" | "names";
// Rows whose result still depends on the account that asks: each reads what only root can read in full. Read by any
// other account, the answer marks them "asker", so a screen can say root's check may differ. The agent account's row
// isn't one: every reader gets root's answer, which the guard writes (checks.ts agentRow).
export const ASKER_ROWS: ReadonlySet<string> = new Set([statusText.rowWorkspaceAccount, statusText.rowRestartPassword, statusText.rowInstalledFiles, statusText.rowGithub, settingsText.accountsRowName]);
export function checkAnswer(checks: Check[], reader: CheckReader | boolean, serviceHome = "") {
  const r: CheckReader = reader === true ? "all" : reader === false ? "names" : reader;
  const t = (v: string) => text(r === "agent" ? secretsOut(v, serviceHome) : v);
  return {
    answers: ANSWERS,
    kind: "check",
    checks: checks.map((c) => ({
      name: text(c.name, 60),
      status: oneOf(c.status, STATUSES),
      ...(r !== "names" ? { detail: t(c.detail), ...(c.fix ? { fix: t(c.fix) } : {}) } : {}),
      ...(r !== "all" && ASKER_ROWS.has(c.name) ? { asker: true } : {}),
    })),
  };
}

// No key, token or other secret reaches the agent account: tokens GitHub and Tailscale give out, private key
// blocks, JWTs, and the service account's folder, where the loop keeps its runner config.
export function secretsOut(s: string, serviceHome: string): string {
  return scrubText(s, serviceHome || "/nonexistent-service-home");
}

// The install ID: 32 hex characters, root's, read-only, made once by the install. A file that is a
// link, isn't root's, can be written, or holds anything else reads as no ID.
export const INSTALL_ID = /^[0-9a-f]{32}$/;
export function readInstallId(path: string, rootUid = 0): string | undefined {
  const f = readOwnedText(path, { owner: rootUid, max: 64, closed: 0o222, lossy: true });
  const id = f.kind === "ok" ? f.text.trim() : undefined;
  return id !== undefined && INSTALL_ID.test(id) ? id : undefined;
}
