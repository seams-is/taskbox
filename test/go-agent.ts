// The agent's tests, run against the Go agent (go/internal/agent) as well as the TypeScript one. A preload, on only
// when TASKBOX_GO_AGENT names a Go taskbox built with the testhooks tag:
//   TASKBOX_GO_AGENT=/path/to/taskbox bun test --preload ./test/go-agent.ts test/shell-agent.test.ts ...
// It puts GoAgent in Agent's place. Each GoAgent is one Go process, joined to the test over two pipes: every clock
// read and timer, every message to another Mac, every executor, key, log line and notice the agent touches goes to
// the test's own fakes, as when an Agent runs in this process. The pipes are read with this thread held, so the
// test's world stands still while the Go agent works, and goes on once the agent's loop is quiet: what settle() gives
// a TypeScript agent. So the same tests, with the same expectations, pass for both.
import { afterAll, mock } from "bun:test";
import { appendFileSync, closeSync, constants, mkdtempSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { machineId } from "../src/engine/index.ts";
import * as real from "../src/shell/agent.ts";
import type { AgentDeps } from "../src/shell/agent.ts";
import * as svc from "../src/shell/service.ts";
import type { ShellParts } from "../src/shell/service.ts";
import { PEER_PORT } from "../src/shell/wire.ts";
import type { Executor, ExecutorCtx } from "../src/shell/effects.ts";
import { onLog } from "../src/shell/work/folder.ts";

const bin = process.env.TASKBOX_GO_AGENT;
const live = new Set<Proc>();
// go: agents a test made; shells: whole background processes (service.ts startShell), each a Go agent too.
const counts = { go: 0, shells: 0 };
// TASKBOX_GO_AGENT_ERRS: a folder for each Go agent's stderr (a hang's dump goes there on SIGUSR1)
const errs = process.env.TASKBOX_GO_AGENT_ERRS;
let procs = 0;

// TASKBOX_GO_AGENT_MIXED: Bun and Go Macs side by side (mixed-pairing.test.ts). Only the background processes of the
// Macs the test names in globalThis.taskboxGoMacs are Go; every other Mac is Bun's own, its Agent too.
const mixed = process.env.TASKBOX_GO_AGENT_MIXED === "1";

if (bin) {
  if (!mixed) mock.module(join(import.meta.dir, "..", "src", "shell", "agent.ts"), () => ({ ...real, Agent: GoAgent }));
  const bunStart = svc.startShell; // taken before the mock below puts pick in its place, in svc too
  const pick = async (p: ShellParts) => (!mixed || (globalThis as { taskboxGoMacs?: Set<string> }).taskboxGoMacs?.has(await p.host.name()) ? goStartShell(p) : bunStart(p));
  mock.module(join(import.meta.dir, "..", "src", "shell", "service.ts"), () => ({ ...svc, startShell: pick }));
  afterAll(() => {
    for (const p of live) p.close();
    if (process.env.TASKBOX_GO_AGENT_COUNT) appendFileSync(process.env.TASKBOX_GO_AGENT_COUNT, `${JSON.stringify(counts)}\n`);
  });
}

type Line = { t: "call" | "ret" | "idle"; id?: number; fn?: string; args?: unknown[]; sync?: boolean; v?: unknown; err?: { message: string }; seq?: number };
type Waiter = { sync: true; got?: Line } | { sync: false; resolve(v: unknown): void; reject(e: Error): void };

const errOf = (x: unknown) => {
  const e = (x ?? {}) as { name?: unknown; code?: unknown; message?: unknown; direct?: unknown };
  return { name: String(e.name ?? ""), code: String(e.code ?? ""), message: String(e.message ?? x), direct: e.direct === true };
};

// One Go agent's process and its two pipes.
class Proc {
  private c: ReturnType<typeof Bun.spawn>;
  private dir: string;
  private req: number;
  private ans: number;
  private buf = Buffer.alloc(0);
  private chunk = Buffer.alloc(1 << 16);
  private sent = 0;
  private idle = 0;
  private next = 0;
  private waiting = new Map<number, Waiter>();
  private execs = "";
  private inSync: number[] = [];
  private hasNow = "";
  private sentNow = 0;
  private nb?: number;
  private poller?: ReturnType<typeof setInterval>;
  closed = false;

  constructor(private g: GoAgent) {
    this.dir = mkdtempSync("/tmp/tbga-");
    for (const f of ["req", "ans"]) if (Bun.spawnSync(["/usr/bin/mkfifo", join(this.dir, f)]).exitCode !== 0) throw new Error("go-agent: mkfifo failed");
    this.c = Bun.spawn([bin!], { env: { ...process.env, TASKBOX_TEST_AGENT: this.dir }, stdin: "ignore", stdout: "ignore", stderr: errs ? Bun.file(join(errs, `${process.pid}-${++procs}.txt`)) : "inherit" });
    // The Go agent opens req to write, then ans to read: the same order here.
    this.req = openSync(join(this.dir, "req"), "r");
    this.ans = openSync(join(this.dir, "ans"), "w");
    live.add(this);
  }

  // A whole background process also hears from the world outside the test's calls: its socket and its listeners,
  // which run its loop and call the test with no call of the test's under way. While this thread isn't reading,
  // its own end is read without waiting, a millisecond at a time; the clock's moves go across with it.
  poll(): void {
    if (this.poller) return;
    this.nb = openSync(join(this.dir, "req"), constants.O_RDONLY | constants.O_NONBLOCK);
    this.poller = setInterval(() => this.drain(), 1);
  }

  private drain(): void {
    if (this.closed) return;
    const now = this.g.d.clock.now();
    const l: Record<string, unknown> = { t: "now", now };
    if (this.extras(l) || now !== this.sentNow) {
      this.sentNow = now;
      const b = Buffer.from(`${JSON.stringify(l)}\n`);
      for (let at = 0; at < b.length; ) at += writeSync(this.ans, b, at);
    }
    let any = false;
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const l = this.buf.subarray(0, nl).toString("utf8");
        this.buf = this.buf.subarray(nl + 1);
        this.handle(JSON.parse(l) as Line);
        any = true;
        continue;
      }
      let n = 0;
      try {
        n = readSync(this.nb!, this.chunk, 0, this.chunk.length, null);
      } catch (x) {
        if ((x as { code?: string }).code === "EAGAIN") break;
        throw x;
      }
      if (n === 0) break;
      this.buf = Buffer.concat([this.buf, this.chunk.subarray(0, n)]);
    }
    if (any) this.settle();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    live.delete(this);
    if (this.poller) clearInterval(this.poller);
    try {
      if (this.nb !== undefined) closeSync(this.nb);
      closeSync(this.ans);
      closeSync(this.req);
    } catch {}
    this.c.kill();
    rmSync(this.dir, { recursive: true, force: true });
  }

  private write(l: Record<string, unknown>): void {
    if (this.closed) throw new Error("go-agent: this agent's process is gone");
    // Made inside the answer to one of the agent's sync calls: the agent runs it there, as a nested call runs.
    if (l.t === "call" && this.inSync.length) l.in = this.inSync.at(-1);
    l.seq = ++this.sent;
    l.now = this.sentNow = this.g.d.clock.now();
    this.extras(l);
    const b = Buffer.from(`${JSON.stringify(l)}\n`);
    for (let at = 0; at < b.length; ) at += writeSync(this.ans, b, at);
  }

  // What the agent was made with: only a change from it is sent again (a resend would undo what startShell wrapped).
  sentDeps(has: string[], execs: unknown): void {
    this.hasNow = has.join(",");
    this.execs = JSON.stringify(execs);
  }

  // A test may change what executors the Mac has (d.executors), or what else it has, at any time: the agent hears
  // it with the next line.
  private extras(l: Record<string, unknown>): boolean {
    const execs = this.g.d.executors.map((x) => ({ name: x.name, handles: [...x.handles] }));
    const sig = JSON.stringify(execs);
    let any = false;
    if (sig !== this.execs) {
      this.execs = sig;
      l.execs = execs;
      any = true;
    }
    const has = this.g.has().join(",");
    if (has !== this.hasNow) {
      this.hasNow = has;
      l.has = this.g.has();
      any = true;
    }
    return any;
  }

  private read(): Line {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const l = this.buf.subarray(0, nl).toString("utf8");
        this.buf = this.buf.subarray(nl + 1);
        return JSON.parse(l) as Line;
      }
      const n = readSync(this.req, this.chunk, 0, this.chunk.length, null);
      if (n === 0) {
        this.close();
        throw new Error("go-agent: the Go agent exited");
      }
      this.buf = Buffer.concat([this.buf, this.chunk.subarray(0, n)]);
    }
  }

  // Reads and answers until cond holds.
  private pump(cond: () => boolean): void {
    while (!cond()) this.handle(this.read());
  }

  settle(): void {
    if (!this.closed) this.pump(() => this.idle >= this.sent);
  }

  private handle(l: Line): void {
    if (l.t === "idle") return void (this.idle = Math.max(this.idle, l.seq!));
    if (l.t === "ret") {
      const w = this.waiting.get(l.id!);
      this.waiting.delete(l.id!);
      if (!w) return;
      if (w.sync) w.got = l;
      else if (l.err) w.reject(new Error(l.err.message));
      else w.resolve(l.v);
      return;
    }
    if (l.sync) {
      let v: unknown;
      this.inSync.push(l.id!);
      try {
        v = this.g.syncFn(l.fn!, l.args ?? []);
      } catch (x) {
        return this.write({ t: "ret", id: l.id, err: errOf(x) });
      } finally {
        this.inSync.pop();
      }
      return this.write({ t: "ret", id: l.id, v: v ?? null });
    }
    // Started now, as an await starts the call it waits on; answered when it settles.
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(this.g.asyncFn(l.fn!, l.args ?? []));
    } catch (x) {
      p = Promise.reject(x);
    }
    p.then(
      (v) => this.answer({ t: "ret", id: l.id, v: v ?? null }),
      (x) => this.answer({ t: "ret", id: l.id, err: errOf(x) }),
    );
  }

  private answer(l: Record<string, unknown>): void {
    if (this.closed) return;
    this.write(l);
    this.settle();
  }

  call(fn: string, ...args: unknown[]): unknown {
    const id = ++this.next;
    const w: Waiter = { sync: true };
    this.waiting.set(id, w);
    this.write({ t: "call", id, fn, args });
    // Back as soon as the answer is, as a plain call returns: what the agent goes on to do runs once this thread
    // lets go, as a TypeScript agent's awaits do.
    this.pump(() => w.got !== undefined);
    queueMicrotask(() => this.settle());
    if (w.got!.err) throw new Error(w.got!.err.message);
    return w.got!.v ?? undefined;
  }

  callAsync(fn: string, ...args: unknown[]): Promise<unknown> {
    const id = ++this.next;
    const p = new Promise<unknown>((resolve, reject) => this.waiting.set(id, { sync: false, resolve, reject }));
    this.write({ t: "call", id, fn, args });
    this.settle();
    return p.then((v) => v ?? undefined);
  }

  fire(timer: number): void {
    if (this.closed) return;
    this.write({ t: "fire", timer });
    this.settle();
  }
}

