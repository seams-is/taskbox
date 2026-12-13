// A job's checklist, from its own output: Workshop's setup steps first (its image's download, its VM, its code),
// then the steps the job reports in lines of GitHub's workflow-command shape. Both executors pass every line
// here; a marker line is taken out of the output and written to the log as Workshop's own note.
//
//   ::workshop-step::Build the app        a step starts; the one before it is done
//   ::workshop-step-end::failed           the current step ends: done (the default), failed or skipped
//   ::workshop-progress::40 Frame 160 of 400   the job's percentage, 0 to 100, with optional text
//   ::group::NAME / ::endgroup::         GitHub's own groups count as steps too
//
// The result always comes from the exit code, never from the steps. Limits: names cut to 80 characters and
// cleaned, at most 100 steps listed (the rest counted), and at most one report every 2 s.
import { type JobProgress, type JobStep, type JobStepState, STEP_NAME_MAX, STEPS_MAX } from "../../engine/index.ts";
import type { ExecutorCtx } from "../effects.ts";
import type { Clock } from "../clock.ts";
import { plain } from "../plain.ts";
import { say } from "../../copy/copy.ts";
import { fromOldMark } from "../old-name.ts";

export const PROGRESS_EVERY_MS = 2_000;
// taskbox-…: the markers under the old name, for the rename release only (old-name.ts).
const MARK = /^::(workshop-step|workshop-step-end|workshop-progress|taskbox-step|taskbox-step-end|taskbox-progress|group|endgroup)::(.*)$/;
const ENDS = ["done", "failed", "skipped"] as const;
export type StepEnd = Exclude<JobStepState, "doing">;

// Made plain (plain.ts), spaces folded, and cut to the limit.
export const clean = (t: string) => plain(t).replace(/\s+/g, " ").trim().slice(0, STEP_NAME_MAX).trim();

export class Steps {
  private p: JobProgress = { steps: [] };
  private open = false; // a step past the list is open (more counts it)
  private sent = -Infinity;
  private due?: () => void;
  private stopped = false;

  constructor(
    private id: string,
    private ctx: ExecutorCtx,
    private clock: Pick<Clock, "now" | "after">,
    private note: (line: string) => void, // to the job's own log, as Workshop's words
  ) {}

  // A step starts, one of Workshop's own or a GitHub job's (worker-log.ts): the one before it is done.
  setup(name: string): void {
    this.start(name);
  }

  // Workshop's setup is over and the job's command runs: the open setup step is done.
  ready(): void {
    this.end("done");
  }

  // A line of the job's output: true when it was a marker, now in the log as a note instead.
  line(l: string): boolean {
    const m = MARK.exec(l.replace(/\r$/, ""));
    if (!m) return false;
    const [, mark, arg = ""] = m;
    const cmd = fromOldMark(mark!);
    if (cmd === "workshop-step" || cmd === "group") {
      const name = clean(arg);
      if (name) this.start(name);
      else return false;
    } else if (cmd === "workshop-step-end" || cmd === "endgroup") {
      const word = arg.trim().toLowerCase() || "done";
      this.end((ENDS as readonly string[]).includes(word) ? (word as (typeof ENDS)[number]) : "done");
    } else {
      const pm = /^\s*(\d{1,3})(?:\s+(.*))?$/.exec(arg);
      const n = pm ? Number(pm[1]) : NaN;
      if (!(Number.isInteger(n) && n >= 0 && n <= 100)) return true;
      const text = clean(pm![2] ?? "");
      this.p.percent = n;
      if (text) this.p.text = text;
      else delete this.p.text;
      this.note(`workshop: ${n}%${text ? `, ${text}` : ""}`);
      this.send();
    }
    return true;
  }

  // The job's setup or command ended: the open step ends with it, and the checklist goes now. undefined: the
  // job ended another way (cancelled), so an open step stays open and the engine shows it as stopped.
  finish(ok: boolean | undefined): void {
    if (ok !== undefined) this.end(ok ? "done" : "failed");
    this.flush();
  }

  // Cleanup: nothing more is sent.
  stop(): void {
    this.stopped = true;
    this.due?.();
  }

  private get n(): number {
    return this.p.steps.length + (this.p.more ?? 0);
  }

  private current(): JobStep | undefined {
    const s = this.p.steps.at(-1);
    return !this.p.more && s?.state === "doing" ? s : undefined;
  }

  private start(name: string): void {
    this.end("done", true);
    const at = this.clock.now();
    if (this.p.steps.length < STEPS_MAX) this.p.steps.push({ name, state: "doing", at });
    else {
      this.p.more = (this.p.more ?? 0) + 1;
      this.open = true;
    }
    this.note(say("job.step", { n: this.n, name }));
    this.send();
  }

  // The current step ends. quiet: a step ended by the next one starting says nothing of its own.
  end(state: StepEnd, quiet = false): void {
    const s = this.current();
    if (s) Object.assign(s, { state, end: this.clock.now() });
    else if (this.open) this.open = false;
    else return;
    if (state !== "done") this.note(s ? say("job.step-ended-named", { n: this.n, name: s.name, state }) : say("job.step-ended", { n: this.n, state }));
    if (!quiet) this.send();
  }

  private send(): void {
    if (this.stopped || this.due) return;
    const wait = this.sent + PROGRESS_EVERY_MS - this.clock.now();
    if (wait <= 0) return this.flush();
    this.due = this.clock.after(wait, () => {
      this.due = undefined;
      this.flush();
    });
  }

  private flush(): void {
    this.due?.();
    this.due = undefined;
    if (this.stopped) return;
    this.sent = this.clock.now();
    this.ctx.report({ type: "item-progress", id: this.id, progress: structuredClone(this.p) });
  }
}
