// The host executor: host jobs, run on the box itself in its host-work account (hostwork.ts), never taskbox's own,
// and whole-Mac workspaces, which hold the Mac for its separate whole-Mac account and run nothing here. A job's
// folder is in the host-work account's home, which taskbox's account can't open: the code goes in, and the outputs
// come back, as tar streams through the helper. The command's own exit is the result; a launch that fails or is
// refused is Failed with a reason, never Done. When no host job runs, every host-work process is ended and its home
// emptied, so each job starts clean and nothing a job left behind outlives it.
import { rmSync, statSync } from "node:fs";
import type { Executor, ExecutorCtx, WorkEffect } from "../effects.ts";
import { type WorkDeps, keepLease, secretsProblem, varsOf } from "./deps.ts";
import { appendLog, closeLog, ERR, NOTE, type Folder, folderIn } from "./folder.ts";
import { type HostAccount, BROKEN, PID_LINE, REFUSED, refusalText, UNREACHABLE } from "./hostwork.ts";
import { exportsOf, launchArgv, STARTED } from "./launch.ts";
import { orderOf, sourceIn, sourceText, type WorkOrder } from "./order.ts";
import { type Child, type Exit, exitText } from "./proc.ts";
import { Steps } from "./progress.ts";
import { OUTPUTS_MAX, sizeText } from "../limits.ts";
import { say } from "../../copy/copy.ts";

// A host job that declares no memory may use up to 24 GB before it is ended.
export const HOST_DEFAULT_LIMIT_GB = 24;
export const MEMORY_EVERY_MS = 15_000;
const LOGIN_SHELL = ["/bin/zsh", "-l", "-c"];
const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };
// Scripts run as host work, in its home. The helper's umask (077) keeps what they make private.
// not copy: a script. A job's folder, fresh: what an earlier try left goes first.
export const PREPARE = 'rm -rf -- "$1" && mkdir -p -- "$1/src" "$1/tmp"';
// not copy: a script. The outputs that exist, as one tar on stdout; exit 3 when there are none.
export const PACK = 'cd -- "$1" || exit 1; shift; n=$#; for p; do if [ -e "$p" ] || [ -L "$p" ]; then set -- "$@" "$p"; fi; done; shift $n; [ $# -gt 0 ] || exit 3; exec /usr/bin/tar -cf - -- "$@"';
// not copy: a script. A folder gone, whatever a job did to its modes and flags.
export const WIPE = '/usr/bin/chflags -R nouchg -- "$1" 2>/dev/null; /bin/chmod -R u+rwx -- "$1" 2>/dev/null; rm -rf -- "$1"';
// The idle clean, after kill -9 -1: anything a job left in the account's own launchd domain, so it can't start again.
// not copy: a script. Then everything in the home, the home itself kept.
export const EMPTY = "/bin/launchctl list | /usr/bin/awk 'NR > 1 && $3 !~ /^com[.]apple[.]/ { print $3 }' | while read -r l; do /bin/launchctl remove \"$l\"; done; " + 'cd || exit 1; /usr/bin/chflags -R nouchg . 2>/dev/null; /bin/chmod -R u+rwx . 2>/dev/null; rm -rf ./* ./.[!.]* ./..?* 2>/dev/null; exit 0';

interface HostRun {
  id: string;
  ctx: ExecutorCtx;
  f: Folder; // taskbox's own folder for it: its log and outputs.tar
  job?: string; // its folder in the host-work home, relative to the home
  child?: Child;
  group?: number; // the job's process group, as the helper said
  refusal?: string; // the helper's own line when it refused the run
  live: boolean; // started and not yet exited
  ended?: boolean; // its process exited
  cleaning: boolean;
  starting?: Promise<void>;
  stops: (() => void)[];
  steps?: Steps; // its checklist (progress.ts)
}