// An object read from the Go agent whose writes go back to it whole, as a test changes the agent's model in place.
// structuredClone can't copy a Proxy: it copies what one stands for.
const targets = new WeakMap<object, object>();
if (bin) {
  const clone = globalThis.structuredClone;
  // Deep: a test's own object may hold a part of the model (a spread of it, say).
  const plain = (v: unknown, seen = new Map<object, unknown>()): unknown => {
    if (!v || typeof v !== "object") return v;
    const t = targets.get(v) ?? v;
    if (seen.has(t)) return seen.get(t);
    if (Array.isArray(t)) {
      const out: unknown[] = [];
      seen.set(t, out);
      for (const x of t) out.push(plain(x, seen));
      return out;
    }
    if (Object.getPrototypeOf(t) !== Object.prototype) return t;
    const out: Record<string, unknown> = {};
    seen.set(t, out);
    for (const [k, x] of Object.entries(t)) out[k] = plain(x, seen);
    return out;
  };
  globalThis.structuredClone = ((v: unknown, o?: StructuredSerializeOptions) => clone(plain(v), o)) as typeof clone;
}
// Each write goes back as its path and value alone, so a part read before another write doesn't put back what
// that write changed.
function writable<T extends object>(root: T, set: (path: string[], v: unknown, del: boolean) => void): T {
  const wrap = (o: object, path: string[]): object => {
    const p = new Proxy(o, {
      get(t, k) {
        const v = Reflect.get(t, k);
        return v && typeof v === "object" && typeof k === "string" ? wrap(v, [...path, k]) : v;
      },
      set(t, k, v) {
        Reflect.set(t, k, v);
        set([...path, String(k)], plainOf(v), false);
        return true;
      },
      deleteProperty(t, k) {
        Reflect.deleteProperty(t, k);
        set([...path, String(k)], null, true);
        return true;
      },
    });
    targets.set(p, o);
    return p;
  };
  return wrap(root, []) as T;
}
const plainOf = (v: unknown) => (v && typeof v === "object" ? JSON.parse(JSON.stringify(targets.get(v) ?? v)) : v);

