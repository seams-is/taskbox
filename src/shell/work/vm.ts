// The VM executor: Linux and macOS jobs and sandboxes, and warm runner VMs for GitHub, each in a fresh Tart
// clone behind Softnet, deleted when it ends. A job's code goes in and its outputs come out through tart exec,
// never the network. The command's own exit is the result; a VM that won't come up fails as vm, a launch
// that fails as prestart, and a runner that won't start as runner.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Facts, type ItemSpec, SERVICE_START_MS, START_MS, VM_MEMORY_MIN_GB } from "../../engine/index.ts";
import { say } from "../../copy/copy.ts";
import { OUTPUTS_MAX, sizeText, TIDY_EVERY_MS } from "../limits.ts";
import type { Executor, ExecutorCtx, VmSeen, WorkEffect } from "../effects.ts";
import { type WorkDeps, keepLease, secretsProblem, varsOf } from "./deps.ts";
import { appendLog, closeLog, type Folder, folderIn, freshFolder, NOTE } from "./folder.ts";
import { Guard, OWN_VM } from "./guard.ts";
import { exportsOf, launchArgv, STARTED } from "./launch.ts";
import { oldImage, orderOf, sourceIn, sourceText } from "./order.ts";
import { type Child, exitText, Kept } from "./proc.ts";
import { cryptOverFolder, mountArgv, RCLONE_BASE } from "../storage/rclone.ts";
import { progressText, type PullProgress, Pulls } from "./pull.ts";
import { Steps } from "./progress.ts";
import { Services } from "./serve.ts";
import { PUBLIC_DNS, type TartVm } from "./tart.ts";
import { DISK_VM_GB } from "../host.ts";
import { WORKER_BYTES_MAX, WORKER_EVERY_MS, WORKER_GREP, WORKER_READ, WorkerLog } from "./worker-log.ts";

type Os = "macos" | "linux";

