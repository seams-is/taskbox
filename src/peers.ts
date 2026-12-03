// Each machine taskbox can use, as every screen shows it: a light, a word, its jobs and how fresh that is.
// One pure function from a machine's status --json answer (or this Mac's own state). The live screen reads it
// now; the Mac app, box list, status and MCP read the same.
import { availability, setup, tui } from "./copy/index.ts";
import { WORDS } from "./schema.ts";

// One command's answer for one machine: its envelope, or why there is none.
export interface Read {
  ok: boolean;
  offline?: boolean;
  result: Record<string, unknown> | null;
  lines: string[];
  fix?: string | null;
}

export type Light = "green" | "amber" | "red" | "grey";
export interface PeerJob {
  name: string;
  kind: "macOS" | "Linux";
  since: number | null;
}
export interface PeerState {
  name: string;
  thisMac: boolean;
  light: Light;
  word: string;
  detail: string;
  version: string;
  upToDate: boolean | null;
  jobs: PeerJob[];
  checkedAt: number | null;
  stale: boolean;
}

export interface PeerInput {
  name: string;
  thisMac?: boolean;
  // The latest status answer, and when the last one that came back from the machine came.
  status: Read | undefined;
  checkedAt: number | undefined;
  now: number;
  // The update under way, step n of of.
  step?: { n: number; of: number };
  // The release it runs and the newest it would take.
  fresh?: { installed: string; newest: string };
}

// Status is read every few seconds and waits 20 s for an answer: two reads without one is stale.
export const STALE_MS = 40_000;

type Obj = Record<string, unknown>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x): x is Obj => !!x && typeof x === "object") : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
export const tag = (v: string) => (v ? `v${v.replace(/^v/, "")}` : "");

// The line status prints when the box is paused: "Available: paused since ...".
export const PAUSED = setup.statusAvailable(availability.lineState("paused", "", "", "", "", "").split(" ")[0]!).trim();
export const isPaused = (r: Read | undefined) => !!r?.lines.some((l) => l.trim().startsWith(`${PAUSED} `));
// status's first line, "project: Word. Detail.", without the parts a screen shows apart.
const HEAD = new RegExp(`^[^:]*: (?:(?:${WORDS.join("|")})\\. )?`);

function wordLight(r: Read, step: PeerInput["step"], jobs: number): [string, Light] {
  const s = r.result ?? {};
  switch (r.ok ? s.state : "Needs you") {
    case "Ready":
      return [tui.ready, "green"];
    case "Running":
      return [tui.running(jobs || Number((s.slots as Obj | undefined)?.busy) || 1), "green"];
    case "Updating":
      return [step ? tui.updatingStep(step.n, step.of) : tui.updating, "amber"];
    case "Waiting":
      return [isPaused(r) ? tui.paused : tui.waiting, "amber"];
    case "Downloading":
      return [tui.downloading, "amber"];
    case "Stopped":
      return [tui.stopped, "red"];
    case "Needs you":
    case "Failing":
      return [tui.needsYou, "red"];
    default:
      return [tui.unknown, "grey"];
  }
}

export function peerState(i: PeerInput): PeerState {
  const r = i.status;
  const checkedAt = i.checkedAt ?? null;
  const stale = checkedAt === null || i.now - checkedAt >= STALE_MS;
  const version = i.fresh?.installed || tag(str(r?.result?.release));
  const upToDate = i.fresh ? i.fresh.newest === i.fresh.installed : null;
  const base = { name: i.name, thisMac: i.thisMac === true, version, upToDate, checkedAt, stale };
  const head = r?.lines.find((l) => l.trim() !== "") ?? "";
  if (!r) return { ...base, light: "grey", word: tui.reading, detail: "", jobs: [] };
  if (r.offline) return { ...base, light: "grey", word: tui.offline, detail: head, jobs: [] };
  if (i.thisMac) return { ...base, light: stale ? "grey" : "green", word: tui.noJobsYet, detail: head, jobs: [] };
  // Counts and green come only from a fresh read.
  if (stale) return { ...base, light: "grey", word: tui.noAnswerFor(Math.round((i.now - (checkedAt ?? i.now)) / 1000)), detail: head.replace(HEAD, ""), jobs: [] };
  const jobs: PeerJob[] = list(r.result?.jobs).map((j) => ({ name: str(j.name), kind: str(j.kind) === "linux" ? "Linux" : "macOS", since: typeof j.since === "number" ? j.since : null }));
  const [word, light] = wordLight(r, i.step, jobs.length);
  return { ...base, light, word, detail: head.replace(HEAD, ""), jobs };
}

// "3 jobs running on 2 machines", from fresh reads only.
export function jobsSummary(peers: readonly PeerState[]): string {
  const busy = peers.filter((p) => !p.stale && p.jobs.length);
  const n = busy.reduce((a, p) => a + p.jobs.length, 0);
  return n ? tui.jobsRunningOn(n, busy.length) : tui.noJobsRunning;
}