// The Go agent, as the tests see an Agent.
export class GoAgent {
  readonly p!: Proc;
  private timers = new Map<number, () => void>();
  private nextTimer = 0;
  private watchers = new Map<number, () => void>();
  readonly ctx!: ExecutorCtx;

  // parts: the whole background process's parts, when startShell made it (goStartShell).
  constructor(
    readonly d: AgentDeps,
    readonly parts?: ShellParts,
  ) {
    counts.go++;
    this.p = new Proc(this);
    this.ctx = {
      now: () => this.p.call("ctx.now") as number,
      item: (id) => (this.p.call("ctx.item", id) as never) ?? undefined,
      service: (id) => (this.p.call("ctx.service", id) as never) ?? undefined,
      me: () => this.p.call("ctx.me") as string,
      nameOf: (id) => this.p.call("ctx.nameOf", id) as string,
      payload: (id) => (this.p.call("ctx.payload", id) as never) ?? undefined,
      dir: (id) => this.p.call("ctx.dir", id) as string,
      report: (f) => void this.p.call("ctx.report", f),
      log: (l, level, attrs) => void this.p.call("ctx.log", l, level ?? "info", attrs ?? null),
    } as ExecutorCtx;
    if (!parts) this.p.call("new", this.setup());
  }

  setup() {
    const d = this.d;
    const has = this.has();
    const executors = d.executors.map((x) => ({ name: x.name, handles: [...x.handles] }));
    this.p.sentDeps(has, executors);
    return { paths: d.paths, self: d.self, pid: process.pid, version: d.version, key: d.key.key, now: d.clock.now(), has, executors };
  }