// Cirrus Labs' images: user admin, password admin, SSH on (guest.ts). Sealing turns SSH off and gives admin
// a password nobody keeps, so even with Softnet's block nothing could log in, and points DNS at a public
// resolver: Softnet blocks the box's (tart.ts netArgs), which DHCP hands out.
type SealStep = { argv: string[]; stdin?: string; alsoOk?: number[]; what?: string };
// Every network service's DNS servers, set by hand, which macOS prefers to DHCP's.
// not copy: a script run in the VM
export const MACOS_DNS = '/usr/sbin/networksetup -listallnetworkservices | /usr/bin/tail -n +2 | /usr/bin/sed "s/^\\*//" | while IFS= read -r s; do /usr/sbin/networksetup -setdnsservers "$s" "$@" || exit 1; done';
// systemd-resolved's own servers for every name (Ubuntu's); else a plain resolv.conf.
export const LINUX_DNS = [
  "set -e",
  "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
  "if [ -d /run/systemd/resolve ]; then",
  "  mkdir -p /etc/systemd/resolved.conf.d",
  '  printf "[Resolve]\\nDNS=%s\\nDomains=~.\\n" "$*" > /etc/systemd/resolved.conf.d/taskbox.conf',
  "  systemctl restart systemd-resolved", // not copy: a script
  "else",
  "  rm -f /etc/resolv.conf",
  '  for s; do echo "nameserver $s"; done > /etc/resolv.conf', // not copy: a script
  "fi",
].join("\n");
const dnsStep = (script: string): SealStep => ({ argv: ["/usr/bin/sudo", "-n", "/bin/sh", "-c", script, "sh", ...PUBLIC_DNS], what: say("vm.dns", { servers: PUBLIC_DNS.join(", ") }) });
export const GUEST: Record<Os, { home: string; login: string[]; seal: (pw: string) => SealStep[] }> = {
  macos: {
    home: "/Users/admin",
    login: ["/bin/zsh", "-l", "-c"],
    seal: (pw) => [
      { argv: ["/usr/bin/sudo", "-n", "/bin/launchctl", "disable", "system/com.openssh.sshd"] },
      { argv: ["/usr/bin/sudo", "-n", "/bin/launchctl", "bootout", "system/com.openssh.sshd"], alsoOk: [3] },
      { argv: ["/usr/bin/sudo", "-n", "/usr/bin/dscl", ".", "-passwd", "/Users/admin", "admin", pw] },
      dnsStep(MACOS_DNS),
    ],
  },
  linux: {
    home: "/home/admin",
    login: ["/bin/bash", "-l", "-c"],
    seal: (pw) => [
      { argv: ["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "mask", "--now", "ssh.socket", "ssh.service"] },
      { argv: ["/usr/bin/sudo", "-n", "/usr/sbin/chpasswd"], stdin: `admin:${pw}\n` },
      dnsStep(LINUX_DNS),
    ],
  },
};

// GitHub, for warm runner VMs. The shell owns the App and its tokens; this executor only asks.
export interface RunnerHub {
  image(kind: Os): string;
  memoryGB(kind: Os): number;
  tarball(kind: Os): string; // the pinned actions runner, already on this Mac
  // A one-job runner for this VM. A box set to take no secrets registers under its own label.
  jit(vm: string, kind: Os, noSecrets: boolean): Promise<{ encoded: string; runnerId: number }>;
  deleteRunner(runnerId: number): Promise<boolean>;
  // Whether GitHub has let the runner go (deleted, or offline): GitHub has ended its job. undefined: it couldn't say.
  runnerGone?(runnerId: number): Promise<boolean | undefined>;
  // A warm VM ended without a job (it failed to boot, register or run): the hub waits before asking again.
  warmEnded?(kind: Os): void;
}

// The most a GitHub job holds its VM: GitHub's own limit for a job on its hosted runners. Past it the lease is no
// longer renewed and the engine ends the job as timed out (W10), whatever the guest does.
export const GITHUB_MAX_MINUTES = 6 * 60;
// GitHub is asked this often whether a running job's runner is still its; two answers in a row that it's gone end the job.
export const RUNNER_POLL_MS = 60_000;
export const GUEST_UP_TRIES = 90;
// A clone from an image already on this Mac: a copy-on-write copy, seconds. Downloads are pull.ts's, untimed.
export const CLONE_MS = 15 * 60_000;
// A download's progress reaches the engine (and every Mac's status) at most this often, and the job's log at
// each 5% or, moving slower, every NOTE_MS.
export const PROGRESS_MS = 15_000;
export const NOTE_MS = 30_000;
// Stopped clones nothing owns are looked for this often (a tart list costs about a second), not every turn.
export const CLONES_EVERY_MS = 60_000;
// A VM's CPUs when its order names none.
export const VM_CPUS = 4;

export interface VmRun {
  vm: string;
  ctx: ExecutorCtx;
  kind: Os;
  id?: string; // the item, once there is one (a warm VM gets one when GitHub gives it a job)
  service?: string; // or the service it holds (serve.ts)
  tunnel?: Child; // a service's way out, beside its server (cmd)
  f?: Folder;
  pulling?: () => void; // waiting for its image's download (pull.ts): stopping the VM stops the waiting
  download?: PullProgress; // its image's download, while it waits for it
  shown?: { at: number; noted: number; percent: number }; // the download's progress last told: status, log
  clone?: Child; // its image's clone, while it runs: stopping the VM ends it
  boot?: Child;
  cmd?: Child;
  booted: boolean;
  ended: boolean; // the VM's process exited
  cleaning: boolean;
  starting?: Promise<void>;
  stops: (() => void)[];
  runnerId?: number;
  dirs?: string[]; // folders shared into the VM as it boots (tart run --dir): a job's buckets
  mounts?: Child[]; // each bucket's rclone mount in the VM
  result?: string; // a runner's job result
  gone?: boolean; // a warm VM already ended and reported
  refused?: boolean; // GitHub gave it a job this box doesn't take: the VM goes, no item
  steps?: Steps; // a job's checklist (progress.ts), taskbox's own setup steps first
  worker?: WorkerLog; // a GitHub job's steps, from its runner's log (worker-log.ts)
  reading?: Promise<void>; // a read of that log, one at a time
  lastRead?: Promise<void>; // the read after the job's result, which cleanup waits for
}

export const warmName = () => `tb-warm-${randomBytes(4).toString("hex")}`;

export class VmExecutor implements Executor {
  readonly name = "tart";
  readonly handles = ["start-item", "clean-up", "start-service", "close-service", "stop-vm", "force-stop", "start-warm", "delete-stale-runners"] as const;
  // By VM name. serve.ts shares it, and this file's boot, stop and note, for services.
  readonly runs = new Map<string, VmRun>();
  private told = new Set<string>();
  private services: Services;
  readonly pulls: Pulls;
  constructor(
    private d: WorkDeps,
    private hub?: RunnerHub,
  ) {
    this.services = new Services(this, d);
    this.pulls = new Pulls(d.tart, d.procs, () => d.freeBytes?.());
  }

  takes(e: WorkEffect, ctx: ExecutorCtx): boolean {
    if (e.do === "start-item" || e.do === "clean-up") return ctx.item(e.id)?.kind !== "host";
    return true;
  }

  handle(e: WorkEffect, ctx: ExecutorCtx): Promise<void> {
    switch (e.do) {
      case "start-item":
        return e.vm ? this.startItem(e.id, e.vm, ctx) : Promise.resolve(ctx.report({ type: "item-start-failed", id: e.id, reason: "prestart" }));
      case "clean-up":
        return this.cleanUp(e.id, ctx);
      case "start-service":
        return this.services.start(e.id, e.vm, ctx);
      case "close-service":
        return this.services.close(e.id, ctx);
      case "stop-vm":
        return this.stop(e.vm, e.why, ctx);
      case "force-stop":
        return this.forceStop(e.vm);
      case "start-warm":
        return this.startWarm(e.vm, e.kind, ctx);
      case "delete-stale-runners":
        return this.deleteStaleRunners(ctx);
    }
    return Promise.resolve();
  }

  // After a restart nothing here follows the old VMs, so none is alive: the engine fails their items as
  // interrupted and its sweep stops the VMs.
  async alive(): Promise<string[]> {
    return [...this.runs.values()].filter((r) => r.booted && !r.ended).flatMap((r) => [...[r.id ?? r.service].filter((x): x is string => !!x), r.vm]);
  }

  // The process is ending: every VM of this agent's is killed and deleted, and none of it is reported.
  async halt(): Promise<void> {
    this.pulls.halt();
    const runs = [...this.runs.values()];
    for (const r of runs) {
      r.cleaning = true;
      r.pulling?.();
      for (const s of r.stops.splice(0)) s();
    }
    await Promise.race([Promise.all(runs.map((r) => this.forceStop(r.vm).catch(() => {}))), this.d.procs.sleep(20_000)]);
  }

  // Each turn: every running Tart VM, by its real process, the person's own and leaked ones included. A
  // taskbox clone that is stopped and that nothing here is starting holds only disk, and goes.
  private sweptAt?: number;
  async observe(ctx: ExecutorCtx): Promise<Partial<Pick<Facts, "vms">>> {
    const r = await this.d.guard.seen();
    for (const v of r.vms ?? []) {
      const key = `${v.name}:${v.pid}`;
      if (this.told.has(key) || this.runs.has(v.name)) continue;
      this.told.add(key);
      ctx.log(say(v.taskbox ? "vm.unowned" : "vm.outside", { vm: v.name }));
    }
    // A stopped clone nothing owns holds only disk: looked for once a minute, not every turn.
    if (this.sweptAt === undefined || r.at - this.sweptAt >= CLONES_EVERY_MS) {
      this.sweptAt = r.at;
      const all = (await this.d.tart.list()) ?? [];
      for (const v of all) {
        if (v.Source !== "local" || v.Running || !OWN_VM.test(v.Name) || this.runs.has(v.Name)) continue;
        ctx.log(say("vm.deleting-clone", { vm: v.Name }));
        await this.d.tart.delete(v.Name);
      }
      await this.tidy(all, r.at, ctx);
    }
    return Guard.facts(r);
  }

  // Old copies of taskbox's own images (oldImage) hold disk that nothing here needs: deleted once a day, and
  // each minute while free space is under what VM work needs, but never while an image downloads or a clone
  // runs. A person's own images are theirs, and stay.
  private tidiedAt?: number;
  private async tidy(all: TartVm[], now: number, ctx: ExecutorCtx): Promise<void> {
    const low = (this.d.freeBytes?.() ?? Infinity) < DISK_VM_GB * 1e9;
    if (!low && this.tidiedAt !== undefined && now - this.tidiedAt < TIDY_EVERY_MS) return;
    if (this.pulls.pulling || [...this.runs.values()].some((r) => r.pulling || r.clone)) return;
    this.tidiedAt = now;
    for (const v of all) {
      if (v.Source?.toLowerCase() !== "oci" || !oldImage(v.Name)) continue;
      ctx.log(say("bounds.image-pruned", { image: v.Name }));
      await this.d.tart.delete(v.Name);
    }
  }

  // Every VM of taskbox's: those this agent is downloading for, cloning, starting, running or stopping, then the rest Tart
  // lists or that run (a leaked one, a stopped clone). Nobody else's.
  async vms(): Promise<VmSeen[]> {
    const seen = new Map<string, VmSeen>();
    for (const r of this.runs.values()) {
      const pid = (r.clone ?? r.boot)?.pid;
      seen.set(r.vm, { name: r.vm, state: r.cleaning ? "stopping" : r.ended ? "stopped" : r.pulling ? "downloading" : r.clone ? "cloning" : r.booted ? "running" : "starting", ...(r.pulling && r.download ? { progress: progressText(r.download) } : {}), ...(pid ? { pid } : {}) });
    }
    for (const v of (await this.d.guard.vms()) ?? []) if (v.taskbox && !seen.has(v.name)) seen.set(v.name, { name: v.name, state: "running", pid: v.pid });
    for (const v of (await this.d.tart.list()) ?? []) if (v.Source === "local" && OWN_VM.test(v.Name) && !seen.has(v.Name)) seen.set(v.Name, { name: v.Name, state: v.Running ? "running" : "stopped" });
    return [...seen.values()];
  }

  private byId = (id: string) => [...this.runs.values()].find((r) => r.id === id);

  // A private item's notes (its commit, its image, what failed) go to its own log only, never the Mac's.
  private isPrivate = (run: VmRun) => !!(run.id && run.ctx.item(run.id)?.private);
  note(run: VmRun, line: string): void {
    if (!this.isPrivate(run)) run.ctx.log(`${run.id ?? run.service ?? run.vm}: ${line}`);
    if (run.f) appendLog(run.f, `taskbox: ${line}`);
  }

  // why becomes the item's reason, so the Mac that sent it reads what happened, never a bare "vm".
  private failed(run: VmRun, reason: "prestart" | "vm" | "runner", why: string): void {
    this.note(run, why);
    run.steps?.finish(false);
    if (run.id) run.ctx.report({ type: "item-start-failed", id: run.id, reason, why: why || reason });
  }

  // --- Items: jobs and sandboxes ---

  private startItem(id: string, vm: string, ctx: ExecutorCtx): Promise<void> {
    const it = ctx.item(id);
    const run: VmRun = { vm, ctx, kind: it?.kind === "linux" ? "linux" : "macos", id, f: folderIn(ctx.dir(id)), booted: false, ended: false, cleaning: false, stops: [] };
    this.runs.set(vm, run);
    run.starting = this.beginItem(run).catch((e) => this.failed(run, "vm", say("job.cant-start", { why: (e as Error).message })));
    return run.starting;
  }

  private async beginItem(run: VmRun): Promise<void> {
    const { ctx } = run;
    const id = run.id!;
    const it = ctx.item(id);
    if (!it || it.kind === "host" || it.vm !== run.vm) return this.failed(run, "prestart", say("vm.not-here"));
    const o = orderOf(ctx.payload(id), true);
    if (typeof o === "string") return this.failed(run, "prestart", o);
    const bad = secretsProblem(this.d, it, o) ?? (!OWN_VM.test(run.vm) ? say("vm.bad-name") : undefined);
    if (bad) return this.failed(run, "prestart", bad);
    const no = await this.d.guard.room(run.vm, { kind: run.kind, memoryGB: it.memoryGB, vm: run.vm });
    if (no) {
      this.runs.delete(run.vm);
      ctx.report({ type: "item-no-room", id, why: no });
      return;
    }
    try {
      run.f = freshFolder(run.f!.dir);
      run.steps = new Steps(id, ctx, this.d.procs, (l) => appendLog(run.f!, l, NOTE));
      const shares = await this.shares(run, o.mounts ?? {}, it.from);
      if (typeof shares === "string") return this.failed(run, "prestart", shares);
      const why = await this.bootVm(run, o.image!, it.memoryGB, o.cpus);
      if (why) return this.failed(run, "vm", why);
      if (run.cleaning) return;
      const g = GUEST[run.kind];
      const work = `${g.home}/work`;
      for (const [name, key] of Object.entries(o.mounts ?? {})) {
        run.steps.setup(say("vm.step-mount", { name }));
        const bad = await this.mount(run, name, Buffer.from(key, "hex"));
        if (bad) return this.failed(run, "prestart", bad);
        if (run.cleaning) return;
      }
      if (o.source) {
        run.steps.setup(say("vm.step-send"));
        const a = await sourceIn(ctx.dir(id), o.source);
        if (typeof a === "string") return this.failed(run, "prestart", a);
        const r = await this.d.tart.execRun(run.vm, ["/bin/sh", "-c", 'mkdir -p "$1" && tar -xf - -C "$1"', "sh", work], 10 * 60_000, { stdin: { file: a.file } });
        if (!r.ok) return this.failed(run, "prestart", say("job.code-not-in", { why: r.stderr.trim().slice(0, 200) }));
        this.note(run, sourceText(o.source));
      }
      if (run.cleaning) return;
      if (!o.command.length) return run.steps.ready(), this.up(run, o.maxMinutes);
      const vars = varsOf(this.d, it, o, work);
      let started = false;
      run.cmd = this.d.tart.exec(run.vm, launchArgv(g.login, o.command), {
        stdin: exportsOf(vars),
        onLine: (l) => {
          if (!started && l === STARTED) {
            started = true;
            run.steps?.ready();
            return this.up(run, o.maxMinutes);
          }
          if (started && run.steps?.line(l)) return;
          appendLog(run.f!, l);
          this.d.onLine?.(id, l);
        },
      });
      void run.cmd.exited.then((exit) => {
        if (run.cleaning || run.ended) return;
        if (!started) return this.failed(run, "prestart", say("job.didnt-start", { exit: exitText(exit) }));
        for (const s of run.stops.splice(0)) s();
        run.steps?.finish("code" in exit && exit.code === 0);
        this.note(run, `finished: ${exitText(exit)}`);
        ctx.report({ type: "item-finished", id, result: exitText(exit) });
      });
    } finally {
      this.d.guard.release(run.vm);
    }
  }

  // A job's buckets: each one's ciphertext folder and the VM's rclone, shared read-only as the VM boots. Only
  // buckets the Mac that sent the job may read, while they are live and storage serves (StoreServer.mountable).
  private async shares(run: VmRun, mounts: Record<string, string>, from: string): Promise<string | undefined> {
    const names = Object.keys(mounts);
    if (!names.length) return undefined;
    const b = this.d.buckets;
    if (!b) return say("vm.no-bucket", { name: names[0]!, mac: say("words.this-mac") });
    const folders: string[] = [];
    for (const n of names) {
      const f = b.folder(n, from);
      if ("why" in f) return f.why;
      folders.push(`tb-bucket-${n}:${f.folder}:ro`);
    }
    const rc = await b.rclone(run.kind);
    if ("why" in rc) return say("vm.no-rclone", { why: rc.why, name: names[0]! });
    const dirs = [`tb-rclone:${rc.dir}:ro`, ...folders];
    run.dirs = dirs;
    return undefined;
  }

  // One bucket, mounted read-only at ~/buckets/NAME: rclone's crypt over the shared ciphertext, NFS on macOS (no
  // kernel extension, no admin rights) and FUSE on Linux. Its key goes in on standard input, never on a command
  // line. Up once the mount answers, or why not.
  private async mount(run: VmRun, name: string, key: Buffer): Promise<string | undefined> {
    const t = this.d.tart;
    const g = GUEST[run.kind];
    const at = `${g.home}/buckets/${name}`;
    // macOS mounts a VM's shared folders by itself; Linux takes them as one virtiofs tag, mounted once.
    const shared = run.kind === "macos" ? "/Volumes/My Shared Files" : "/mnt/taskbox"; // not copy: paths in the VM
    if (run.kind === "linux") {
      // not copy: a script run in the VM
      const r = await t.execRun(run.vm, ["/bin/sh", "-c", 'mountpoint -q "$1" || { sudo -n mkdir -p "$1" && sudo -n mount -t virtiofs com.apple.virtio-fs.automount "$1"; }', "sh", shared], 30_000);
      if (!r.ok) return say("vm.cant-mount", { name, said: r.stderr.trim().slice(0, 200) || exitText(r.exit) });
    }
    const env = { ...RCLONE_BASE, ...cryptOverFolder("b", `${shared}/tb-bucket-${name}`, key) };
    const said = new Kept(4_000);
    const child = t.exec(run.vm, ["/bin/sh", "-c", 'mkdir -p "$1" && eval "$(cat)" && shift && exec "$@"', "sh", at, ...mountArgv(run.kind, `${shared}/tb-rclone/rclone`, "b", at)], {
      stdin: exportsOf(env),
      onLine: (l) => said.push(l),
    });
    (run.mounts ??= []).push(child);
    // not copy: a script run in the VM
    const check = run.kind === "macos" ? '/sbin/mount | /usr/bin/grep -qF " on $1 ("' : 'mountpoint -q "$1"';
    for (let i = 0; i < 30 && !run.cleaning; i++) {
      const r = await t.execRun(run.vm, ["/bin/sh", "-c", check, "sh", at], 15_000);
      if (r.ok) return undefined;
      await this.d.procs.sleep(1_000);
    }
    child.kill("KILL");
    return say("vm.cant-mount", { name, said: said.text().split("\n").slice(-2).join(" / ") || say("words.said-nothing") });
  }

  private up(run: VmRun, maxMinutes?: number): void {
    run.ctx.report({ type: "item-up", id: run.id! });
    run.stops.push(keepLease(this.d, run.ctx, run.id!, maxMinutes));
  }

  // Download (shared, untimed), clone, size, boot, wait for the guest's agent, seal. undefined when the VM is up.
  async bootVm(run: VmRun, image: string, memoryGB: number, cpus?: number): Promise<string | undefined> {
    const t = this.d.tart;
    if (run.cleaning) return undefined;
    const what = say(run.kind === "linux" ? "vm.linux-image" : "vm.macos-image");
    const w = this.pulls.get(image, (p) => this.progress(run, what, p));
    run.pulling = w.leave;
    const pulled = await w.done;
    run.pulling = undefined;
    run.download = undefined;
    if (run.cleaning) return undefined;
    if (pulled === null) return say("vm.stopped-downloading");
    if (typeof pulled === "object") return pulled.full;
    if (pulled) return say("vm.download-failed", { what, image, why: pulled });
    // Its image is here: a service's 5 minutes to go live count from now, as its VM starts.
    if (run.shown) this.beat(run, say("vm.starting"), run.service ? SERVICE_START_MS : START_MS);
    run.steps?.setup(say("vm.step-make"));
    const said: string[] = [];
    const clone = t.cloning(image, run.vm, (l) => said.push(l));
    run.clone = clone;
    const late = this.d.procs.after(CLONE_MS, () => clone.kill("KILL"));
    const exit = await clone.exited;
    late();
    run.clone = undefined;
    if (run.cleaning) return undefined;
    if (!("code" in exit && exit.code === 0)) return say("vm.clone-failed", { what, image, exit: exitText(exit), said: said.join(" / ").trim().slice(-300) || say("words.said-nothing") });
    // Always sized here, never left at whatever the image says: memory as the engine reserved it, and CPUs as
    // asked (VM_CPUS by default), never more than the Mac's cores less two.
    const cores = this.d.cores ? Math.max(1, this.d.cores - 2) : Infinity;
    const s = await t.set(run.vm, Math.round(Math.max(VM_MEMORY_MIN_GB, memoryGB) * 1024), Math.min(cpus ?? VM_CPUS, cores));
    if (!s.ok) return say("vm.cant-size", { why: s.stderr.trim().slice(0, 200) });
    if (run.cleaning) return undefined;
    run.steps?.setup(say("vm.step-start"));
    // A private item's Tart lines are its own: the Mac's log gets none of them.
    const boot = t.boot(run.vm, (l) => void (!this.isPrivate(run) && run.ctx.log(say("vm.tart-line", { vm: run.vm, line: l }))), run.dirs);
    run.boot = boot;
    run.booted = true;
    void boot.exited.then((exit) => {
      run.ended = true;
      if (run.cleaning) return;
      // The VM stopped by itself: its running item is lost, Failed at once and never Done.
      for (const s of run.stops.splice(0)) s();
      run.cmd?.kill("KILL");
      run.tunnel?.kill("KILL");
      this.note(run, say("vm.stopped-itself", { exit: exitText(exit) }));
      if (run.service) return this.services.lost(run, "vm");
      if (run.id && run.ctx.item(run.id)?.state === "running") run.ctx.report({ type: "item-lost", id: run.id, reason: "vm" });
      if (!run.id && this.runs.get(run.vm) === run) void this.endWarm(run);
    });
    for (let i = 0; i < GUEST_UP_TRIES && !run.cleaning; i++) {
      if (run.ended) return say("vm.stopped-booting");
      const r = await t.execRun(run.vm, ["/usr/bin/true"], 15_000);
      if (r.ok) break;
      if (i === GUEST_UP_TRIES - 1) return say("vm.guest-silent");
      await this.d.procs.sleep(2_000);
    }
    if (run.cleaning) return undefined;
    const pw = randomBytes(24).toString("base64url");
    for (const step of GUEST[run.kind].seal(pw)) {
      const r = await t.execRun(run.vm, step.argv, 30_000, step.stdin ? { stdin: step.stdin } : {});
      const code = "code" in r.exit ? r.exit.code : -1;
      if (!r.ok && !step.alsoOk?.includes(code)) return say("vm.cant-seal", { what: step.what ?? step.argv[2] ?? "", exit: exitText(r.exit) });
    }
    return undefined;
  }

  // A download's progress: in the job's log at each 5%, or every NOTE_MS while it moves slower; and as what the
  // item or service is doing (its row in status, on every Mac) at most every PROGRESS_MS. Each report renews its
  // start lease: a moving download never times out.
  private progress(run: VmRun, what: string, p: PullProgress): void {
    if (!run.download) run.steps?.setup(say("vm.step-download", { what }));
    run.download = p;
    const text = p.percent === undefined ? say("vm.downloading", { what }) : say("vm.downloading-at", { what, progress: progressText(p) });
    const now = this.d.procs.now();
    const percent = p.percent ?? 0;
    const last = run.shown ?? { at: -Infinity, noted: -Infinity, percent: -Infinity };
    const shown = { ...last };
    if (percent >= last.percent + 5 || (percent !== last.percent && now - last.noted >= NOTE_MS)) {
      this.note(run, text);
      Object.assign(shown, { noted: now, percent });
    }
    if ((run.id || run.service) && now - last.at >= PROGRESS_MS) {
      // A moving download's lease reaches past the stall limit, so only a stall (pull.ts) ends it.
      this.beat(run, text, START_MS);
      shown.at = now;
    }
    run.shown = shown;
  }

  private beat(run: VmRun, doing: string, ms: number): void {
    const until = this.d.procs.now() + ms;
    if (run.service) run.ctx.report({ type: "service-beat", id: run.service, until, doing });
    else if (run.id) run.ctx.report({ type: "item-beat", id: run.id, until, doing });
  }

  // Ending: outputs out, the command and the VM stopped, the VM deleted, the runner deleted.
  private async cleanUp(id: string, ctx: ExecutorCtx): Promise<void> {
    const run = this.byId(id);
    if (!run) {
      // Not started by this agent: whatever VM the engine gave it goes.
      const vm = ctx.item(id)?.vm;
      if (vm && OWN_VM.test(vm)) {
        await this.d.tart.stop(vm);
        await this.remove(vm, ctx);
      }
      ctx.report({ type: "cleaned-up", id });
      return;
    }
    run.ctx = ctx;
    run.cleaning = true;
    for (const s of run.stops.splice(0)) s();
    await run.lastRead;
    run.steps?.stop();
    run.pulling?.();
    run.clone?.kill("KILL");
    await run.starting;
    const o = orderOf(ctx.payload(id), true);
    if (typeof o !== "string" && o.outputs?.length && run.booted && !run.ended && run.f) await this.fetchOutputs(run, o.outputs);
    run.cmd?.kill("KILL");
    for (const m of run.mounts ?? []) m.kill("KILL");
    await this.stopVm(run);
    ctx.report({ type: "cleaned-up", id });
  }

  private async fetchOutputs(run: VmRun, paths: string[]): Promise<void> {
    // Only the paths the job made go into the archive; the rest are left out quietly (folder.ts packOutputs).
    const script = [
      'cd "$1" || exit 1',
      "shift",
      "n=$#",
      // not copy: a script run in the VM
      'while [ "$n" -gt 0 ]; do p=$1; shift; if [ -e "$p" ]; then set -- "$@" "$p"; fi; n=$((n - 1)); done',
      '[ "$#" -gt 0 ] || exit 0',
      'exec tar -cf - -- "$@"', // not copy: a script
    ].join("\n");
    const r = await this.d.tart.execRun(run.vm, ["/bin/sh", "-c", script, "sh", `${GUEST[run.kind].home}/work`, ...paths], 30 * 60_000, { stdout: { file: run.f!.outputs, max: OUTPUTS_MAX } });
    if (r.over) {
      rmSync(run.f!.outputs, { force: true });
      return this.note(run, say("bounds.outputs-too-big", { max: sizeText(OUTPUTS_MAX) }));
    }
    if (r.stderr.trim()) this.note(run, r.stderr.trim().slice(0, 500));
    if (!r.ok) this.note(run, say("vm.outputs-partial", { exit: exitText(r.exit) }));
    if (existsSync(run.f!.outputs) && statSync(run.f!.outputs).size === 0) rmSync(run.f!.outputs);
  }

  async stopVm(run: VmRun): Promise<void> {
    if (run.runnerId !== undefined && this.hub) {
      await this.hub.deleteRunner(run.runnerId).then((ok) => ok && this.dropRunner(run.vm), () => {});
    }
    if (run.booted && !run.ended) {
      const r = await this.d.tart.stop(run.vm);
      if (!r.ok) run.boot?.kill("KILL");
      await run.boot?.exited;
    }
    await this.remove(run.vm, run.ctx);
    this.runs.delete(run.vm);
    if (run.f) closeLog(run.f);
  }

  async remove(vm: string, ctx: ExecutorCtx): Promise<void> {
    const r = await this.d.tart.delete(vm);
    if (r.ok) ctx.log(`${vm}: deleted`);
    else if (!/does not exist|not found/i.test(r.stderr)) ctx.log(say("vm.tart-delete", { vm, why: r.stderr.trim().slice(0, 200) }));
  }

  // --- Warm runner VMs for GitHub ---

  private startWarm(vm: string, kind: Os, ctx: ExecutorCtx): Promise<void> {
    const run: VmRun = { vm, ctx, kind, booted: false, ended: false, cleaning: false, stops: [] };
    this.runs.set(vm, run);
    run.starting = this.beginWarm(run).catch((e) => {
      ctx.log(say("vm.warm-didnt-start", { vm, why: (e as Error).message }));
      return this.endWarm(run);
    });
    return run.starting;
  }

  private async beginWarm(run: VmRun): Promise<void> {
    const hub = this.hub;
    if (!hub) {
      run.ctx.log(say("vm.no-github", { vm: run.vm }));
      return this.endWarm(run);
    }
    const no = !OWN_VM.test(run.vm) ? say("vm.name-not-ours") : await this.d.guard.room(run.vm, { kind: run.kind, memoryGB: hub.memoryGB(run.kind), vm: run.vm });
    if (no) {
      run.ctx.log(say("vm.no-room-warm", { vm: run.vm, why: no }));
      return this.endWarm(run);
    }
    try {
      const why = await this.bootVm(run, hub.image(run.kind), hub.memoryGB(run.kind));
      if (why || run.cleaning) {
        if (why) run.ctx.log(`${run.vm}: ${why}`);
        return this.endWarm(run);
      }
      const home = GUEST[run.kind].home;
      const put = await this.d.tart.execRun(run.vm, ["/bin/sh", "-c", 'mkdir -p "$1" && tar -xzf - -C "$1"', "sh", `${home}/runner`], 10 * 60_000, { stdin: { file: hub.tarball(run.kind) } });
      if (!put.ok) {
        run.ctx.log(say("vm.runner-not-in", { vm: run.vm, why: put.stderr.trim().slice(0, 200) }));
        return this.endWarm(run);
      }
      const jit = await hub.jit(run.vm, run.kind, this.d.noSecrets());
      run.runnerId = jit.runnerId;
      this.keepRunner(run.vm, jit.runnerId);
      if (run.cleaning) return this.endWarm(run);
      // The runner's config goes in on stdin, never as an argument. GitHub gives it one job at most.
      run.cmd = this.d.tart.exec(run.vm, [...GUEST[run.kind].login, 'IFS= read -r c && cd "$HOME/runner" && exec ./run.sh --jitconfig "$c"'], {
        stdin: `${jit.encoded}\n`,
        onLine: (l) => this.runnerLine(run, l),
      });
      void run.cmd.exited.then((exit) => {
        if (run.cleaning || run.ended) return;
        if (!run.id) {
          run.ctx.log(say("vm.runner-no-job", { vm: run.vm, exit: exitText(exit) }));
          return void this.endWarm(run);
        }
        // It took a job and ended with no result line: the job is lost, Failed at once.
        for (const s of run.stops.splice(0)) s();
        if (run.result) return;
        this.note(run, say("vm.runner-no-result", { exit: exitText(exit) }));
        if (run.ctx.item(run.id)?.state === "running") run.ctx.report({ type: "item-lost", id: run.id, reason: "runner" });
      });
    } finally {
      this.d.guard.release(run.vm);
    }
  }

  private runnerLine(run: VmRun, l: string): void {
    if (run.id) {
      appendLog(run.f!, l);
      this.d.onLine?.(run.id, l);
    }
    if (!run.id && /Running job:/.test(l)) {
      const id = `gh-${run.vm.replace(/^tb-/, "")}`;
      run.id = id;
      run.f = freshFolder(run.ctx.dir(id));
      appendLog(run.f, l);
      const item: ItemSpec = { id, kind: run.kind, shape: "job", memoryGB: this.hub!.memoryGB(run.kind), github: true };
      if (!this.d.noSecrets()) return this.took(run, item, false);
      // A box that takes no secrets reads what GitHub gave the job before it counts as taken. Unreadable counts
      // as secrets: the job is stopped rather than run on a guess.
      void this.jobSecrets(run).then((s) => {
        if (s !== false) this.note(run, say(s ? "vm.github-secrets" : "vm.github-secrets-unread"));
        this.took(run, item, s !== false);
      });
      return;
    }
    const r = run.id && !run.refused ? runnerResult(l) : undefined;
    if (r && !run.result) {
      run.result = r;
      for (const s of run.stops.splice(0)) s();
      run.ctx.report({ type: "item-finished", id: run.id!, result: r });
      // The steps' last lines are in the log by now: one more read, then the checklist goes as it ends.
      if (run.worker) run.lastRead = (run.reading ?? Promise.resolve()).then(() => this.readWorker(run, true)).then(() => run.steps?.finish(r === "cancelled" ? undefined : r === "passed"));
    }
  }

  private took(run: VmRun, item: ItemSpec, secrets: boolean): void {
    if (run.cleaning || run.ended) return;
    run.refused = secrets;
    run.ctx.report({ type: "warm-took-job", vm: run.vm, item, ...(secrets ? { repoUsesSecrets: true } : {}) });
    if (secrets) return;
    run.stops.push(keepLease(this.d, run.ctx, item.id, GITHUB_MAX_MINUTES));
    run.stops.push(this.watchRunner(run, item.id));
    run.steps = new Steps(item.id, run.ctx, this.d.procs, (l) => appendLog(run.f!, l, NOTE));
    run.worker = new WorkerLog(run.steps);
    run.stops.push(this.d.procs.every(WORKER_EVERY_MS, () => void this.readWorker(run)));
  }

  // GitHub's side of a running job: once GitHub has let its runner go (the job ended there, or GitHub gave up on a
  // runner that stopped answering), the job ends here too and its VM goes, whatever the guest still runs.
  private watchRunner(run: VmRun, id: string): () => void {
    const hub = this.hub;
    if (!hub?.runnerGone || run.runnerId === undefined) return () => {};
    let gone = 0;
    let asking = false;
    return this.d.procs.every(RUNNER_POLL_MS, () => {
      if (asking || run.result || run.ended || run.cleaning) return;
      asking = true;
      void hub
        .runnerGone!(run.runnerId!)
        .then((g) => {
          gone = g === true ? gone + 1 : g === false ? 0 : gone;
          if (gone < 2 || run.result || run.ended || run.cleaning) return;
          run.result = "lost";
          for (const s of run.stops.splice(0)) s();
          this.note(run, say("github.job-ended"));
          if (run.ctx.item(id)?.state === "running") run.ctx.report({ type: "item-lost", id, reason: "runner" });
        }, () => {})
        .finally(() => (asking = false));
    });
  }

  // The step lines of the worker's own log not read yet, for the job's steps. all: the job has ended, so its
  // last line is whole. Never fails the job: a read that fails waits for the next.
  private readWorker(run: VmRun, all = false): Promise<void> {
    const w = run.worker;
    if (!w || run.ended) return Promise.resolve();
    const argv = ["/bin/sh", "-c", WORKER_READ, "sh", `${GUEST[run.kind].home}/runner/_diag`, WORKER_GREP, String(w.bytes + 1), String(WORKER_BYTES_MAX), all ? "all" : ""];
    return (run.reading ??= this.d.tart
      .execRun(run.vm, argv, 15_000)
      .then((r) => void (r.ok && w.take(r.stdout)), () => {})
      .finally(() => (run.reading = undefined)));
  }

  // The job message GitHub sent (jobHasSecrets, below), from the worker's own log: the guest waits up to 30 s for
  // the line that starts it, then sends that line on, at most 1 MB, once.
  private async jobSecrets(run: VmRun): Promise<boolean | undefined> {
    if (run.cleaning || run.ended) return undefined;
    const r = await this.d.tart.execRun(run.vm, ["/bin/sh", "-c", JOB_MESSAGE_READ, "sh", `${GUEST[run.kind].home}/runner/_diag`, String(JOB_MESSAGE_MAX)], 45_000);
    return r.ok ? jobHasSecrets(r.stdout) : undefined;
  }

  // A warm VM that ends without a job: stopped, deleted, its runner deleted, and the engine told.
  private async endWarm(run: VmRun): Promise<void> {
    if (run.id || run.gone) return;
    run.gone = true;
    run.cleaning = true;
    run.cmd?.kill("KILL");
    await this.stopVm(run);
    this.hub?.warmEnded?.(run.kind);
    run.ctx.report({ type: "warm-gone", vm: run.vm });
  }

  // stop-vm: a warm VM (paused, updating, GitHub off) or a leaked one. An item's VM ends only through clean-up.
  private async stop(vm: string, why: string, ctx: ExecutorCtx): Promise<void> {
    const run = this.runs.get(vm);
    // A job the engine took into this VM. One it refused (W16.x: GitHub jobs turned off, Quit) is stopped with it.
    const holds = run?.service ?? (run?.id && !run.refused && ctx.item(run.id)?.vm === vm ? run.id : undefined);
    if (holds) return ctx.log(say("vm.not-stopped", { vm, why, holds }));
    if (run) {
      ctx.log(say("vm.stopping-warm", { vm, why }));
      run.cleaning = true;
      for (const s of run.stops.splice(0)) s();
      run.pulling?.();
      run.clone?.kill("KILL");
      run.cmd?.kill("KILL");
      await run.starting;
      // A job it took and this box refused: the engine never made an item, and the warm VM is already gone there.
      if (run.refused || run.id) return this.stopVm(run);
      return this.endWarm(run);
    }
    if (!OWN_VM.test(vm)) return ctx.log(say("vm.not-ours", { vm }));
    ctx.log(`${vm}: stopping: ${why}`);
    const r = await this.d.tart.stop(vm);
    if (!r.ok) ctx.log(say("vm.tart-stop", { vm, why: r.stderr.trim().slice(0, 200) }));
    await this.remove(vm, ctx);
  }

  // force-stop: past cleanup's deadline. The VM's process is killed, then the clone deleted.
  private async forceStop(vm: string): Promise<void> {
    if (!OWN_VM.test(vm)) return;
    const run = this.runs.get(vm);
    run?.pulling?.();
    run?.clone?.kill("KILL");
    run?.cmd?.kill("KILL");
    run?.tunnel?.kill("KILL");
    if (run?.boot) run.boot.kill("KILL");
    else for (const v of (await this.d.guard.vms()) ?? []) if (v.name === vm && v.taskbox) await this.d.procs.run({ argv: ["/bin/kill", "-s", "KILL", String(v.pid)], env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5_000 });
    await run?.boot?.exited;
    await this.d.tart.delete(vm);
    this.runs.delete(vm);
  }

  // --- Runners registered with GitHub, kept on disk so a restart can delete the ones whose VM is gone ---

  private get runnersFile() {
    return join(this.d.state, "runners.json");
  }
  private runners(): Record<string, number> {
    try {
      return existsSync(this.runnersFile) ? (JSON.parse(readFileSync(this.runnersFile, "utf8")) as Record<string, number>) : {};
    } catch {
      return {};
    }
  }
  private writeRunners(r: Record<string, number>): void {
    mkdirSync(this.d.state, { recursive: true, mode: 0o700 });
    writeFileSync(`${this.runnersFile}.new`, JSON.stringify(r), { mode: 0o600 });
    renameSync(`${this.runnersFile}.new`, this.runnersFile);
  }
  private keepRunner(vm: string, id: number): void {
    this.writeRunners({ ...this.runners(), [vm]: id });
  }
  private dropRunner(vm: string): void {
    const r = this.runners();
    delete r[vm];
    this.writeRunners(r);
  }

  private async deleteStaleRunners(ctx: ExecutorCtx): Promise<void> {
    if (!this.hub) return;
    for (const [vm, id] of Object.entries(this.runners())) {
      if (this.runs.has(vm)) continue;
      if (await this.hub.deleteRunner(id).catch(() => false)) this.dropRunner(vm);
      else ctx.log(say("vm.runner-not-deleted", { vm, id: String(id) }));
    }
  }
}

// A job's name is its own text, so only the runner's end-of-job line, read from its end, counts.
export function runnerResult(line: string): "passed" | "failed" | "cancelled" | undefined {
  if (/Running job:/.test(line)) return undefined;
  const r = /\bJob .+ completed with result: (\w+)\s*$/.exec(line)?.[1]?.toLowerCase();
  return r === "succeeded" ? "passed" : r === "failed" ? "failed" : r === "canceled" || r === "cancelled" ? "cancelled" : undefined;
}

// The guest's side of jobSecrets: the newest worker log, from its "Job message:" line on, read once that line is
// there (up to 15 tries 2 s apart), never more than $2 bytes.
export const JOB_MESSAGE_MAX = 1_000_000;
// not copy: a script run in the VM
export const JOB_MESSAGE_READ = `i=0
while [ "$i" -lt 15 ]; do
  f=$(ls -t "$1"/Worker_*.log 2>/dev/null | head -n 1)
  if [ -n "$f" ] && grep -q -m 1 'Job message:' "$f"; then
    sed -n '/Job message:/,$p' "$f" | head -c "$2"
    exit 0
  fi
  i=$((i + 1))
  sleep 2
done
exit 1`;

// Whether the job a runner took was given secrets, from the job message the runner's worker writes to its own
// log (_diag/Worker_*.log): any variable GitHub marked secret but the job's own GITHUB_TOKEN. undefined when
// the log doesn't hold a job message taskbox can read.
const OWN_TOKEN = new Set(["system.github.token", "github_token", "system.accesstoken"]);
export function jobHasSecrets(log: string): boolean | undefined {
  const at = log.indexOf("Job message:"); // not copy: the runner's words
  const start = at < 0 ? -1 : log.indexOf("{", at);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let end = -1;
  for (let i = start; i < log.length; i++) {
    const ch = log[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;
  let msg: { variables?: Record<string, { isSecret?: unknown }> };
  try {
    msg = JSON.parse(log.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!msg.variables || typeof msg.variables !== "object") return undefined;
  return Object.entries(msg.variables).some(([k, v]) => v && typeof v === "object" && v.isSecret === true && !OWN_TOKEN.has(k.toLowerCase()));
}
