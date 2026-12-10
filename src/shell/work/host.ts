// The host executor: host jobs, run on the box itself as taskbox's account, and whole-Mac workspaces, which hold
// the Mac for its separate whole-Mac account and run nothing here. The
// code at a commit goes to a work folder, the command runs there with its logs streamed, and the outputs come back as one archive. The command's own exit is the result; a launch
// that fails or is refused is Failed with a reason, never Done.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import type { Executor, ExecutorCtx, WorkEffect } from "../effects.ts";
import { type WorkDeps, keepLease, secretsProblem, varsOf } from "./deps.ts";
import { appendLog, dropWork, ERR, NOTE, type Folder, folderIn, hostFolders, packOutputs, unpack } from "./folder.ts";
import { exportsOf, launchArgv, STARTED } from "./launch.ts";
import { orderOf, sourceIn, sourceText } from "./order.ts";
import { type Child, exitText } from "./proc.ts";
import { Steps } from "./progress.ts";
import { say } from "../../copy/copy.ts";

// A host job that declares no memory may use up to 24 GB before it is ended.
export const HOST_DEFAULT_LIMIT_GB = 24;
export const MEMORY_EVERY_MS = 15_000;
const LOGIN_SHELL = ["/bin/zsh", "-l", "-c"];
const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

interface HostRun {
  id: string;
  ctx: ExecutorCtx;
  f: Folder;
  child?: Child;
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
  constructor(private d: WorkDeps) {}

  takes(e: WorkEffect, ctx: ExecutorCtx): boolean {
    return (e.do === "start-item" || e.do === "clean-up") && ctx.item(e.id)?.kind === "host";
  }

  handle(e: WorkEffect, ctx: ExecutorCtx): Promise<void> {
    if (e.do === "start-item") return this.start(e.id, ctx);
    if (e.do === "clean-up") return this.cleanUp(e.id, ctx);
    return Promise.resolve();
  }

  // After a restart nothing here follows the old commands, so none is alive; recovery has ended them.
  async alive(): Promise<string[]> {
    await this.recover();
    return [...this.runs.values()].filter((r) => r.live).map((r) => r.id);
  }