  // The optional deps this Mac has now: a test may give one after the agent is made (Object.assign(agent.d, ...)).
  has(): string[] {
    const d = this.d as unknown as Record<string, unknown>;
    return [...["person", "handover", "update", "about", "restart", "restartDue", "connect", "stats", "appStats"].filter((k) => d[k] !== undefined), "otlpFetch"];
  }

  // --- What the Go agent asks of the test ---

  syncFn(fn: string, args: unknown[]): unknown {
    const d = this.d;
    const a = (i: number) => args[i] as never;
    switch (fn) {
      case "after": {
        const id = ++this.nextTimer;
        this.timers.set(id, d.clock.after(a(0), () => (this.timers.delete(id), this.p.fire(id))));
        return id;
      }
      case "cancel":
        this.timers.get(a(0))?.();
        return void this.timers.delete(a(0));
      case "log":
        return args.length > 2 ? d.log(a(0), a(1), a(2)) : d.log(a(0), a(1));
      case "notify":
        return d.notify(a(0));
      case "person":
        return d.person?.() ?? null;
      case "handover":
        return d.handover?.() ?? null;
      case "stats":
        return d.stats!();
      case "appStats":
        return d.appStats!(a(0)) ?? null;
      case "restartDue":
        return d.restartDue?.() ?? "";
      case "restart":
        return d.restart!();
      case "tls":
        return d.transport.tls?.(a(0)) === true;
      case "exec.takes": {
        const x = d.executors[a(0)]!;
        return x.takes ? x.takes(a(1), this.ctx) : true;
      }
      case "onLog":
        // The lines are written here (folder.ts appendLog): the Go agent hears each, as an Agent's onLog would.
        return void onLog(a(0), () => queueMicrotask(() => this.p.closed || this.p.call("logWritten", a(0))));
      case "watched":
        return this.watchers.get(a(0))?.();
      case "net.listen":
        return this.parts!.networks[a(0)]!.listen();
      case "net.reads": {
        const n = this.parts!.networks[a(0)]!.reads?.();
        return n === undefined || Number.isNaN(n) ? -1 : n;
      }
      case "b.read":
        return this.parts!.binding.read() ?? null;
      case "b.write":
        return void this.parts!.binding.write(a(0));
      case "b.machine":
        return this.parts!.binding.machine();
    }
    throw new Error(`go-agent: the Go agent asked for ${fn} at once, which this harness doesn't serve`);
  }

