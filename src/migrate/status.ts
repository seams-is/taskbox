// What taskbox status shows of the move to v3, from the journal and v2.6.1's watch file, both root's
// at 0644, so anyone reads them: the step, the rollback clock's one line, and what waits on a person.
// Once proved, one line for a day, then nothing.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRollbackWatch, type RollbackWatch } from "../hop.ts";
import { type BoxNames, PROJECT_NAME, type Paths, paths } from "../config.ts";
import { rootStateOf } from "../core/paths.ts";
import { linkTarget } from "../layout.ts";
import { finished, nextStep, readJournal, type Step } from "./journal.ts";
import { clockLine } from "./run.ts";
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
  daemons: "starting guardwatch and network capture",
  events: "starting the event log",
  tidy: "removing old services",
  proof: "proving v3",
};

export function moveLines(stateDir: string, p: Pick<Paths, "guardPlist" | "tailscaleState">, now: number, rootUid = 0): string[] {
  const r = readJournal(stateDir, rootUid);
  if (r.kind === "bad") return [`Move:      the move to v3's journal can't be read (${r.why})`];
  if (r.kind === "missing") {
    // v2.6.1 placed v3 and its watcher, and v3's guard hasn't begun the move yet.
    const w = readRollbackWatch(p);
    return w && !w.proved ? [`Move:      to ${w.tag}: v3's guard starts the move`, `           ${clockLine(w, undefined)}`] : [];
  }
  const j = r.value;
  if (finished(j)) return now - j.done.proof! < 86_400_000 ? [`Move:      proved: ${j.tag}`] : [];
  if (j.failed) return [`Move:      stopped: ${j.failed.slice(0, 160)}. v2.6.1's rollback watcher takes the box back.`];
  const step = nextStep(j)!;
  const w = readRollbackWatch(p);
  const out = [`Move:      to ${j.tag}: ${WORDS[step]}${j.tries ? ` (try ${j.tries.n}: ${j.tries.why.slice(0, 80)})` : ""}`];
  if (w && !w.proved) out.push(`           ${clockLine(w, step === "v2-jobs" ? { running: true, jobs: j.v2Jobs?.seen ?? 0, ...(j.v2Jobs?.since !== undefined ? { since: j.v2Jobs.since } : {}) } : undefined)}`);
  for (const n of j.notes ?? []) out.push(`           ${n}`);
  return out;
}

// The box-wide paths, which name no project or account: the watch file, root's state, /opt/taskbox.
const boxPaths = (root: string) => paths(root, { project: "taskbox", service: V2_SERVICE });

// The move to v3 as any user reads it: v2.6.1's watch file (0644), not yet proved, for the install
// /opt/taskbox links to now. Until the move's step 1 has run, taskbox.json is v2.6.1's, in the kept
// install, which only root can read.
export function moveUnderWay(root: string): RollbackWatch | undefined {
  const p = boxPaths(root);
  const w = readRollbackWatch(p);
  return w && !w.proved && linkTarget(p.opt) === w.to ? w : undefined;
}

// The box's names while it moves, for a reader who can't read v2.6.1's file: v2's service account,
// and the project whose shared folder that account owns. v2.6.1 made that folder in root's state
// folder, where only root and the service account can make one. undefined when it isn't one folder.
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
    // v2.6.1 may keep an old <project>-requests folder beside the project's own.
    const projects = ours.filter((n) => !(n.endsWith("-requests") && ours.includes(n.slice(0, -9))));
    return projects.length === 1 ? { project: projects[0]!, service: V2_SERVICE } : undefined;
  } catch {
    return undefined;
  }
}

// The move's lines when no names can be read at all, from the files every user may read.
export function moveOnlyLines(root: string, now: number, rootUid = 0): string[] {
  const p = boxPaths(root);
  return moveLines(rootStateOf(p).dir, p, now, rootUid);
}