export class HostExecutor implements Executor {
  readonly name = "host";
  readonly handles = ["start-item", "clean-up"] as const;
  private runs = new Map<string, HostRun>();
  // Emptying the home between jobs: a job waits for it to finish.
  private idle: Promise<void> = Promise.resolve();
  private recovered = false;
  constructor(private d: WorkDeps) {}

  takes(e: WorkEffect, ctx: ExecutorCtx): boolean {
    return (e.do === "start-item" || e.do === "clean-up") && ctx.item(e.id)?.kind === "host";
  }

  handle(e: WorkEffect, ctx: ExecutorCtx): Promise<void> {
    if (e.do === "start-item") return this.start(e.id, ctx);
    if (e.do === "clean-up") return this.cleanUp(e.id, ctx);
    return Promise.resolve();
  }

  // After a restart nothing here follows the old commands: the first ask ends every host-work process, so the
  // engine's "interrupted" is true.
  async alive(): Promise<string[]> {
    if (!this.recovered) {
      this.recovered = true;
      if (!this.runs.size) await this.clean();
    }
    return [...this.runs.values()].filter((r) => r.live).map((r) => r.id);
  }

  // The process is ending: every command still running is killed, the helper ending its group as its client
  // goes, and none of it is reported.
  async halt(): Promise<void> {
    const live = [...this.runs.values()].filter((r) => r.child && !r.ended);
    for (const r of live) {
      r.cleaning = true;
      r.child!.kill("KILL");
    }
    await Promise.race([Promise.all(live.map((r) => r.child!.exited)), this.d.procs.sleep(5_000)]);
  }

  private start(id: string, ctx: ExecutorCtx): Promise<void> {
    const run: HostRun = { id, ctx, f: folderIn(ctx.dir(id)), live: false, cleaning: false, stops: [] };
    this.runs.set(id, run);
    run.starting = this.begin(run).catch((e) => this.failed(run, say("job.cant-start", { why: (e as Error).message })));
    return run.starting;
  }

  private failed(run: HostRun, why: string): void {
    this.note(run, why);
    run.steps?.finish(false);
    run.ctx.report({ type: "item-start-failed", id: run.id, reason: "prestart" });
  }

  // A private item's notes (its commit, what failed) go to its own log only, never the Mac's.
  private note(run: HostRun, line: string): void {
    if (!run.ctx.item(run.id)?.private) run.ctx.log(`${run.id}: ${line}`, "info", { item: run.id });
    appendLog(run.f, `taskbox: ${line}`, NOTE);
  }

  private async begin(run: HostRun): Promise<void> {
    const { ctx, id } = run;
    const it = ctx.item(id);
    if (!it || it.kind !== "host") return this.failed(run, say("job.not-host-here"));
    const o = orderOf(ctx.payload(id), false);
    if (typeof o === "string") return this.failed(run, o);
    const bad = secretsProblem(this.d, it, o);
    if (bad) return this.failed(run, bad);
    // Whole-Mac work is the person's, in its own account (setup's whole-mac step): nothing runs here for it.
    if (it.wholeMac && o.command.length) return this.failed(run, say("whole.no-command-here", { id }));
    const no = await this.d.guard.room(id, { kind: "host", memoryGB: it.memoryGB });
    if (no) {
      this.runs.delete(id);
      ctx.report({ type: "item-no-room", id, why: no });
      return;
    }
    try {
      run.steps = new Steps(id, ctx, this.d.procs, (l) => appendLog(run.f, l, NOTE));
      // A workspace with no code and no command only holds the Mac: nothing runs as host work.
      if (!o.command.length && !o.source) {
        run.live = true;
        run.steps.ready();
        return this.up(run, o.maxMinutes);
      }
      await this.idle;
      const s = await this.d.host.state();
      if (!s.ok) return this.failed(run, s.why);
      if (run.cleaning) return;
      run.job = `jobs/${id}`;
      const made = await this.d.host.run(["/bin/sh", "-c", PREPARE, "sh", run.job]);
      if (!made.ok) return this.failed(run, say("job.cant-start", { why: whyOf(made) }));
      if (o.source) {
        run.steps.setup(say("job.step-unpack"));
        const a = await sourceIn(ctx.dir(id), o.source);
        if (typeof a === "string") return this.failed(run, a);
        const r = await this.d.host.run(["/usr/bin/tar", "-xf", "-", "-C", `${run.job}/src`], { stdin: a });
        if (!r.ok) return this.failed(run, say("job.cant-unpack", { why: whyOf(r) }));
        this.note(run, sourceText(o.source));
      }
      if (run.cleaning) return;
      if (!o.command.length) {
        run.live = true;
        run.steps.ready();
        return this.up(run, o.maxMinutes);
      }
      this.launch(run, s.account, o);
    } finally {
      this.d.guard.release(id);
    }
  }