  async asyncFn(fn: string, args: unknown[]): Promise<unknown> {
    const d = this.d;
    const a = (i: number) => args[i] as never;
    const exec = (): Executor => d.executors[a(0)]!;
    const report = (f: unknown) => void this.p.call("apply-later", f);
    switch (fn) {
      case "sign":
        return d.key.sign(a(0), a(1));
      case "facts":
        return d.host.facts();
      case "boot":
        return d.host.boot();
      case "post":
        return d.transport.post(a(0), a(1), a(2), a(3) ?? undefined);
      case "hello": {
        let saw: (string | null)[] | undefined;
        const v = await d.transport.hello(a(0), a(1), (cert, at) => void (saw = [cert ?? null, at]));
        return { v, ...(saw ? { saw } : {}) };
      }
      case "upload":
        return d.transport.upload(a(0), a(1), a(2), a(3), a(4) ?? undefined);
      case "download":
        return d.transport.download(a(0), a(1), a(2), a(3), a(4) ?? undefined);
      case "probe":
        return d.transport.probe ? d.transport.probe(a(0), a(1)) : "open";
      case "exec.handle":
        return exec().handle(a(1), this.ctx);
      case "exec.alive":
        return exec().alive(this.ctx);
      case "exec.halt":
        return exec().halt?.();
      case "exec.observe":
        return exec().observe ? exec().observe!(this.ctx) : {};
      case "exec.vms":
        return exec().vms ? exec().vms!() : [];
      case "lifecycle.handle":
        return d.lifecycle.handle(a(0), report);
      case "lifecycle.plan":
        return d.lifecycle.plan ? d.lifecycle.plan() : null;
      case "connect":
        return d.connect!(a(0), report);
      case "update":
        return d.update!();
      case "about":
        return d.about!();
      case "otlpFetch": {
        const f = d.otlpFetch ?? (fetch as unknown as NonNullable<AgentDeps["otlpFetch"]>);
        try {
          const r = await f(a(0), { method: "POST", headers: { "Content-Type": "application/json" }, body: a(1), signal: new AbortController().signal, redirect: "error" });
          return { status: r.status, retryAfter: r.headers.get("Retry-After") ?? "", body: (await r.text()).slice(0, 64 * 1024) };
        } catch (x) {
          return { err: (x as Error).message };
        }
      }
      case "panicked":
        throw new Error(`go-agent: the Go agent hit a bug: ${a(0)}`);
      case "shell.unregister":
        return this.parts!.unregister();
      case "restarter.init":
        return this.parts!.restarter!.init();
    }
    if (fn.startsWith("h.")) return this.hostFn(fn.slice(2), args);
    throw new Error(`go-agent: the Go agent asked for ${fn}, which this harness doesn't serve`);
  }

  // The setup host's calls (service.ts SetupHost), from the Go background process.
  private async hostFn(fn: string, args: unknown[]): Promise<unknown> {
    const h = this.parts!.host;
    const a = (i: number) => args[i] as never;
    switch (fn) {
      case "macos":
        return h.macos();
      case "account":
        return h.account();
      case "accounts":
        return h.accounts();
      case "openUsers":
        return h.openUsers();
      case "accountGone":
        return h.accountGone(a(0));
      case "checks":
        return h.checks(a(0));
      case "tailscale":
        return h.tailscale();
      case "nearby":
        return h.nearby!({ withoutTailscale: a(0) });
      case "directAddress":
        return h.directAddress?.() ?? "";
      case "lan":
        return h.lan?.() ?? "";
      case "discover":
        return h.discover?.(a(0));
      case "undiscover":
        return h.undiscover?.(a(0));
      case "newTlsKey":
        return h.newTlsKey!();
      case "installTailscale":
        return h.installTailscale!();
      case "tools":
        return h.tools(a(0));
      case "github":
        return h.github((r) => void this.p.call("h.progress", a(0), r.detail));
      case "recheckPerson":
        return h.recheckPerson?.();
    }
    throw new Error(`go-agent: the Go background process asked its host for ${fn}, which this harness doesn't serve`);
  }

  // --- The agent, as tests use it ---

  get now(): number {
    return this.d.clock.now();
  }
  get model(): real.Agent["model"] {
    return writable(this.p.call("model") as real.Agent["model"], (path, v, del) => void this.p.call("set-model-at", path, v, del));
  }
  set model(m: real.Agent["model"]) {
    this.p.call("set-model", m);
  }
  get shell(): real.Agent["shell"] {
    return writable(this.p.call("shell") as real.Agent["shell"], (path, v, del) => void this.p.call("set-shell-at", path, v, del));
  }
  set shell(s: real.Agent["shell"]) {
    this.p.call("set-shell", s);
  }
  private state(): Record<string, unknown> {
    return this.p.call("state") as Record<string, unknown>;
  }
  get notices() {
    return this.state().notices as real.Notice[];
  }
  get appOpen(): number {
    return this.state().appOpen as number;
  }
  set appOpen(n: number) {
    this.p.call("set-appOpen", n);
  }
  get started() {
    return this.state().started as real.Agent["started"];
  }
  get changes(): number {
    return this.state().changes as number;
  }
  get updateSaid() {
    return this.state().updateSaid as real.Agent["updateSaid"];
  }
  get asking() {
    return this.state().asking as real.Agent["asking"];
  }

