// A fake Mac for the work executors: a fake clock, a fake Tart with its VMs and processes, and fake host
// commands. Nothing real starts. Every command is recorded with its full argv.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fact, Item, Service } from "../src/engine/index.ts";
import type { Executor, ExecutorCtx, WorkEffect, WorkFact } from "../src/shell/effects.ts";
import { Guard } from "../src/shell/work/guard.ts";
import type { WorkDeps } from "../src/shell/work/deps.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { HostExecutor, PACK } from "../src/shell/work/host.ts";
import { HostWork } from "../src/shell/work/hostwork.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import type { WorkOrder } from "../src/shell/work/order.ts";
import type { Child, Exit, Procs, RunOut, StartOpts } from "../src/shell/work/proc.ts";
import { Tart } from "../src/shell/work/tart.ts";
import { type RunnerHub, VmExecutor } from "../src/shell/work/vm.ts";
import { tmp } from "./tmpclean.ts";

export const TART = "/Users/builder/.tart/bin/tart.app/Contents/MacOS/tart";
export const SOFTNET = "/Library/Application Support/Taskbox/network/softnet";
export const UID = 501;
// The helper's client in the fake Mac's app, and the host-work account it answers with.
export const HOST_CLIENT = "/Applications/Taskbox.app/Contents/Helpers/taskbox-host";
export const HOST_HOME = "/Users/the-box-host";

export class FakeChild implements Child {
  pid: number;
  exited: Promise<Exit>;
  killed: string[] = [];
  private settle!: (e: Exit) => void;
  done = false;
  constructor(
    pid: number,
    readonly o: StartOpts,
  ) {
    this.pid = pid;
    this.exited = new Promise((r) => (this.settle = r));
  }
  line(l: string) {
    this.o.onLine?.(l, "out");
  }
  err(l: string) {
    this.o.onLine?.(l, "err");
  }
  exit(e: Exit = { code: 0 }) {
    if (this.done) return;
    this.done = true;
    this.settle(e);
  }
  kill(signal: "TERM" | "KILL" = "TERM") {
    this.killed.push(signal);
    this.exit({ signal });
  }
}

// What a command does: answer at once (run), or stay running (start) until the test ends it.
export type Behave = (argv: string[], c: FakeChild) => void;

export class FakeVm {
  child?: FakeChild;
  constructor(
    public os: "macos" | "linux",
    public memoryMB = 8192,
  ) {}
}

export class FakeMac implements Procs {
  t = 1_800_000_000_000;
  private timers: { at: number; every?: number; f: () => void; id: number }[] = [];
  private nextTimer = 1;
  private pid = 5000;
  argvs: string[][] = [];
  children: FakeChild[] = [];
  vms = new Map<string, FakeVm>();
  // Tart processes this account's Tart doesn't know: the person's own, or another account's.
  foreign: { name: string; uid: number }[] = [];
  ramGB = 64; // hw.memsize, in GB
  pressure = "1"; // kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical
  unreadable = new Set<string>(); // sysctl names that fail to read
  hostRssKB = 1_000_000;
  // What the helper answers: its account, or unreachable (not allowed in Login Items), or a refusal's code.
  helper: "ok" | "unreachable" | { refused: string } = "ok";
  hostOutputs = true; // whether a host job's outputs are there to pack
  // How a job's command behaves, by the command's first word. Default: starts, prints, exits 0.
  commands = new Map<string, Behave>();
  tartFails = new Map<string, string>(); // tart verb -> stderr, to make it fail
  guestAnswersAfter = 0;
  holdClones = false; // a clone that never ends until killed, and leaves no VM
  images = new Set<string>(); // images Tart has pulled
  outputsBytes?: number; // how big a guest's outputs archive is, when a test says
  // How tart pull behaves; by default it says a little and the image is here.
  pullDoes?: Behave;
  private guestTries = 0;
  // /usr/bin/curl on the box: the outside check. Default: the URL's name doesn't resolve yet.
  curl: (argv: string[]) => { out: string; code?: number } = () => ({ out: "{}" });

  now = () => this.t;
  sleep = (ms: number) => new Promise<void>((r) => this.after(ms, r));
  after = (ms: number, f: () => void) => {
    const id = this.nextTimer++;
    this.timers.push({ at: this.t + ms, f, id });
    return () => (this.timers = this.timers.filter((x) => x.id !== id));
  };
  every = (ms: number, f: () => void) => {
    const id = this.nextTimer++;
    this.timers.push({ at: this.t + ms, every: ms, f, id });
    return () => (this.timers = this.timers.filter((x) => x.id !== id));
  };
  timeout = (_ms: number) => new AbortController().signal;