  private launch(run: HostRun, a: HostAccount, o: WorkOrder): void {
    const { ctx, id } = run;
    const it = ctx.item(id)!;
    const dir = `${a.home}/${run.job}`;
    let started = false;
    // Each job runs in its own src/ with its own TMPDIR, so host jobs that run at once can't clash there.
    const child = this.d.procs.start({
      argv: this.d.host.as(launchArgv(LOGIN_SHELL, o.command)),
      env: SYS_ENV,
      stdin: exportsOf({ ...varsOf(this.d, it, o, `${dir}/src`), TMPDIR: `${dir}/tmp/` }),
      group: true,
      onLine: (l, from) => {
        const pid = from === "err" && run.group === undefined ? PID_LINE.exec(l) : null;
        if (pid) return void (run.group = Number(pid[1]));
        if (!started && from === "err" && l.startsWith("taskbox-host: error ")) run.refusal = l;
        if (!started && l === STARTED) {
          started = true;
          run.live = true;
          run.steps?.ready();
          return this.up(run, o.maxMinutes, it.memoryGB || HOST_DEFAULT_LIMIT_GB);
        }
        if (started && from === "out" && run.steps?.line(l)) return;
        appendLog(run.f, l, from === "err" ? ERR : "");
        this.d.onLine?.(id, l);
      },
    });
    run.child = child;
    void child.exited.then((exit) => {
      run.live = false;
      run.ended = true;
      for (const s of run.stops.splice(0)) s();
      if (run.cleaning) return;
      if (!started) return this.failed(run, helperExit(exit) ? say("job.cant-start", { why: whyOf({ exit, stderr: run.refusal ?? "" }) }) : say("job.didnt-start", { exit: exitText(exit) }));
      // Ended by a signal taskbox didn't send (the person, macOS's memory killer): lost, never Done.
      run.steps?.finish("code" in exit && exit.code === 0);
      if ("signal" in exit) {
        this.note(run, say("job.outside-signal", { exit: exitText(exit) }));
        return ctx.report({ type: "item-lost", id, reason: "process" });
      }
      this.note(run, `finished: ${exitText(exit)}`);
      ctx.report({ type: "item-finished", id, result: exitText(exit) });
    });
  }

  private up(run: HostRun, maxMinutes?: number, limitGB?: number): void {
    run.ctx.report({ type: "item-up", id: run.id });
    run.stops.push(keepLease(this.d, run.ctx, run.id, maxMinutes));
    if (limitGB && run.child) run.stops.push(this.d.procs.every(MEMORY_EVERY_MS, () => void this.watchMemory(run, limitGB)));
  }

  // Over its declared memory, a host job ends (W10, reason memory); with none declared, at 24 GB.
  private async watchMemory(run: HostRun, limitGB: number): Promise<void> {
    if (!run.child || !run.live || run.cleaning || run.group === undefined) return;
    const r = await this.d.procs.run({ argv: ["/bin/ps", "-axo", "pgid=,rss="], env: SYS_ENV, timeoutMs: 10_000 });
    if (!r.ok) return;
    let kb = 0;
    for (const l of r.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(l);
      if (m && Number(m[1]) === run.group) kb += Number(m[2]);
    }
    const gb = (kb * 1024) / 1e9;
    if (gb <= limitGB || run.cleaning) return;
    this.note(run, say("job.over-memory", { used: gb.toFixed(1), limit: limitGB }));
    for (const s of run.stops.splice(0)) s();
    run.ctx.report({ type: "item-over-limit", id: run.id, reason: "memory" });
  }