  start = (o: { loop?: boolean } = {}) => this.p.callAsync("start", o.loop !== false) as Promise<void>;
  stop = () => void this.p.call("stop");
  quit = () => this.p.callAsync("quit") as Promise<void>;
  halt = (why: string) => this.p.callAsync("halt", why) as Promise<void>;
  turn = () => this.p.callAsync("turn") as Promise<void>;
  readPeers = () => this.p.callAsync("readPeers") as Promise<void>;
  readPeer = (peer: string) => this.p.callAsync("readPeer", peer) as Promise<string | undefined>;
  local = (body: unknown, proof?: unknown, payload?: unknown, token?: string) => this.p.call("local", body, proof ?? null, payload ?? null, token ?? null) as real.Answer;
  command = (cmd: unknown, proof?: unknown, payload?: unknown, token?: string) => this.p.call("command", cmd, proof ?? null, payload ?? null, token ?? null) as real.Answer;
  fact = (f: unknown) => this.p.call("fact", f) as real.Answer;
  apply = (e: unknown) => this.p.call("apply", e) as { refused?: { why: string; code?: string; bug: boolean }; fired: string[]; effects: unknown[]; storedChanged: boolean };
  view = () => this.p.call("view") as ReturnType<real.Agent["view"]>;
  notice = (text: string) => void this.p.call("notice", text);
  saidUpdate = (req: Record<string, unknown>) => this.p.call("saidUpdate", req) as ReturnType<real.Agent["saidUpdate"]>;
  askPerson = (event: unknown, wholeMac?: unknown) => this.p.callAsync("askPerson", event, wholeMac ?? null) as Promise<real.Answer>;
  answerAsk = (id: string, proof?: unknown, why?: string) => this.p.call("answerAsk", id, proof ?? null, why ?? "") as real.Answer;
  about = () => this.p.callAsync("about") as Promise<Awaited<ReturnType<real.Agent["about"]>>>;
  vms = () => this.p.callAsync("vms") as Promise<real.VmRow[]>;
  vmsFor = (asker: string) => this.p.callAsync("vmsFor", asker) as Promise<real.VmRow[]>;
  stopVm = (vm: string, by?: unknown) => this.p.callAsync("stopVm", vm, by ?? null) as ReturnType<real.Agent["stopVm"]>;
  remoteOp = (peer: string, op: string, body: Record<string, unknown> = {}, kind?: string) => this.p.callAsync("remoteOp", peer, op, body, kind ?? "") as ReturnType<real.Agent["remoteOp"]>;
  restart = (by: string, now: boolean) => this.p.call("restart", by, now) as ReturnType<real.Agent["restart"]>;
  receive = (raw: unknown, from: string) => this.p.callAsync("receive", raw, from) as ReturnType<real.Agent["receive"]>;
  async receiveUpload(raw: unknown, body: AsyncIterable<Uint8Array>) {
    // Go reads an upload's bytes as it reads a socket's (Outside): its loop is quiet meanwhile, so its calls are
    // served as they come, not only while the test waits on it.
    this.p.poll();
    const parts: Uint8Array[] = [];
    let why = "";
    try {
      for await (const b of body) parts.push(b);
    } catch (x) {
      why = (x as Error).message || String(x);
    }
    const file = join(mkdtempSync("/tmp/tbgu-"), "body");
    writeFileSync(file, Buffer.concat(parts));
    try {
      return (await this.p.callAsync("receiveUpload", raw, file, why)) as Awaited<ReturnType<real.Agent["receiveUpload"]>>;
    } finally {
      rmSync(join(file, ".."), { recursive: true, force: true });
    }
  }
  receiveDownload = (raw: unknown) => this.p.callAsync("receiveDownload", raw) as ReturnType<real.Agent["receiveDownload"]>;
  hello = (direct = false) => this.p.call("hello", direct) as Record<string, unknown>;
  send = (peer: string, kind: string, body: Record<string, unknown>) => this.p.callAsync("send", peer, kind, body, "") as ReturnType<real.Agent["send"]>;
  remote = (peer: string, body: unknown, proof?: unknown, payload?: unknown, token?: string) => this.p.callAsync("remote", peer, body, proof ?? null, payload ?? null, token ?? null) as Promise<real.Answer>;
  pair = (address: string) => this.p.callAsync("pair", address) as ReturnType<real.Agent["pair"]>;
  confirm = (peer: string, code: string, proof?: unknown) => this.p.call("confirm", peer, code, proof ?? null) as real.Answer;
  pairing = () => this.p.call("pairing") as ReturnType<real.Agent["pairing"]>;
  logOf = (id: string, offset: number, asker?: string, streams = false) => this.p.call("logOf", id, offset, asker ?? "", streams) as real.LogChunk;
  logWhen = (id: string, offset: number, asker?: string, streams = false, wait = 0) => this.p.callAsync("logWhen", id, offset, asker ?? "", streams, wait) as Promise<real.LogChunk>;
  outputsOf = (id: string, asker?: string) => this.p.call("outputsOf", id, asker ?? "") as ReturnType<real.Agent["outputsOf"]>;
  outputsGot = (id: string, asker?: string) => this.p.call("outputsGot", id, asker ?? "") as ReturnType<real.Agent["outputsGot"]>;
  fetchOutputs = (peer: string, id: string) => this.p.callAsync("fetchOutputs", peer, id) as ReturnType<real.Agent["fetchOutputs"]>;
  forward = (peer: string, sha: string, size: number) => this.p.callAsync("forward", peer, sha, size) as ReturnType<real.Agent["forward"]>;
  incoming(from: string, size: unknown, sha: unknown) {
    const r = this.p.call("incoming", from, size, sha) as { why?: string; handle?: number; file?: string };
    if (r.why !== undefined) return r.why;
    const p = this.p;
    // Bytes go across in batches, not each small read a socket gives: the count is kept here as Incoming keeps it
    // (upload.ts), and the Go side checks size and hash as it is written.
    const n = size as number;
    let got = 0;
    let over = false;
    let held: Buffer[] = [];
    let heldBytes = 0;
    const flush = () => {
      if (!heldBytes) return;
      p.call("incoming.write", r.handle, Buffer.concat(held).toString("base64"));
      held = [];
      heldBytes = 0;
    };
    return {
      file: r.file!,
      size: n,
      sha256: sha as string,
      write: (b: Uint8Array) => {
        if (over) return;
        if (got + b.length > n) {
          over = true;
          flush();
          return void p.call("incoming.write", r.handle, Buffer.from(b).toString("base64"));
        }
        got += b.length;
        held.push(Buffer.from(b));
        heldBytes += b.length;
        if (heldBytes >= 1 << 20) flush();
      },
      get done() {
        return over || got === n;
      },
      finish: () => {
        flush();
        return (p.call("incoming.finish", r.handle) as string | undefined) ?? undefined;
      },
      abort: () => void p.call("incoming.abort", r.handle),
    };
  }
  ownLog = (want: unknown = { lines: 100 }, json = false) => this.p.call("ownLog", want, json) as ReturnType<real.Agent["ownLog"]>;
  peerLog = (peer: string, want: unknown = { lines: 100 }, json = false) => this.p.callAsync("peerLog", peer, want, json) as ReturnType<real.Agent["peerLog"]>;
  remoteLog = (peer: string, id: string, offset: number, streams = false, wait = 0) => this.p.callAsync("remoteLog", peer, id, offset, streams, wait) as Promise<real.LogChunk>;
  liveSecrets = () => this.p.call("liveSecrets") as string[];
  secretless = (text: string) => this.p.call("secretless", text) as string;
  persist = () => void this.p.call("persist");
  handovers = () => void this.p.call("handovers");
  myPerson = () => (this.p.call("myPerson") as string) || undefined;
  appWatch(pid: number): () => void {
    const id = this.p.call("appWatch", pid);
    return () => void this.p.call("close", id);
  }
  watch(f: () => void): () => void {
    const id = this.p.call("watch") as number;
    this.watchers.set(id, f);
    return () => {
      this.watchers.delete(id);
      this.p.call("close", id);
    };
  }