  // Moves the clock, firing timers in order, and lets promises settle between them.
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = next.at;
      if (next.every) next.at += next.every;
      else this.timers = this.timers.filter((x) => x !== next);
      next.f();
    }
    this.t = end;
    await settle();
  }

  start(o: StartOpts): Child {
    const c = new FakeChild(this.pid++, o);
    this.argvs.push(o.argv);
    this.children.push(c);
    queueMicrotask(() => this.behave(o.argv, c));
    return c;
  }

  async run(o: StartOpts & { timeoutMs?: number }): Promise<RunOut> {
    const out: string[] = [];
    const err: string[] = [];
    const c = this.start({ ...o, onLine: (l) => out.push(l) }) as FakeChild;
    (c as { stderr?: string[] }).stderr = err;
    const exit = await c.exited;
    const over = (c as { over?: true }).over;
    return { exit, ok: !over && "code" in exit && exit.code === 0, stdout: out.join("\n"), stderr: err.join("\n"), ...(over ? { over } : {}) };
  }

  private behave(argv: string[], c: FakeChild): void {
    const [cmd, ...a] = argv;
    const err = (s: string) => (c as { stderr?: string[] }).stderr?.push(s) ?? c.line(s);
    if (cmd === TART) return this.tart(a, c, err);
    if (cmd === HOST_CLIENT) {
      const h = this.helper;
      if (h === "unreachable") {
        if (a[0] === "status") c.line("unreachable");
        return c.exit({ code: 210 });
      }
      if (typeof h === "object") {
        if (a[0] === "status") c.line(`error ${h.refused}`);
        err(`taskbox-host: error ${h.refused}`);
        return c.exit({ code: 211 });
      }
      if (a[0] === "status") {
        c.line(`the-box-host 401 ${HOST_HOME} 4.0.0.8`);
        return c.exit();
      }
      if (c.o.group) c.err(`\u0001taskbox-host pid ${c.pid}`);
      return this.behave(a.slice(1), c);
    }
    if (cmd === "/bin/sh" && a[0] === "-c") {
      if (a[1] === PACK && !this.hostOutputs) return c.exit({ code: 3 });
      if (a[1] === PACK && c.o.stdout) {
        // Outputs past the copy's max: proc.ts kills the copy and says over.
        if (this.outputsBytes !== undefined && c.o.stdout.max !== undefined && this.outputsBytes > c.o.stdout.max) {
          writeFileSync(c.o.stdout.file, "part of it");
          (c as { over?: true }).over = true;
          return c.exit({ signal: "KILL" });
        }
        writeFileSync(c.o.stdout.file, "tar");
      }
      return c.exit();
    }
    if (cmd === "/usr/sbin/sysctl" && a[0] === "-n") {
      const value = { "hw.memsize": String(this.ramGB * 1024 ** 3), "kern.memorystatus_vm_pressure_level": this.pressure }[a[1]!];
      if (value === undefined || this.unreadable.has(a[1]!)) return c.exit({ code: 1 });
      c.line(value);
      return c.exit();
    }
    if (cmd === "/bin/ps" && a.includes("pid=,uid=,command=")) {
      for (const [name, v] of this.vms) if (v.child && !v.child.done) c.line(`${v.child.pid} ${UID} ${TART} run ${name} --no-graphics`);
      for (const f of this.foreign) c.line(`9${f.name.length} ${f.uid} /Applications/Other/tart run ${f.name}`);
      c.line(`1 0 /sbin/launchd`);
      return c.exit();
    }
    if (cmd === "/bin/ps" && a[1] === "pgid=,rss=") {
      for (const h of this.children.filter((x) => x.o.group && !x.done)) c.line(`${h.pid} ${this.hostRssKB}`);
      return c.exit();
    }
    if (cmd === "/bin/ps" && a[1] === "lstart=") {
      c.line("Fri Dec  4 10:00:00 2026");
      return c.exit();
    }
    if (cmd === "/usr/bin/curl") {
      const r = this.curl(argv);
      c.line(r.out);
      return c.exit({ code: r.code ?? 0 });
    }
    if (cmd === "/usr/bin/tar" || cmd === "/bin/kill" || cmd === "/usr/bin/git") {
      if (cmd === "/usr/bin/tar" && a[0] === "-cf") writeFileSync(a[1]!, "tar");
      return c.exit();
    }
    if (cmd === "/bin/zsh") return this.command(a.slice(4), c);
    throw new Error(`no fake for ${argv.join(" ")}`);
  }

  private command(cmd: string[], c: FakeChild): void {
    const b = this.commands.get(cmd[0]!);
    if (b) return b(cmd, c);
    c.line(STARTED);
    c.line(`ran ${cmd.join(" ")}`);
    c.exit({ code: 0 });
  }

  private tart(a: string[], c: FakeChild, err: (s: string) => void): void {
    const [verb, ...r] = a;
    const fail = this.tartFails.get(verb!);
    if (fail) {
      err(fail);
      return c.exit({ code: 1 });
    }
    switch (verb) {
      case "list":
        c.line(JSON.stringify([...[...this.vms].map(([Name, v]) => ({ Name, Source: "local", Running: !!v.child && !v.child.done, State: v.child && !v.child.done ? "running" : "stopped" })), ...[...this.images].map((Name) => ({ Name, Source: "OCI", Running: false, State: "stopped" }))]));
        return c.exit();
      case "pull":
        if (this.pullDoes) return this.pullDoes(a, c);
        c.line("pulling manifest...");
        this.images.add(r[0]!);
        return c.exit();
      case "get": {
        const v = this.vms.get(r[0]!);
        if (!v) return c.exit({ code: 1 });
        c.line(JSON.stringify({ OS: v.os === "linux" ? "linux" : "darwin", Memory: v.memoryMB }));
        return c.exit();
      }
      case "clone":
        if (this.holdClones) return;
        this.vms.set(r[1]!, new FakeVm(r[0]!.includes("ubuntu") ? "linux" : "macos"));
        return c.exit();
      case "set":
        this.vms.get(r[0]!)!.memoryMB = Number(r[r.indexOf("--memory") + 1]);
        return c.exit();
      case "run": {
        const v = this.vms.get(r[0]!);
        if (!v) return c.exit({ code: 1 });
        v.child = c;
        return;
      }
      case "stop":
        this.vms.get(r[0]!)?.child?.exit({ code: 0 });
        return c.exit();
      case "delete":
        if (!this.vms.delete(r[0]!) && !this.images.delete(r[0]!)) return err("the VM does not exist"), c.exit({ code: 1 });
        return c.exit();
      case "exec": {
        const args = r[0] === "-i" ? r.slice(1) : r;
        const vm = this.vms.get(args[0]!);
        if (!vm?.child || vm.child.done) return c.exit({ code: 1 });
        let g = args.slice(1);
        if (g[0] === "/usr/bin/sudo" && g.includes("--")) g = g.slice(g.indexOf("--") + 1); // as another guest user
        if (g[0] === "/usr/bin/true") return c.exit({ code: this.guestTries++ < this.guestAnswersAfter ? 1 : 0 });
        if (g[0] === "/bin/sh" && g[2]?.includes("Worker_")) {
          // WORKER_READ (worker-log.ts): the bytes taken from the byte past g[6], then the step lines among them; or the whole log (jobSecrets).
          if (g[2].includes("mktemp")) {
            let chunk = Buffer.from(this.diag ?? "").subarray(Number(g[6]) - 1, Number(g[6]) - 1 + Number(g[7])).toString();
            if (g[8] !== "all" && chunk && !chunk.endsWith("\n")) chunk = chunk.slice(0, chunk.lastIndexOf("\n") + 1);
            c.line(String(Buffer.byteLength(chunk)));
            for (const l of chunk.split("\n").filter((l) => new RegExp(g[5]!).test(l))) c.line(l);
            return c.exit();
          }
          // JOB_MESSAGE_READ (vm.ts jobSecrets): once, from the "Job message:" line on, at most g[5] bytes.
          this.messageReads++;
          const at = this.diag?.indexOf("Job message:") ?? -1;
          if (at < 0) return c.exit({ code: 1 });
          c.line(Buffer.from(this.diag!.slice(this.diag!.lastIndexOf("\n", at) + 1)).subarray(0, Number(g[5])).toString());
          return c.exit();
        }
        if (g[0] === "/bin/sh" && c.o.stdout) {
          // A guest whose outputs pass the copy's max: proc.ts kills the copy and says over.
          if (this.outputsBytes !== undefined && c.o.stdout.max !== undefined && this.outputsBytes > c.o.stdout.max) {
            writeFileSync(c.o.stdout.file, "part of it");
            (c as { over?: true }).over = true;
            return c.exit({ signal: "KILL" });
          }
          writeFileSync(c.o.stdout.file, "tar");
        }
        if (g[0] === "/usr/bin/sudo" || g[0] === "/bin/sh") return c.exit();
        if (g.includes("-l") && g[3]?.includes("--jitconfig")) return this.runner(c);
        if (g.includes("-l")) return this.command(g.slice(5), c);
        return c.exit();
      }
    }
    throw new Error(`no fake for tart ${a.join(" ")}`);
  }

  // The runner worker's own log in the guest (_diag/Worker_*.log), as GitHub's job message leaves it.
  diag?: string;
  messageReads = 0; // how often jobSecrets read the job message
  // A runner that waits for the test to give it a job.
  runnerChild?: FakeChild;
  private runner(c: FakeChild): void {
    this.runnerChild = c;
  }

  tartArgvs = (verb: string) => this.argvs.filter((a) => a[0] === TART && a[1] === verb);
}

