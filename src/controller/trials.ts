// self trials: one guided session. Each result is a trial.* event, so a re-run starts at the first trial not passed.
import { EXIT } from "../command.ts";
import { appendEvent, readEvents } from "./events.ts";
import type { Home } from "./home.ts";
import { footer } from "./screens.ts";
import { controller } from "../copy/index.ts";

export interface Trial {
  name: string;
  what: string;
  look: string;
}

export const TRIALS: readonly Trial[] = [
  { name: "release-key", what: controller.trialReleaseKeyWhat, look: controller.trialReleaseKeyLook },
  { name: "github-run", what: controller.trialGithubRunWhat, look: controller.trialGithubRunLook },
  { name: "runner-group", what: controller.trialRunnerGroupWhat, look: controller.trialRunnerGroupLook },
  { name: "claude-checks", what: controller.trialClaudeChecksWhat, look: controller.trialClaudeChecksLook },
  { name: "metal-unreal", what: controller.trialMetalUnrealWhat, look: controller.trialMetalUnrealLook },
];

export type TrialResult = "passed" | "failed" | "skipped";

export function trialResults(h: Home): Record<string, { result: TrialResult; at: string; note: string } | null> {
  const out: Record<string, { result: TrialResult; at: string; note: string } | null> = Object.fromEntries(TRIALS.map((t) => [t.name, null]));
  for (const e of readEvents(h)) {
    const m = /^trial\.(passed|failed|skipped)$/.exec(e.type);
    const name = typeof e.data.trial === "string" ? e.data.trial : "";
    if (m && name in out) out[name] = { result: m[1] as TrialResult, at: e.at, note: typeof e.data.note === "string" ? e.data.note : "" };
  }
  return out;
}

export interface TrialsDeps {
  home: Home;
  now: () => number;
  tty: boolean;
  ask: (prompt: string) => Promise<string>;
}

export async function selfTrials(d: TrialsDeps, json: boolean, out: (l: string) => void): Promise<{ code: number; result: Record<string, unknown>; lines: string[] }> {
  const lines: string[] = [];
  const say = (l: string) => (lines.push(l), json || out(l));
  const summary = () => {
    const r = trialResults(d.home);
    return { r, left: TRIALS.filter((t) => r[t.name]?.result !== "passed") };
  };
  let { r, left } = summary();
  if (json || !d.tty) {
    for (const t of TRIALS) say(`${t.name.padEnd(14)} ${r[t.name] ? controller.trialRowTried(r[t.name]!.result, r[t.name]!.at.slice(0, 16).replace("T", " ")) + (r[t.name]!.note ? controller.trialRowNote(r[t.name]!.note) : "") : controller.trialNotTried}`);
    if (!json && left.length) say(controller.trialsNeedTerminal);
    say(controller.trialsPassed(TRIALS.length - left.length, TRIALS.length));
    for (const l of footer(controller.trialsPassed(TRIALS.length - left.length, TRIALS.length), controller.trialsDidRead, left.length ? controller.trialsNextRun : controller.trialsNothingToDo)) say(l);
    return { code: left.length ? EXIT.failed : EXIT.ok, result: { trials: TRIALS.map((t) => ({ name: t.name, ...(r[t.name] ?? { result: null }) })) }, lines };
  }
  say(controller.trialsToGo(left.length, TRIALS.length));
  for (const t of left) {
    say("");
    say(controller.trialWhat(t.name, t.what));
    say(controller.trialPassesWhen(t.look));
    const a = (await d.ask(controller.trialAsk)).trim().toLowerCase();
    if (a === "stop" || a === "") break;
    const result: TrialResult | undefined = a === "passed" || a === "p" ? "passed" : a === "failed" || a === "f" ? "failed" : a === "skip" || a === "s" ? "skipped" : undefined;
    if (!result) {
      say(controller.trialNotUnderstood);
      continue;
    }
    const note = result === "passed" ? "" : (await d.ask(controller.trialAskNote)).replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 200);
    appendEvent(d.home, d.now(), `trial.${result}`, controller.trialEvent(t.name, result), { trial: t.name, note });
    say(controller.trialRecorded(result));
  }
  ({ r, left } = summary());
  say(controller.trialsPassed(TRIALS.length - left.length, TRIALS.length));
  for (const l of footer(controller.trialsPassed(TRIALS.length - left.length, TRIALS.length), controller.trialsDidRecord, left.length ? controller.trialsNextGoesOn : controller.trialsNothingToDo)) say(l);
  return { code: left.length ? EXIT.failed : EXIT.ok, result: { trials: TRIALS.map((t) => ({ name: t.name, ...(r[t.name] ?? { result: null }) })) }, lines };
}