  get peers() {
    const p = this.p;
    const s = () => p.call("peers.state") as { openForPairing: boolean; directInUse: boolean; ops: Record<string, string[] | null>; tls?: unknown; strangersHeld: number; bucketsHeld: number; signs: number };
    return {
      openToPairing: () => void p.call("peers.openToPairing"),
      get openForPairing() {
        return s().openForPairing;
      },
      directInUse: () => s().directInUse,
      // What each paired Mac answers (ops), read and changed in the Go agent itself.
      ops: {
        get: (peer: string) => s().ops[peer] ?? undefined,
        has: (peer: string) => peer in s().ops,
        set(peer: string, ops: string[] | undefined) {
          p.call("peers.setOps", peer, ops ?? null, true);
          return this;
        },
        delete: (peer: string) => (p.call("peers.setOps", peer, null, false), true),
      },
      seen: {
        get size() {
          return p.call("peers.seen.size") as number;
        },
      },
      pending: { clear: () => void p.call("peers.pending.clear") },
      get tls() {
        return s().tls;
      },
      set tls(v: unknown) {
        p.call("peers.setTls", v ?? null);
      },
      saw: (online: Record<string, boolean>, names?: Record<string, string>) => void p.call("peers.saw", online, names ?? null),
      send: (peer: string, kind: string, body: Record<string, unknown>, to?: string) => p.callAsync("send", peer, kind, body, to ?? ""),
      blocked: (peer: string) => (p.call("peers.blocked", peer) as number | null) ?? undefined,
      paired: () => (this.view().peers as { id: string }[]).map((x) => x.id).filter((x) => this.model.machines[x]?.state === "ready"),
      strangers: {
        get held() {
          return s().strangersHeld;
        },
        take: (address: string, now: number) => p.call("peers.strangers.take", address, now) as boolean,
      },
      get buckets() {
        return { held: s().bucketsHeld };
      },
      get cap() {
        return { signs: s().signs };
      },
    };
  }
  // The values a job's secrets hold, which the log cuts (a test sets them as a job's payload would).
  get jobSecrets() {
    const p = this.p;
    return { set: (id: string, values: string[]) => void p.call("jobSecrets.set", id, values) };
  }
  get exporter() {
    const p = this.p;
    return {
      tick: () => p.callAsync("exporter.tick") as Promise<void>,
      get status() {
        return (p.call("exporter.status") as unknown) ?? undefined;
      },
    };
  }
  get telemetry() {
    return { snapshot: (_m: unknown, now?: number) => this.p.call("telemetry.snapshot", now ?? this.now) as never };
  }
  get ticker() {
    const p = this.p;
    return {
      get wakeups() {
        return p.call("ticker.wakeups") as number;
      },
    };
  }
}