export const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};

// What the shell does with the two executors, for these tests: each effect to the one that takes it.
export class Work {
  readonly list: Executor[];
  constructor(
    readonly vm: VmExecutor,
    readonly host: HostExecutor,
    readonly guard: Guard,
    private ctx: ExecutorCtx,
  ) {
    this.list = [host, vm];
  }
  handle(e: WorkEffect): Promise<void> {
    const x = this.list.find((x) => x.handles.includes(e.do) && (x.takes?.(e, this.ctx) ?? true));
    if (!x) throw new Error(`no executor takes ${e.do}`);
    return x.handle(e, this.ctx);
  }
  alive = async () => [...(await this.vm.alive()), ...(await this.host.alive())];
  async observe() {
    return this.vm.observe(this.ctx);
  }
  outputs(id: string) {
    const f = folderIn(this.ctx.dir(id)).outputs;
    return existsSync(f) ? f : undefined;
  }
  logOf = (id: string) => folderIn(this.ctx.dir(id)).log;
}

export interface Rig {
  mac: FakeMac;
  work: Work;
  ctx: ExecutorCtx;
  events: Fact[];
  logs: string[];
  lines: [string, string][];
  items: Map<string, Item>;
  services: Map<string, Service>;
  orders: Map<string, WorkOrder>;
  root: string;
  noSecrets: { on: boolean };
  openHomes: string[]; // home folders others may open (hostwork.ts openHomes)
  disk: { free?: number; cores?: number }; // free bytes where Tart keeps images, and the Mac's cores; unknown unless set
  hub: RunnerHub & { deleted: number[]; jits: string[] };
}

