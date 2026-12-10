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
export const WORKER_BYTES_MAX = 1_000_000; // of the log per read; the rest waits for the next
// The guest's side: the lines above, from the byte past those already read, of the one worker log a one-job runner
// writes (the newest, should there be more), which tail reads from there on without reading what came before. It prints the bytes it took (a line
// still being written, unless the job has ended, waits for the next read), then the step lines among them.
// not copy: a script run in the VM
export const WORKER_READ = `t=$(mktemp) || exit 1
f=$(ls -t "$1"/Worker_*.log 2>/dev/null | head -n 1)
if [ -n "$f" ]; then tail -c "+$3" "$f" | head -c "$4" > "$t"; fi
b=$(wc -c < "$t" | tr -d ' ')
p=0
if [ "$5" != all ] && [ "$b" -gt 0 ] && [ "$(tail -c 1 "$t" | od -An -tx1 | tr -d ' ')" != 0a ]; then
  p=$(tail -n 1 "$t" | wc -c | tr -d ' ')
  if [ "$p" -eq "$b" ] && [ "$b" -ge "$4" ]; then p=0; fi
fi
n=$((b - p))
echo "$n"
head -c "$n" "$t" | grep -a -E "$2"
rm -f "$t"`;
// The guest's side: the lines above.
// not copy: the runner's own log lines
export const WORKER_GREP = "StepsRunner] (Processing step: |Skipping step |Step result:)|ExecutionContext] Updated step result \\(continue on error\\)";

const LINE = /^\[[^\]]* (?:StepsRunner|ExecutionContext)\] (.*)$/;
const RESULTS: Record<string, StepEnd> = { "": "done", succeeded: "done", failed: "failed", canceled: "stopped", cancelled: "stopped", skipped: "skipped" };

export class WorkerLog {
  seen = 0; // lines read so far
  bytes = 0; // bytes of the log read so far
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

  // What WORKER_READ printed: the bytes it took, then the step lines in them, all whole.
  take(out: string): void {
    const nl = out.indexOf("\n");
    const n = Number((nl < 0 ? out : out.slice(0, nl)).trim());
    if (!Number.isInteger(n) || n < 0) return;
    this.bytes += n;
    this.read(nl < 0 ? "" : out.slice(nl + 1), true);
  }

  private line(l: string): void {
    const what = LINE.exec(l)?.[1];
    if (what === undefined) return;
    if (what.startsWith("Updated step result (continue on error)")) { // not copy: the runner's words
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
    // not copy: the runner's words
    if (what.startsWith("Skipping step due to condition evaluation")) return this.steps.end("skipped");
    const r = /^Step result: ?(\w*)\s*$/.exec(what);
    const state = r ? RESULTS[(r[1] ?? "").toLowerCase()] : undefined;
    if (!state) return;
    this.steps.end(state === "done" && this.anyway ? "failed" : state);
    this.anyway = false;
  }
}