  // The process is ending: every command still running is killed with its group, and none of it is reported.
  async halt(): Promise<void> {
    const live = [...this.runs.values()].filter((r) => r.child && !r.ended);
    for (const r of live) {
      r.cleaning = true;
      r.child!.kill("KILL");
    }
    await Promise.race([Promise.all(live.map((r) => r.child!.exited)), this.d.procs.sleep(5_000)]);
    for (const r of live) this.forget(r.id);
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
    if (!run.ctx.item(run.id)?.private) run.ctx.log(`${run.id}: ${line}`);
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
    // Whole-Mac work is the person's, in its own account (setup's whole-mac step): nothing runs in taskbox's.
    if (it.wholeMac && o.command.length) return this.failed(run, say("whole.no-command-here", { id }));
    const no = await this.d.guard.room(id, { kind: "host", memoryGB: it.memoryGB });
    if (no) {
      ctx.log(say("job.no-room-yet", { id, why: no }));
      this.runs.delete(id);
      ctx.report({ type: "item-no-room", id });
      return;
    }
    try {
      const bad = hostFolders(run.f.dir);
      if (bad) return this.failed(run, bad);
      run.steps = new Steps(id, ctx, this.d.procs, (l) => appendLog(run.f, l, NOTE));
      if (o.source) {
        run.steps.setup(say("job.step-unpack"));
        const a = await sourceIn(ctx.dir(id), o.source);
        if (typeof a === "string") return this.failed(run, a);
        const why = await unpack(this.d.procs, a.file, run.f.src);
        if (why) return this.failed(run, why);
        this.note(run, sourceText(o.source));
      }
      if (run.cleaning) return;
      if (!o.command.length) {
        run.live = true;
        run.steps.ready();
        return this.up(run, o.maxMinutes);
      }
      const me = userInfo();
      let started = false;
      // Each job runs in its own src/ with its own TMPDIR, so host jobs that run at once can't clash there.
      const child = this.d.procs.start({
        argv: launchArgv(LOGIN_SHELL, o.command),
        env: { HOME: me.homedir, USER: me.username, LOGNAME: me.username, SHELL: "/bin/zsh", TMPDIR: run.f.tmp, ...SYS_ENV },
        cwd: run.f.src,
        stdin: exportsOf(varsOf(this.d, it, o, run.f.src)),
        group: true,
        onLine: (l, from) => {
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
      this.remember(run, child.pid);
      void child.exited.then((exit) => {
        run.live = false;
        run.ended = true;
        for (const s of run.stops.splice(0)) s();
        this.forget(id);
        if (run.cleaning) return;
        if (!started) return this.failed(run, say("job.didnt-start", { exit: exitText(exit) }));
        // Ended by a signal taskbox didn't send (the person, macOS's memory killer): lost, never Done.
        run.steps?.finish("code" in exit && exit.code === 0);
        if ("signal" in exit) {
          this.note(run, say("job.outside-signal", { exit: exitText(exit) }));
          return ctx.report({ type: "item-lost", id, reason: "process" });
        }
        this.note(run, `finished: ${exitText(exit)}`);
        ctx.report({ type: "item-finished", id, result: exitText(exit) });
      });
    } finally {
      this.d.guard.release(id);
    }
  }

  private up(run: HostRun, maxMinutes?: number, limitGB?: number): void {
    run.ctx.report({ type: "item-up", id: run.id });
    run.stops.push(keepLease(this.d, run.ctx, run.id, maxMinutes));
    if (limitGB && run.child) run.stops.push(this.d.procs.every(MEMORY_EVERY_MS, () => void this.watchMemory(run, limitGB)));
  }

  // Over its declared memory, a host job ends (W10, reason memory); with none declared, at 24 GB.
  private async watchMemory(run: HostRun, limitGB: number): Promise<void> {
    if (!run.child || !run.live || run.cleaning) return;
    const r = await this.d.procs.run({ argv: ["/bin/ps", "-axo", "pgid=,rss="], env: SYS_ENV, timeoutMs: 10_000 });
    if (!r.ok) return;
    let kb = 0;
    for (const l of r.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(l);
      if (m && Number(m[1]) === run.child.pid) kb += Number(m[2]);
    }
    const gb = (kb * 1024) / 1e9;
    if (gb <= limitGB || run.cleaning) return;
    this.note(run, say("job.over-memory", { used: gb.toFixed(1), limit: limitGB }));
    for (const s of run.stops.splice(0)) s();
    run.ctx.report({ type: "item-over-limit", id: run.id, reason: "memory" });
  }

  // Ending: the command stops (TERM, then KILL after 10 s), the outputs are packed, and the code and tmp/ go.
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
    if (typeof o !== "string" && o.outputs?.length && existsSync(run.f.src)) {
      const why = await packOutputs(this.d.procs, run.f, o.outputs);
      if (why) this.note(run, why);
    }
    dropWork(run.f);
    this.runs.delete(id);
    ctx.report({ type: "cleaned-up", id });
  }

  // A host job outlives a crashed agent in its own process group, but nothing follows it any more. Recovery
  // ends it, so the engine's "interrupted" is true. The pid is checked against its start time first.
  private get pids() {
    return join(this.d.state, "host-pids");
  }
  private remember(run: HostRun, pid: number): void {
    void this.d.procs.run({ argv: ["/bin/ps", "-o", "lstart=", "-p", String(pid)], env: SYS_ENV, timeoutMs: 5_000 }).then((r) => {
      if (!r.ok || run.ended) return;
      mkdirSync(this.pids, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.pids, `${run.id}.json`), JSON.stringify({ pid, lstart: r.stdout.trim() }), { mode: 0o600 });
    });
  }
  private forget(id: string): void {
    rmSync(join(this.pids, `${id}.json`), { force: true });
  }

  async recover(): Promise<void> {
    if (!existsSync(this.pids)) return;
    for (const name of readdirSync(this.pids)) {
      const id = name.replace(/\.json$/, "");
      if (this.runs.has(id)) continue;
      try {
        const { pid, lstart } = JSON.parse(readFileSync(join(this.pids, name), "utf8")) as { pid: number; lstart: string };
        const r = await this.d.procs.run({ argv: ["/bin/ps", "-o", "lstart=", "-p", String(pid)], env: SYS_ENV, timeoutMs: 5_000 });
        if (r.ok && r.stdout.trim() === lstart && Number.isInteger(pid) && pid > 1) await this.d.procs.run({ argv: ["/bin/kill", "-s", "KILL", "--", `-${pid}`], env: SYS_ENV, timeoutMs: 5_000 });
      } catch {
        // An unreadable record: nothing to end.
      }
      rmSync(join(this.pids, name), { force: true });
    }
  }
}
