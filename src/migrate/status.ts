// What taskbox status shows of the upgrade to v3, from the journal and the old watch file, both root's at 0644 so anyone reads them.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRollbackWatch, type RollbackWatch } from "../hop.ts";
import { type BoxNames, PROJECT_NAME, type Paths, paths } from "../config.ts";
import { listOps } from "../core/ops.ts";
import { rootStateIn, rootStateOf } from "../core/paths.ts";
import { linkTarget } from "../layout.ts";
import { finished, type Held, type Journal, nextStep, readHeld, readJournal, STEPS, type Step } from "./journal.ts";
import { CAP_MS, clockLine } from "./run.ts";
import { hhmm } from "../clock.ts";
import { V2_SERVICE } from "./v2settings.ts";

const WORDS: Record<Step, string> = {
  loop: "starting the job loop",
  read: "reading your 2.6.1 settings",
  keys: "moving the GitHub App keys",
  "v2-jobs": "waiting for 2.6.1's running jobs",
  "v3-loop": "switching jobs to v3",
  settings: "applying settings",
  tools: "preparing tools and VM images",
  accounts: "setting up accounts",
  daemons: "starting services",
  events: "starting the event log",
  tidy: "removing 2.6.1's services",
  proof: "proving v3 works",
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
  const held = readHeld(stateDir, rootUid);
  const stuck = (tag: string, at: string, since: number, notes: string[] = []): UpgradeView => ({
    lines: [`Upgrade:   to ${tag}: stuck since ${hhmm(since)}, at its last step: ${at}.${held?.tag === tag ? ` The guard says: ${held.why}.` : ""}`, ...(w ? [`           The box goes back to 2.6.1 by itself at ${hhmm(w.deadline)}.`] : []), ...notes.map((n) => `           ${n}`)],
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
  const waits = held?.waits && held.tag === j.tag ? held.why : undefined;
  const out = [`Upgrade:   to ${j.tag}: ${waits ? `waiting: ${waits}` : `${WORDS[step]}${j.tries ? ` (try ${j.tries.n}: ${j.tries.why.slice(0, 80)})` : ""}`}`];
  if (w) out.push(`           ${clockLine(w, step === "v2-jobs" ? { running: true, jobs: j.v2Jobs?.seen ?? 0, ...(j.v2Jobs?.since !== undefined ? { since: j.v2Jobs.since } : {}) } : undefined)}`);
  for (const n of j.notes ?? []) out.push(`           ${n}`);
  return { lines: out, advancing: !waits };
}

const took = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min`);

export interface Upgrade {
  journal?: Journal; // only the install in place's
  watch?: RollbackWatch;
  held?: Held;
  text?: string; // the running op's progress
}

export function readUpgrade(stateDir: string, p: Pick<Paths, "opt" | "guardPlist" | "tailscaleState">, rootUid = 0): Upgrade {
  const r = readJournal(stateDir, rootUid);
  const j = r.kind === "ok" && r.value.to === linkTarget(p.opt) ? r.value : undefined;
  const w = readRollbackWatch(p);
  const held = readHeld(stateDir, rootUid);
  const op = j && listOps({ dir: rootStateIn(stateDir).ops, owner: rootUid }).ops.find((o) => o.type === "migrate-v3" && o.state === "running" && o.params.tag === j.tag);
  return { ...(j ? { journal: j } : {}), ...(w && !w.proved ? { watch: w } : {}), ...(held && held.tag === j?.tag ? { held } : {}), ...(op?.progress?.text ? { text: op.progress.text } : {}) };
}

// One row per step reached, as taskbox update and status -w show the upgrade.
export function stepRows(u: Upgrade, now: number): string[] {
  const j = u.journal;
  if (!j) return [];
  const out: string[] = [];
  let at = j.startedAt;
  for (const [i, s] of STEPS.entries()) {
    const n = `[${i + 1}/${STEPS.length}] ${WORDS[s]}`;
    const done = j.done[s];
    if (done !== undefined) {
      out.push(`${n} ... done (${took(done - at)})`);
      at = done;
      continue;
    }
    if (j.failed) {
      out.push(`${n} ... failed: ${j.failed}. The box goes back to 2.6.1 by itself${u.watch ? ` at ${hhmm(u.watch.deadline)}` : ""}. taskbox logs --from guard says more.`);
      break;
    }
    const v2 = s === "v2-jobs" && j.v2Jobs?.seen ? `${j.v2Jobs.seen === 1 ? "1 job" : `${j.v2Jobs.seen} jobs`} of 2.6.1${j.v2Jobs.since !== undefined ? `, running ${took(now - j.v2Jobs.since)}` : ""}` : undefined;
    const detail = u.held?.waits ? `waiting: ${u.held.why}` : (u.text ?? v2 ?? (j.tries ? `try ${j.tries.n}: ${j.tries.why}` : undefined));
    out.push(detail ? `${n}: ${detail.slice(0, 240)}` : n);
    break;
  }
  return out;
}

export const deadlineLine = (w: Pick<RollbackWatch, "deadline">) => `If it isn't done by ${hhmm(w.deadline)}, the box goes back to 2.6.1 by itself.`;

// What status -w draws: the heading and every step reached.
export function stepView(stateDir: string, p: Pick<Paths, "opt" | "guardPlist" | "tailscaleState">, now: number, rootUid = 0): string[] {
  const u = readUpgrade(stateDir, p, rootUid);
  const tag = u.journal?.tag ?? u.watch?.tag;
  if (!u.watch || !tag) return moveLines(stateDir, p, now, rootUid);
  return [`Upgrading to ${tag}`, deadlineLine(u.watch), ...stepRows(u, now)];
}

export type Followed = "proved" | "back" | "stopped" | "none";

// taskbox update during the upgrade: a line each time a step's row changes, until it is proved or the box goes back.
export async function followUpgrade(o: { stateDir: string; p: Pick<Paths, "opt" | "guardPlist" | "tailscaleState">; sys: { now(): number; sleep(ms: number): Promise<void> }; say: (l: string) => void; stop: () => boolean; pollMs: number; rootUid?: number; rounds?: number }): Promise<Followed> {
  const shown: string[] = [];
  let head = "";
  let last: Journal | undefined;
  for (let i = 0; i < (o.rounds ?? Infinity); i++) {
    if (o.stop()) {
      o.say("Stopped watching. The upgrade carries on. taskbox status -w watches it again.");
      return "stopped";
    }
    const u = readUpgrade(o.stateDir, o.p, o.rootUid ?? 0);
    last = u.journal ?? last;
    const tag = last?.tag ?? u.watch?.tag;
    if (!tag) {
      o.say("Nothing is upgrading now. taskbox status shows the box.");
      return "none";
    }
    const top = u.watch ? [`Upgrading to ${tag}`, deadlineLine(u.watch)] : [`Upgrading to ${tag}`];
    if (top.join("\n") !== head) for (const l of top.slice(head.startsWith(top[0]!) ? 1 : 0)) o.say(l);
    head = top.join("\n");
    stepRows(u, o.sys.now()).forEach((l, k) => {
      if (shown[k] !== l) o.say(l);
      shown[k] = l;
    });
    if (last && finished(last)) {
      o.say(`Upgraded to ${last.tag}: proved`);
      return "proved";
    }
    if (last ? linkTarget(o.p.opt) !== last.to : !u.watch) {
      o.say(`Went back to 2.6.1: ${last?.failed ?? "it wasn't proved by its deadline"}`);
      return "back";
    }
    await o.sys.sleep(o.pollMs);
  }
  return "stopped";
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

export const stepViewAt = (root: string, now: number, rootUid = 0): string[] => {
  const p = boxPaths(root);
  return stepView(rootStateOf(p).dir, p, now, rootUid);
};

export const followUpgradeAt = (root: string, o: Omit<Parameters<typeof followUpgrade>[0], "stateDir" | "p">): Promise<Followed> => {
  const p = boxPaths(root);
  return followUpgrade({ ...o, stateDir: rootStateOf(p).dir, p });
};
