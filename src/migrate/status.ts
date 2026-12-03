// What taskbox status shows of the upgrade to v3, from the journal and the old watch file, both root's at 0644 so anyone reads them.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRollbackWatch, type RollbackWatch } from "../hop.ts";
import { type BoxNames, PROJECT_NAME, type Paths, paths } from "../config.ts";
import { rootStateOf } from "../core/paths.ts";
import { linkTarget } from "../layout.ts";
import { finished, nextStep, readJournal, type Step } from "./journal.ts";
import { CAP_MS, clockLine } from "./run.ts";
import { hhmm } from "../clock.ts";
import { V2_SERVICE } from "./v2settings.ts";

const WORDS: Record<Step, string> = {
  loop: "checking the loop runs",
  read: "reading v2.6.1's settings",
  keys: "handing the Apps' keys to the GitHub key keeper",
  "v2-jobs": "v2.6.1's running jobs finish",
  "v3-loop": "v3's loop starts",
  settings: "reading the settings repo",
  tools: "checking the tools",
  accounts: "making taskbox's accounts",
  daemons: "starting guardwatch",
  events: "starting the event log",
  tidy: "removing old services",
  proof: "proving v3",
};

// Past these with no step done, the upgrade is stuck: the guard begins it within a minute, and a step retries for a few.
export const START_MS = 10 * 60_000;
export const STEP_MS = 15 * 60_000;
// Steps that wait on jobs, downloads or the proof take longer than the rest.
const STEP_LIMIT_MS: Partial<Record<Step, number>> = { "v2-jobs": CAP_MS, tools: 120 * 60_000, proof: 75 * 60_000 };

export interface UpgradeView {
  lines: string[];
  advancing: boolean;
}

// Only a journal for the install in place is this upgrade's: a rolled-back try's stays until the guard sets it aside.
export function upgradeView(stateDir: string, p: Pick<Paths, "opt" | "guardPlist" | "tailscaleState">, now: number, rootUid = 0): UpgradeView {
  const r = readJournal(stateDir, rootUid);
  if (r.kind === "bad") return { lines: [`Upgrade:   the upgrade to v3's journal can't be read (${r.why})`], advancing: false };
  const read = readRollbackWatch(p);
  const w = read && !read.proved ? read : undefined;
  const stuck = (tag: string, at: string, since: number, notes: string[] = []): UpgradeView => ({
    lines: [`Upgrade:   to ${tag}: stuck since ${hhmm(since)}, at its last step: ${at}.`, ...(w ? [`           The box goes back to 2.6.1 by itself at ${hhmm(w.deadline)}.`] : []), ...notes.map((n) => `           ${n}`)],
    advancing: false,
  });
  const j = r.kind === "ok" && r.value.to === linkTarget(p.opt) ? r.value : undefined;
  if (!j) {
    if (!w) return { lines: [], advancing: false };
    if (now - w.placedAt > START_MS) return stuck(w.tag, "starting", w.placedAt);
    return { lines: [`Upgrade:   to ${w.tag}: starting`, `           ${clockLine(w, undefined)}`], advancing: false };
  }
  if (finished(j)) return { lines: now - j.done.proof! < 86_400_000 ? [`Upgrade:   proved: ${j.tag}`] : [], advancing: false };
  if (j.failed) return { lines: [`Upgrade:   stopped: ${j.failed.slice(0, 160)}. v2.6.1's rollback watcher takes the box back.`], advancing: false };
  const step = nextStep(j)!;
  const last = Math.max(j.startedAt, ...Object.values(j.done));
  if (now - last > (STEP_LIMIT_MS[step] ?? STEP_MS)) return stuck(j.tag, WORDS[step], last, j.notes);
  const out = [`Upgrade:   to ${j.tag}: ${WORDS[step]}${j.tries ? ` (try ${j.tries.n}: ${j.tries.why.slice(0, 80)})` : ""}`];
  if (w) out.push(`           ${clockLine(w, step === "v2-jobs" ? { running: true, jobs: j.v2Jobs?.seen ?? 0, ...(j.v2Jobs?.since !== undefined ? { since: j.v2Jobs.since } : {}) } : undefined)}`);
  for (const n of j.notes ?? []) out.push(`           ${n}`);
  return { lines: out, advancing: true };
}

export const moveLines = (stateDir: string, p: Pick<Paths, "opt" | "guardPlist" | "tailscaleState">, now: number, rootUid = 0): string[] => upgradeView(stateDir, p, now, rootUid).lines;

const boxPaths = (root: string) => paths(root, { project: "taskbox", service: V2_SERVICE });

// Until the upgrade's step 1 has run, taskbox.json is the old release's, in the kept install, which only root can read.
export function moveUnderWay(root: string): RollbackWatch | undefined {
  const p = boxPaths(root);
  const w = readRollbackWatch(p);
  return w && !w.proved && linkTarget(p.opt) === w.to ? w : undefined;
}

// For a reader who can't read the old file: the old service account and project, from root's state folder, where only root and the service account can make one.
export function movingNames(root: string): BoxNames | undefined {
  if (!moveUnderWay(root)) return undefined;
  try {
    const owner = lstatSync(join(root, "Users", V2_SERVICE)).uid;
    const state = join(root, "opt/taskbox-state");
    const ours = readdirSync(state).filter((n) => {
      if (!PROJECT_NAME.test(n)) return false;
      const st = lstatSync(join(state, n));
      return !st.isSymbolicLink() && st.isDirectory() && st.uid === owner;
    });
    const projects = ours.filter((n) => !(n.endsWith("-requests") && ours.includes(n.slice(0, -9))));
    return projects.length === 1 ? { project: projects[0]!, service: V2_SERVICE } : undefined;
  } catch {
    return undefined;
  }
}

export function moveOnlyLines(root: string, now: number, rootUid = 0): UpgradeView {
  const p = boxPaths(root);
  return upgradeView(rootStateOf(p).dir, p, now, rootUid);
}