export function rig(): Rig {
  const mac = new FakeMac();
  const root = tmp("work-");
  const tart = new Tart(mac, { bin: TART, home: "/Users/builder", softnet: SOFTNET });
  const guard = new Guard({ procs: mac, tart, uid: UID });
  const r: Rig = {
    mac,
    events: [],
    logs: [],
    lines: [],
    items: new Map(),
    services: new Map(),
    orders: new Map(),
    root,
    noSecrets: { on: false },
    openHomes: [],
    disk: {},
    hub: {
      deleted: [],
      jits: [],
      image: (k: "macos" | "linux") => (k === "linux" ? "ghcr.io/cirruslabs/ubuntu-runner-arm64@sha256:1" : "ghcr.io/cirruslabs/macos-runner@sha256:2"),
      memoryGB: () => 8,
      tarball: () => join(root, "runner.tar.gz"),
      jit: async (vm: string) => {
        r.hub.jits.push(vm);
        return { encoded: "JITCONFIG", runnerId: 77 };
      },
      deleteRunner: async (id: number) => {
        r.hub.deleted.push(id);
        return true;
      },
    },
  } as unknown as Rig;
  const d: WorkDeps = {
    procs: mac,
    guard,
    tart,
    host: new HostWork(mac, HOST_CLIENT, () => r.openHomes),
    state: join(root, "state"),
    noSecrets: () => r.noSecrets.on,
    onLine: (id, l) => r.lines.push([id, l]),
    freeBytes: () => r.disk.free,
    get cores() {
      return r.disk.cores;
    },
  };
  r.ctx = {
    now: () => mac.now(),
    item: (id) => r.items.get(id),
    service: (id) => r.services.get(id),
    me: () => "the-box",
    nameOf: (m) => m,
    payload: (id) => r.orders.get(id) as unknown as Record<string, unknown> | undefined,
    dir: (id) => {
      const f = join(root, "items", id);
      mkdirSync(f, { recursive: true, mode: 0o700 }); // as the agent makes it
      return f;
    },
    report: (e: WorkFact) => r.events.push(e),
    log: (l) => r.logs.push(l),
  };
  r.work = new Work(new VmExecutor(d, r.hub), new HostExecutor(d), guard, r.ctx);
  return r;
}

export function item(id: string, over: Partial<Item> = {}): Item {
  const kind = over.kind ?? "host";
  return { id, kind, shape: "job", memoryGB: 8, state: "starting", from: "mac-b", queuedAt: 0, since: 0, ran: false, ...(kind !== "host" ? { vm: `tb-${id}` } : {}), ...over };
}

// What the executors reported, but each job's checklist, which test/progress.test.ts follows on its own.
export const types = (r: Rig) => r.events.filter((e) => e.type !== "item-progress").map((e) => e.type);
export const of = <T extends Fact["type"]>(r: Rig, t: T) => r.events.filter((e): e is Extract<Fact, { type: T }> => e.type === t);