// startShell, with the Go background process (go/internal/service) in its place: the agent's deps are the test's
// own, as a GoAgent's are, and its socket and its listeners for other Macs are real.
async function goStartShell(p: ShellParts): Promise<Awaited<ReturnType<typeof svc.startShell>>> {
  counts.shells++;
  const name = await p.host.name();
  const d = {
    paths: p.paths, clock: p.clock, self: { id: machineId(p.key.key), name, uid: p.uid }, version: p.version ?? svc.SHELL_VERSION, key: p.key, host: p.host, transport: p.transport, executors: p.executors,
    lifecycle: undefined as never, notify: (t: string) => p.log(`notice: ${t}`), log: p.log,
    ...(p.person ? { person: p.person } : {}), ...(p.handover ? { handover: p.handover } : {}), ...(p.update ? { update: p.update } : {}), ...(p.about ? { about: p.about } : {}),
    ...(p.restart ? { restart: p.restart } : {}), ...(p.restarter ? { restartDue: () => p.restarter!.restartDue() } : {}), ...(p.connect ? { connect: p.connect } : {}),
  } as AgentDeps;
  const g = new GoAgent(d, p);
  // Whom each network allows and answers, read once: the tests' networks are loopback.
  const candidates = (n: ShellParts["networks"][number]) => [...new Set(["127.0.0.1", "::1", ...n.listen()])];
  const h = p.host as unknown as Record<string, unknown>;
  const spec = {
    networks: p.networks.map((n) => ({ allowed: candidates(n).filter((ip) => n.allows(ip)), answered: candidates(n).filter((ip) => (n.answers ?? n.allows)(ip)), tls: n.tls === true })),
    ...(p.tls ? { tls: { key: p.tls.key, cert: p.tls.cert } } : {}),
    peerPort: p.peerPort ?? PEER_PORT, uid: p.uid, name, callerWhy: p.caller(undefined) ?? null, restarter: p.restarter !== undefined,
    hostHas: ["nearby", "dialDirect", "newTlsKey", "installTailscale"].filter((k) => h[k] !== undefined),
  };
  g.p.poll();
  await g.p.callAsync("new-shell", g.setup(), spec);
  return { agent: g as unknown as real.Agent, peerPort: () => (g.p.call("shell.port") as number) || undefined, stop: () => void g.p.call("shell.stop") };
}
