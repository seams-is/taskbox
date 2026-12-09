// A GitHub job's steps, from the log its runner's worker keeps in the VM (_diag/Worker_*.log), which vm.ts reads
// every 5 s while the job runs. Only these lines count, as runner 2.338.2 writes them
// (test/fixtures/github/worker-2.338.2-*.log; test/worker-log.test.ts fails until a newly pinned runner's are recorded):
//
//   [… INFO StepsRunner] Processing step: DisplayName='Run tests'       a step starts
//   [… INFO StepsRunner] Skipping step due to condition evaluation.     it is skipped
//   [… INFO ExecutionContext] Updated step result (continue on error)   it failed, and the job goes on
//   [… INFO StepsRunner] Step result: Failed                            it ends: blank or Succeeded, Failed, Canceled
//
// A runner that writes them differently shows fewer steps, never wrong ones, and the job's result still comes
// from the runner alone.
import { clean, type StepEnd, type Steps } from "./progress.ts";

export const WORKER_EVERY_MS = 5_000;
export const WORKER_LINES_MAX = 1_000; // per read; the rest wait for the next
// The guest's side: the lines above, from the one past those already read.
export const WORKER_GREP = "StepsRunner] (Processing step: |Skipping step |Step result:)|ExecutionContext] Updated step result \\(continue on error\\)";

const LINE = /^\[[^\]]* (?:StepsRunner|ExecutionContext)\] (.*)$/;
const RESULTS: Record<string, StepEnd> = { "": "done", succeeded: "done", failed: "failed", canceled: "stopped", cancelled: "stopped", skipped: "skipped" };

export class WorkerLog {
  seen = 0; // lines read so far
  private anyway = false; // the open step failed, and continue-on-error let the job go on

  constructor(private steps: Steps) {}

  // The lines past those seen. The last may still be being written, so it waits for the next read, unless the
  // job has ended (all).
  read(text: string, all = false): void {
    const ls = text ? text.split("\n") : [];
    if (!all) ls.pop();
    this.seen += ls.length;
    for (const l of ls) this.line(l);
  }

  private line(l: string): void {
    const what = LINE.exec(l)?.[1];
    if (what === undefined) return;
    if (what.startsWith("Updated step result (continue on error)")) {
      this.anyway = true;
      return;
    }
    const step = /^Processing step: DisplayName='(.*?)'?\s*$/.exec(what);
    if (step) {
      this.anyway = false;
      const name = clean(step[1] ?? "");
      if (name) this.steps.setup(name);
      return;
    }
    if (what.startsWith("Skipping step due to condition evaluation")) return this.steps.end("skipped");
    const r = /^Step result: ?(\w*)\s*$/.exec(what);
    const state = r ? RESULTS[(r[1] ?? "").toLowerCase()] : undefined;
    if (!state) return;
    this.steps.end(state === "done" && this.anyway ? "failed" : state);
    this.anyway = false;
  }
}