  // Ending: the command stops (TERM, then KILL after 10 s), the outputs come back, and its folder goes. The last
  // host job to end leaves the home empty.
  private async cleanUp(id: string, ctx: ExecutorCtx): Promise<void> {
    const run = this.runs.get(id) ?? { id, ctx, f: folderIn(ctx.dir(id)), live: false, cleaning: false, stops: [] };
    run.cleaning = true;
    for (const s of run.stops.splice(0)) s();
    run.steps?.stop();
    await run.starting;
    if (run.child && !run.ended) {
      run.child.kill("TERM");
      const gone = await Promise.race([run.child.exited.then(() => true), this.d.procs.sleep(10_000).then(() => false)]);
      if (!gone) run.child.kill("KILL");
      await run.child.exited;
    }
    const o = orderOf(ctx.payload(id), false);
    if (run.job && typeof o !== "string" && o.outputs?.length) {
      const why = await this.pack(run, o.outputs);
      if (why) this.note(run, why);
    }
    if (run.job) await this.d.host.run(["/bin/sh", "-c", WIPE, "sh", run.job]);
    closeLog(run.f);
    this.runs.delete(id);
    if (!this.runs.size) await this.clean();
    ctx.report({ type: "cleaned-up", id });
  }

  // The outputs, as one archive in taskbox's folder. A path the work didn't make is left out quietly: every job
  // may leave outputs, few do, and only someone asking for them hears that there are none.
  private async pack(run: HostRun, paths: string[]): Promise<string | undefined> {
    const r = await this.d.host.run(["/bin/sh", "-c", PACK, "sh", `${run.job}/src`, ...paths], { stdout: { file: run.f.outputs, max: OUTPUTS_MAX }, timeoutMs: 30 * 60_000 });
    const none = "code" in r.exit && r.exit.code === 3;
    if (r.over || none || !r.ok) rmSync(run.f.outputs, { force: true });
    if (r.over) return say("bounds.outputs-too-big", { max: sizeText(OUTPUTS_MAX) });
    if (none) return undefined;
    if (!r.ok) return say("job.cant-pack-outputs", { why: whyOf(r) });
    try {
      if (statSync(run.f.outputs).size === 0) rmSync(run.f.outputs, { force: true });
    } catch {}
    return undefined;
  }

  // No host job runs: every host-work process ends, strays that left their group included, and its home is
  // emptied. With the helper out of reach nothing of host work can be running, so there is nothing to do.
  private clean(): Promise<void> {
    this.idle = this.idle
      .then(async () => {
        if (this.runs.size) return;
        const s = await this.d.host.state();
        if (!s.ok) return;
        await this.d.host.run(["/bin/kill", "-9", "-1"], { timeoutMs: 30_000 });
        await this.d.host.run(["/bin/sh", "-c", EMPTY]);
      })
      .catch(() => {});
    return this.idle;
  }
}

const helperExit = (e: Exit) => "code" in e && e.code >= UNREACHABLE && e.code <= BROKEN;

// Why a step through the helper failed, in words: the helper's own refusal, or the step's stderr.
export function whyOf(r: { exit: Exit; stderr: string }): string {
  const code = "code" in r.exit ? r.exit.code : -1;
  if (code === UNREACHABLE) return say("hostwork.unreachable");
  const m = /taskbox-host: error (\S+) ?(.*)$/m.exec(r.stderr);
  if (code === REFUSED) return m ? refusalText(m[1]!, m[2] ?? "").why : say("hostwork.bug", { code: "refused" });
  if (code === BROKEN) return say("hostwork.bug", { code: String(BROKEN) });
  return r.stderr.trim().slice(0, 200) || exitText(r.exit);
}
