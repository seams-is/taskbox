// The background process: it owns this Mac's one engine model. It loads it (recovering after a crash, power
// cut or reboot as docs/state-machine.md's S2/S3 rows say), feeds the engine time, observed facts and events, saves
// each change atomically before anything acts on it, and hands the effects to the executors, the network or
// the install's own handlers. Nothing else changes the model: the CLI and peers send events here.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import {
  type By, type Code, type Command, create, type JobProgress, progressProblem, STEP_NAME_MAX, idle, isActive, isFinal, isOpenService, type Effect, type Event, type Facts, type Fact, type Item, type Model, spaced, READ_EVERY_MS, type Result, RESTARTS_WINDOW_MS, status, step, view, type View,
} from "../engine/index.ts";
import { type Executor, type ExecutorCtx, type Payload, PAYLOAD_MAX, type VmSeen, WORK_EFFECTS, WORK_FACTS, type WorkEffect, type WorkFact } from "./effects.ts";
import { type About, type MacPart, UNREAD } from "./about.ts";
import { scrub } from "./secrets.ts";
import { type LogRead, type LogWant, readLog } from "./diagnose.ts";
import { OWN_VM } from "./work/guard.ts";
import type { Plan } from "./remove-data.ts";
import type { DeviceKey } from "./keys.ts";
import { type Damaged, dropDamaged, freshShell, load, type Paths, save, type ShellRecord } from "./store.ts";
import { type Envelope, type Message, seal } from "./wire.ts";
import { host, Peers, type Reply, type Sent, type Whois } from "./peer.ts";
import { needsPerson, type Proof, proofProblem } from "./person.ts";
import { type Handover, HANDOVER_FILES, handoverProblem } from "./handover.ts";
import { hashFile, SOURCE_FILE } from "./work/order.ts";
import { folderIn, plainLog } from "./work/folder.ts";
import { archiveProblem, chunkOf, Incoming, stagingProblem, sweep } from "./upload.ts";
import { randomBytes } from "node:crypto";
import { say } from "../copy/copy.ts";

export const TURN_MS = 5_000; // facts and a tick: the clock moves leases, timeouts and starts
// No step for this long while the turns run means the Mac slept (or its clock jumped): the engine is told, so
// nothing times out for it (W.woke). A turn is at most TURN_MS late while the Mac is awake.
export const WOKE_MS = 3 * TURN_MS;
export const BEAT_MS = 60_000; // the agent's own heartbeat reaches this far; a stalled loop reads Failing after it plus grace
export const READ_TIMEOUT_MS = 20_000; // a peer read gives up after this (peers.ts)
export const QUIT_WAIT_MS = 30_000; // Quit waits this long for cancelled work to clean up
export const QUIT_TELL_MS = 5_000; // and this long for paired Macs to hear it stopped
export const PLACE_RETRY_MS = 2 * 60_000; // a lost placement reply is retried with the same id this long (3.3)
// What this version answers beyond what every paired Mac does, told in hello and each status reply, so a Mac
// asking one that lacks it says which version it runs rather than showing a misleading refusal.
export const OPS = ["about", "vm-list", "vm-stop", "update", "restart", "log-since", "outputs-got", "items", "hand-over"] as const;
export type Op = (typeof OPS)[number];
const DOES: Record<Op, string> = { about: "answer taskbox about", "vm-list": "list its VMs", "vm-stop": "stop a VM", update: "be updated from another Mac", restart: "restart taskbox from another Mac", "log-since": "read its log by time or follow it", "outputs-got": "be told a private job's outputs arrived", items: "list jobs that finished more than a day ago", "hand-over": "take a paired Mac's new approval key" };
// A finished job's log and outputs are kept FILES_KEPT_MS (a private job's PRIVATE_FILES_KEPT_MS): W.files.
const filesGone = (it: Item) => say("job.files-gone", { id: it.id, kept: it.private ? "24 hours" : "7 days" });
const sizeOf = (f: string) => {
  try {
    return statSync(f).size;
  } catch {
    return 0;
  }
};

// What the agent reads from this Mac. All of it read-only: taskbox changes no macOS setting.
// addresses: each tailnet address Tailscale lists, online or not; names: each tailnet name's one address.
export interface Host {
  facts(): Promise<Partial<Facts> & { addresses?: Record<string, boolean>; names?: Record<string, string> }>;
  boot(): Promise<string>; // kern.boottime: tells a crash restart from a reboot
  // Who Tailscale says is at a tailnet address: undefined if no machine there; throws if Tailscale can't say.
  whois?(address: string): Promise<Whois | undefined>;
}

// How Macs reach each other: a signed envelope out, the signed reply back. Throws when the Mac isn't reached.
export interface Transport {
  post(address: string, e: Envelope, timeoutMs: number): Promise<unknown>;
  hello(address: string, timeoutMs: number): Promise<unknown>;
  // A file's bytes beside a signed message naming them; the signed reply back.
  upload(address: string, e: Envelope, file: string, timeoutMs: number): Promise<unknown>;
  // A signed message asking for bytes: they go to file, and the signed reply naming them comes back.
  download(address: string, e: Envelope, file: string, timeoutMs: number): Promise<unknown>;
}

// How long bytes may take between Macs: a minute, and a second per 4 MB.
export const bytesMs = (size: number) => 60_000 + Math.ceil(size / (4 * 1024 ** 2)) * 1000;
// An item's log or outputs, as the box answers for them.
// progress: its checklist, which only those who may read its log see in full.
export type LogChunk = { ok: true; text: string; offset: number; state: string; reason?: string; final: boolean; progress?: JobProgress } | { ok: false; why: string };

// The install's own effects: the updater, the installer's removal and the app's windows. See lifecycle.ts.
export interface Lifecycle {
  handle(e: Effect, report: (f: Fact) => void): Promise<void>;
  plan?(): Promise<Plan>; // Remove's choice: taskbox's VMs and images, and the rest of ~/.tart (remove-data.ts)
}

export interface AgentDeps {
  paths: Paths;
  clock: Clock;
  self: { name: string; uid: number };
  version: string;
  key: DeviceKey;
  person?(): string | undefined; // this Mac's person key, from Taskbox.app (keys.ts appPersonKey), once made and while not changed
  handover?(): Handover | undefined; // what became of the person key from before rc.6, until its handover is done (handover.ts)
  host: Host;
  transport: Transport;
  executors: Executor[];
  lifecycle: Lifecycle;
  notify(text: string): void;
  log(line: string): void;
  // taskbox update here, or asked by a paired Mac: Taskbox's Sparkle checks now (update/restart.ts).
  update?(): Promise<Record<string, unknown>>;
  // taskbox about: what the Mac itself says, read now (about.ts). Without it, only what the agent knows.
  about?(): Promise<MacPart>;
  // Ends this process cleanly; launchd starts it again. Without it (a test, a checkout), it can't restart itself.
  restart?(): void;
  // Connect GitHub: the person's browser makes the App (setup/github.ts githubConnector), reporting what comes back.
  connect?(e: { org: string; attempt: number }, report: (f: Fact) => void): Promise<void>;
}

// A VM of taskbox's, and what it is for, as taskbox vm list shows it.
export interface VmRow {
  name: string;
  state: VmSeen["state"] | "expected";
  progress?: string;
  pid?: number;
  for: string;
  item?: string;
  service?: string;
  since?: number;
}

export type CommandBody = Command extends infer C ? (C extends { by: By } ? Omit<C, "by"> : never) : never;
// Something a person should see: shown in the watch view (the app's menu, and a notification there), and logged.
export interface Notice {
  id: string;
  at: number;
  text: string;
}
export const NOTICES_KEPT = 20;
// How long the command line waits for the person to answer in Taskbox.
export const ASK_PERSON_MS = 120_000;

// address: where this Mac reached the peer (remote only), for connect hints that mustn't resolve a bare name.
export type Answer = { ok: true; fired: string[]; status?: ReturnType<typeof status>; address?: string } | { ok: false; why: string; code?: Code; unsure?: boolean };

export class Agent {
  model!: Model;
  shell!: ShellRecord;
  private watchers = new Set<() => void>(); // told of each change; each sends what it shows, if that changed
  changes = 0; // counts what the watchers were told of, so they can share one view of each
  private stops: (() => void)[] = [];
  private turning = false;
  readonly notices: Notice[] = []; // the latest, in memory only: a notice is news, not state
  private noticed = 0;
  // Each open service's tunnel token, in memory only: never on disk, and gone with the process (a restart
  // fails the service as interrupted anyway). Dropped once the service ends.
  private tokens = new Map<string, string>();
  // When and why this process started: boot, a restart after a crash, an update.
  started = { at: 0, why: "" };
  // A restart asked for while work runs: who asked. It happens at the first turn with none.
  private restartFor?: string;
  // When the engine last took a step, while the turns run: a gap past WOKE_MS is a sleep. 0: not watching.
  private stepped = 0;

  constructor(readonly d: AgentDeps) {}

  get now(): number {
    return this.d.clock.now();
  }

  // Load or create, then recovery: agent-started lets the engine fail what was interrupted (W14), sweep leaked
  // VMs, re-ask for the step removal was in, and take the version that started as the one installed.
  async start(o: { loop?: boolean } = {}): Promise<void> {
    mkdirSync(this.d.paths.dir, { recursive: true, mode: 0o700 });
    const got = load(this.d.paths.state, this.d.self, this.d.version, this.now);
    this.model = got?.model ?? create(this.d.self, this.d.version);
    this.shell = got?.shell ?? freshShell();
    const boot = await this.d.host.boot().catch(() => "");
    const crashed = this.shell.running && !!boot && this.shell.boot === boot;
    const damaged = got?.damaged;
    this.started = {
      at: this.now,
      why: damaged
        ? damaged.from === "previous" ? "its saved state was damaged: recovered from the copy before it" : "its saved state was damaged: started afresh"
        : !got ? "first start" : got.model.install.version !== this.d.version ? `updated from ${got.model.install.version}` : crashed ? "restarted after it stopped unexpectedly" : boot && this.shell.boot !== boot ? "the Mac started up" : "restarted",
    };
    if (damaged) this.damaged(damaged);
    if (crashed) this.shell.starts.push(this.now);
    this.shell.starts = this.shell.starts.filter((t) => this.now - t <= RESTARTS_WINDOW_MS);
    this.shell.running = true;
    this.shell.boot = boot;
    // Before rc.6 the person key was pinned here, in a file this account could write: never used again.
    delete (this.shell as { person?: string }).person;
    this.persist(this.model);
    await this.observe();
    const alive = (await Promise.all(this.d.executors.map((x) => x.alive(this.ctx).catch(() => [] as string[])))).flat();
    this.apply({ type: "agent-started", version: this.d.version, alive });
    if (o.loop !== false) {
      this.stepped = this.now;
      this.stops.push(this.d.clock.every(TURN_MS, () => void this.turn()));
      this.stops.push(this.d.clock.every(READ_EVERY_MS, () => void this.readPeers()));
    }
  }

  // A clean stop (launchd's SIGTERM at logout or shutdown) isn't a crash.
  stop(): void {
    for (const s of this.stops.splice(0)) s();
    this.shell.running = false;
    this.persist(this.model);
  }

  // Quit (the app's Quit, taskbox quit): what runs here ends now, then paired Macs are told this Mac is
  // stopped, so they show Stopped rather than lost. The caller then stops and exits: 0, so launchd leaves it stopped
  // (KeepAlive restarts only a crash) until Taskbox opens again or the next login. Cleanup is waited for at most
  // QUIT_WAIT_MS; what's left then is put right at the next start (W14 and the sweep).
  async quit(): Promise<void> {
    if (!this.model.facts.quitting) {
      const r = this.apply({ type: "quit", by: { mac: this.model.self.name, at: this.now } });
      if (r.refused) this.d.log(`bug: quit refused: ${r.refused.why}`);
      this.d.log("quitting: taskbox was asked to quit on this Mac");
    }
    const busy = () =>
      Object.values(this.model.items).some((i) => isActive(i.state)) || Object.values(this.model.services).some((s) => isOpenService(s.state)) || Object.keys(this.model.warm).length > 0;
    for (const until = this.now + QUIT_WAIT_MS; busy() && this.now < until; ) await this.d.clock.sleep(1000);
    if (busy()) this.d.log("quitting: some work was still ending; the next start finishes it");
    const said = { ...status(this.model, this.now), stopped: true };
    const told = Promise.all(this.peers.paired().map((p) => this.send(p, "announce", { what: "stopped", status: said }).catch(() => undefined)));
    await Promise.race([told, this.d.clock.sleep(QUIT_TELL_MS)]);
  }

  // This process ends for good, its app being gone: the loops stop, then every executor kills what it runs
  // (a command or VM left behind would belong to a bundle that no longer exists). What was running is failed
  // as interrupted at the next start, and the log says which work it was.
  async halt(why: string): Promise<void> {
    this.stop();
    const m = this.model;
    const open = [...Object.values(m.items).filter((i) => ["starting", "running", "ending"].includes(i.state)).map((i) => i.id), ...Object.values(m.services).filter((s) => ["starting", "live", "closing"].includes(s.state)).map((s) => s.id)];
    this.d.log(open.length ? `${why}: stopping ${open.join(", ")}; each fails as interrupted when taskbox next starts` : `${why}: nothing was running`);
    await Promise.all(this.d.executors.map((x) => x.halt?.().catch((e) => this.d.log(`bug: ${x.name} couldn't stop its work: ${(e as Error).message}`))));
  }

  // What the person is told, once, in the activity feed, when the state file couldn't be read: what happened,
  // what it means, what to do, and where the kept copy is. taskbox deletes that copy itself after 30 days.
  private damaged(d: Damaged): void {
    const files = d.kept.join(" and ");
    this.d.log(`its saved state couldn't be read (${d.why}); kept as ${files}; ${d.from === "previous" ? "recovered from the copy before it" : "started afresh"}`);
    this.notice(d.from === "previous" ? say("state.damaged-previous", { files }) : say("state.damaged-fresh", { files }));
  }

  // The only way the model changes. Saved before any effect runs, so a crash between the two re-asks
  // for the effect at the next start rather than losing the change.
  apply(e: Event): Result {
    this.wake();
    const r = step(this.model, e, this.now);
    if (r.refused) {
      if (r.refused.bug) this.d.log(`bug: ${e.type} refused${r.refused.from ? ` from ${r.refused.from}` : ""}: ${r.refused.why}`);
      return r;
    }
    if (r.storedChanged) {
      try {
        this.persist(r.model);
      } catch (x) {
        this.d.log(`bug: couldn't save taskbox's state: ${(x as Error).message}`);
        return { ...r, model: this.model, effects: [], refused: { why: `taskbox couldn't save its state (${(x as Error).message}): free disk space, then try again`, bug: true } };
      }
    }
    const before = this.model;
    this.model = r.model;
    for (const it of Object.values(r.model.items)) if (it.state !== before.items[it.id]?.state && (it.state === "running" || isFinal(it.state))) this.dropSecrets(it.id);
    for (const f of r.effects) queueMicrotask(() => void this.run(f));
    this.tellWatchers();
    return r;
  }

  // The turns run every TURN_MS while the Mac is awake: a longer gap since the last step is a sleep (or a clock
  // jump), so the engine hears of it before any other event, which might otherwise time out work that only
  // slept. Paired Macs are read again at once: none could answer while this Mac slept.
  private wake(): void {
    if (!this.stepped) return;
    const gap = this.now - this.stepped;
    this.stepped = this.now;
    if (gap <= WOKE_MS) return;
    const slept = gap - TURN_MS;
    this.d.log(`this Mac slept or its clock jumped: ${Math.round(slept / 1000)} s without a turn; every lease moves on by that`);
    this.apply({ type: "woke", slept });
    queueMicrotask(() => void this.readPeers());
  }

  private tellWatchers(): void {
    this.changes++;
    for (const w of this.watchers) w();
  }

  // A notice for the person: kept for the watch view (the latest NOTICES_KEPT), and logged.
  notice(text: string): void {
    this.notices.push({ id: `${this.now}-${++this.noticed}`, at: this.now, text });
    this.notices.splice(0, Math.max(0, this.notices.length - NOTICES_KEPT));
    this.d.notify(text);
    this.tellWatchers();
  }

  // A change asked for at this Mac's command line that only its person may make (one that lowers a safety
  // setting): Taskbox shows it, and asks for Touch ID or the Mac's password there; its answer comes back with
  // answerAsk. In memory only, one at a time, for ASK_PERSON_MS: the CLI waits for it, and a newer ask ends it.
  private asked?: { id: string; event: CommandBody; at: number; done: (a: Answer) => void };
  get asking(): { id: string; event: CommandBody; at: number } | undefined {
    return this.asked && { id: this.asked.id, event: this.asked.event, at: this.asked.at };
  }
  askPerson(event: CommandBody): Promise<Answer> {
    if (event.type !== "set-offers") return Promise.resolve({ ok: false, why: say("person.ask-only-offers"), code: "bad-request" });
    this.asked?.done({ ok: false, why: say("person.ask-replaced") });
    return new Promise((resolve) => {
      const id = randomBytes(8).toString("hex");
      const stop = this.d.clock.after(ASK_PERSON_MS, () => this.asked?.id === id && this.asked.done({ ok: false, why: say("person.no-answer", { mac: this.model.self.name }) }));
      this.asked = {
        id, event, at: this.now,
        done: (a) => {
          stop();
          if (this.asked?.id === id) this.asked = undefined;
          this.tellWatchers();
          resolve(a);
        },
      };
      this.tellWatchers();
    });
  }
  // Taskbox's answer to the ask: the person's proof, which the change is then made with, or why there is none.
  answerAsk(id: string, proof?: Proof, why?: string): Answer {
    const a = this.asked;
    if (!a || a.id !== id) return { ok: false, why: say("person.ask-gone") };
    const r = proof ? this.local(a.event, proof) : { ok: false as const, why: say("person.declined", { why: why || say("person.no-reason") }) };
    a.done(r);
    return r;
  }

  persist(m: Model): void {
    save(this.d.paths.state, m, this.shell);
  }

  // The engine's view, with the exact command each host job asking here would run, for the person who approves
  // it: private ones too, since they run as this Mac's account and nobody can say yes to what they can't see.
  view(): View {
    const v = view(this.model, this.now);
    const needsYou = v.needsYou.map((n) => {
      const it = n.id && n.mac === this.model.self.name ? this.model.items[n.id] : undefined;
      const command = it?.state === "asking" && it.kind === "host" ? commandLine(this.readPayload(it.id)) : "";
      return command ? { ...n, command } : n;
    });
    return { ...v, needsYou };
  }

  watch(f: () => void): () => void {
    this.watchers.add(f);
    return () => this.watchers.delete(f);
  }

  // A person's or agent's command at this Mac. proof: a person's yes, made by Taskbox.app (person.ts).
  local(body: CommandBody, proof?: Proof, payload?: Payload, token?: string): Answer {
    return this.command({ ...body, by: { mac: this.model.self.name, at: this.now } } as Command, proof, payload, token);
  }

  // This Mac's person key, as Taskbox.app reads it from its protected keychain, where it is pinned (keys.ts
  // appPersonKey, PersonKey.swift): never from a file. None while it is changed and not yet accepted.
  myPerson(): string | undefined {
    return this.d.person?.();
  }

  // The person key from before rc.6 hands over to this one (handover.ts). Each paired Mac is marked once as still
  // pinning the old key, then sent the statement as it next answers (peer.ts). Once none waits, or none can be
  // made, the statement and the old key's files go. Nobody paired: nothing needs signing, and they go at once.
  handovers(): void {
    const h = this.d.handover?.();
    if (!h) return;
    const paired = this.peers.paired();
    if (h.state === "due") {
      if (!paired.length) this.dropOldKey();
      return;
    }
    const mine = this.myPerson();
    if (h.state === "made" && !mine) return; // not read yet, or changed and not accepted: wait
    const bad = h.state === "made" ? handoverProblem(this.model.self.name, h.old, mine, h.sig) : undefined;
    if (bad) this.d.log(`this Mac's approval key handover can't be sent: ${bad}`);
    const lost = h.state === "lost" || !!bad;
    const mark = lost ? "lost" : mine!;
    if (this.shell.handover !== mark) {
      for (const p of paired) if (this.model.peers[p]!.handover !== "lost") this.apply({ type: "handover-due", peer: p, ...(lost ? { lost } : {}) });
      this.shell.handover = mark;
      this.persist(this.model);
    }
    if (lost || !paired.some((p) => this.model.peers[p]!.handover === "due")) this.dropOldKey();
  }

  private dropOldKey(): void {
    for (const f of HANDOVER_FILES) rmSync(join(this.d.paths.key, f), { force: true });
    delete this.shell.handover;
    this.persist(this.model);
    this.d.log("this Mac's approval key from before rc.6 is deleted: no paired Mac needs it any more");
  }

  // Whether a person at by.mac said yes, with Touch ID or the Mac's password there. Nothing a caller says counts
  // but the proof, here as from a paired Mac: every Mac's app makes a person key, so there is no other way.
  private person(c: Command, proof: unknown): string | undefined {
    const me = this.model.self.name;
    if (c.by.mac === me && this.model.facts.failing.includes("person-key")) return say("person.key-changed", { mac: me });
    const key = c.by.mac === me ? this.myPerson() : this.model.peers[c.by.mac]?.pairing === "paired" ? this.model.peers[c.by.mac]!.personKey : undefined;
    return proofProblem(c, proof, { box: me, mac: c.by.mac, key, now: this.now });
  }

  command(cmd: Command, proof?: unknown, payload?: Payload, token?: string): Answer {
    let c = cmd;
    // A set-offers proof is checked when it comes; the engine needs it only for a change that lowers safety.
    if (needsPerson(c) || (c.type === "set-offers" && proof !== undefined)) {
      const why = this.person(c, proof);
      if (why) return { ok: false, why, ...(proof === undefined ? { code: "needs-person" as const } : {}) };
      c = { ...c, by: { ...c.by, person: true } };
    }
    // A paired Mac's handover to its new person key: its old key's signature, with its person's yes there.
    if (c.type === "hand-over") {
      const why = handoverProblem(c.by.mac, c.old, c.new, c.sig);
      if (why) return { ok: false, why };
      c = { ...c, by: { ...c.by, person: true } };
    }
    const id = c.type === "submit" ? c.item.id : c.type === "serve" ? c.service.id : undefined;
    const fresh = id !== undefined && !this.model.items[id] && !this.model.services[id];
    if (c.type === "serve" && !!c.service.token !== (typeof token === "string" && token.length > 0)) return { ok: false, why: "a service with a token needs the token, and only then" };
    if (c.type !== "serve" && token !== undefined) return { ok: false, why: "only a service takes a token" };
    if (fresh && payload) {
      const why = this.savePayload(id!, payload, c.type === "submit", c.by.mac);
      if (why) return { ok: false, why };
    }
    const r = this.apply(c);
    if (r.refused) {
      if (fresh && payload && !this.model.items[id!] && !this.model.services[id!]) rmSync(this.itemDir(id!), { recursive: true, force: true });
      return { ok: false, why: r.refused.why, code: r.refused.code };
    }
    if (c.type === "serve" && token) this.tokens.set(c.service.id, token);
    if (fresh && c.type === "submit" && c.item.kind === "host") this.ran(c.by.mac, c.item.id, payload);
    return { ok: true, fired: r.fired, status: status(this.model, this.now) };
  }

  // Host work is a command on this Mac as its account: each one is in the log, and one from another Mac is
  // also shown in the menu, so the person here sees what paired Macs run.
  private ran(from: string, id: string, payload?: Payload): void {
    const cmd = Array.isArray(payload?.command) ? (payload.command as unknown[]).map(String).join(" ") : "";
    const it = this.model.items[id];
    // A private item's command is said nowhere: only that it runs.
    const what = it?.private ? `a private ${it.shape}` : cmd ? (cmd.length > 200 ? `${cmd.slice(0, 200)}…` : cmd) : "a workspace";
    const asking = it?.state === "asking"; // its Needs you entry shows it until a person answers
    const line = `${from === this.model.self.name ? "this Mac" : from} ${asking ? "asks to run" : "ran"}: ${what} (${id})`;
    if (from === this.model.self.name || asking) return this.d.log(line);
    this.notice(line);
  }

  // --- Diagnostics: about, VMs ---

  async about(): Promise<About> {
    const i = this.model.install;
    const mac = this.d.about ? await this.d.about().catch(() => UNREAD) : UNREAD;
    const about: About = {
      name: this.model.self.name,
      version: this.d.version,
      pid: process.pid,
      started: this.started,
      install: { state: i.state, version: i.version },
      ...mac,
    };
    return JSON.parse(scrub(JSON.stringify(about), this.tokens.values())) as About;
  }

  // Every VM of taskbox's here, and what it is for: a job, a service, a runner standing by for GitHub, or
  // nothing (leaked: taskbox deletes it). Ones the model expects but no executor sees yet show as expected.
  async vms(): Promise<VmRow[]> {
    const seen = new Map<string, VmSeen>();
    for (const x of this.d.executors) for (const v of (await x.vms?.().catch(() => [])) ?? []) if (!seen.has(v.name)) seen.set(v.name, v);
    const m = this.model;
    const owners = new Map<string, Omit<VmRow, "name" | "state">>();
    for (const i of Object.values(m.items)) if (i.vm && !isFinal(i.state)) owners.set(i.vm, { for: `${i.shape} ${i.id} (${i.kind}, from ${i.from}, ${i.state})`, item: i.id, since: i.startedAt ?? i.since });
    for (const v of Object.values(m.services)) if (v.vm && !owners.has(v.vm) && ["starting", "live", "closing"].includes(v.state)) owners.set(v.vm, { for: `service ${v.id} (from ${v.from}, ${v.state})`, service: v.id });
    for (const w of Object.values(m.warm)) if (!owners.has(w.vm)) owners.set(w.vm, { for: `a ${w.kind === "macos" ? "macOS" : "Linux"} runner standing by for GitHub jobs`, since: w.since });
    const names = new Set([...seen.keys(), ...owners.keys()]);
    return [...names].sort().map((name) => {
      const v = seen.get(name);
      return { name, state: v?.state ?? "expected", ...(v?.progress ? { progress: v.progress } : {}), ...(v?.pid ? { pid: v.pid } : {}), ...(owners.get(name) ?? { for: "nothing: no work owns it, so taskbox deletes it" }) };
    });
  }

  // The VMs a paired Mac sees: its own work's, and those no Mac's work owns (runners standing by, leaked
  // clones). Another Mac's job or service, and what it is, isn't listed to it.
  async vmsFor(asker: string, rows?: VmRow[]): Promise<VmRow[]> {
    const theirs = (r: VmRow) => (r.item ? this.model.items[r.item]?.from : r.service ? this.model.services[r.service]?.from : asker);
    return (rows ?? (await this.vms())).filter((r) => theirs(r) === asker);
  }

  // taskbox vm stop: the VM goes the way its owner ends, so the engine's model stays true. A job's VM: the job
  // is cancelled; a service's: it closes; a runner standing by, or one nothing owns: stopped and deleted, a clone
  // in progress included. Logged here, and shown to this Mac's person. by: the paired Mac that asked, whose own
  // cancel or close it is, so the engine judges it as from that Mac; without it, this Mac.
  async stopVm(vm: string, by?: By): Promise<{ ok: true; said: string } | { ok: false; why: string }> {
    const me = this.model.self.name;
    if (!OWN_VM.test(vm)) return { ok: false, why: `${vm} isn't one of taskbox's VMs (theirs are named tb-…); taskbox never touches any other` };
    const rows = await this.vms();
    const row = rows.find((r) => r.name === vm);
    if (!row) return { ok: false, why: `${me} has no VM ${vm}: taskbox vm list${by ? ` ${me}` : ""} shows them` };
    if (by && !(await this.vmsFor(by.mac, rows)).includes(row)) return { ok: false, why: `${vm} holds another Mac's work, so only that Mac or ${me} itself can stop it` };
    const who = by ? by.mac : "this Mac";
    const as = (body: CommandBody) => (by ? this.command({ ...body, by } as Command) : this.local(body));
    let said: string;
    if (row.item) {
      const a = as({ type: "cancel", id: row.item });
      if (!a.ok) return { ok: false, why: `${vm} runs ${row.item}, which can't be cancelled: ${a.why}` };
      said = `${vm} runs ${row.item}: cancelled it, and its VM is deleted as it ends`;
    } else if (row.service) {
      const a = as({ type: "close", id: row.service });
      if (!a.ok) return { ok: false, why: `${vm} holds the service ${row.service}, which can't be closed: ${a.why}` };
      said = `${vm} holds the service ${row.service}: closing it, and its VM is deleted as it closes`;
    } else {
      void this.run({ do: "stop-vm", vm, why: `stopped by ${who}` });
      said = `stopping and deleting ${vm} (${row.for})`;
    }
    this.notice(`${who} stopped ${vm}: ${row.for}`);
    return { ok: true, said };
  }

  // One diagnostic op on a paired Mac. A Mac whose version lacks it says so, with its version, rather than the
  // refusal an older Mac gives a message it doesn't know.
  // kind: the message that carries it, when that isn't the op's own (log-since rides on read-log).
  async remoteOp(peer: string, op: Op, body: Record<string, unknown> = {}, kind: Message["kind"] = op as Message["kind"]): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; why: string; code?: Code }> {
    const p = this.model.peers[peer];
    if (p?.pairing !== "paired") return { ok: false, why: say("peer.not-paired-here", { me: this.model.self.name, peer }), code: "not-paired" };
    if (p.read && this.peers.ops.has(peer) && !this.peers.ops.get(peer)?.includes(op)) return this.older(peer, op);
    const a = await this.send(peer, kind, body);
    // A Mac older than the op refuses its kind: by code, or, from one too old to send codes, in its words.
    const unknown = a.ok ? false : a.code ? a.code === "not-for-here" || a.code === "unknown-request" : /not a taskbox message for this Mac|isn't something .* takes/.test(a.why);
    if (!a.ok) return unknown ? this.older(peer, op) : { ok: false, why: a.why, code: a.code };
    return { ok: true, body: a.body };
  }

  private older(peer: string, op: Op): { ok: false; why: string } {
    const v = this.model.peers[peer]?.read?.status.version;
    return { ok: false, why: `${peer} runs ${v ? `taskbox ${v}` : "an older taskbox"}, which can't ${DOES[op]}. Update it: taskbox update, on ${peer} (or Update… in Taskbox's menu there).` };
  }

  // taskbox restart: at once when no work runs, or with now (what runs ends as interrupted); else at the first
  // turn with none. Logged and shown in the menu here.
  restart(by: string, now: boolean): { ok: true; said: string } | { ok: false; why: string } {
    const restart = this.d.restart;
    if (!restart) return { ok: false, why: `taskbox on ${this.model.self.name} isn't running as its LaunchAgent (it was started by hand), so it can't restart itself: stop it there and start it again` };
    const who = by === this.model.self.name ? "this Mac" : by;
    const running = [...Object.values(this.model.items).filter((i) => isActive(i.state)).map((i) => `${i.shape} ${i.id}`), ...Object.values(this.model.services).filter((v) => isOpenService(v.state)).map((v) => `service ${v.id}`)];
    const them = running.join(", ");
    const end = running.length > 1 ? "end" : "ends";
    if (!running.length || now) {
      this.notice(`${who} restarted taskbox${running.length ? `, ending ${them}` : ""}`);
      this.restartFor = undefined;
      // The answer goes first.
      this.d.clock.after(500, () => restart());
      return { ok: true, said: running.length ? `restarting taskbox now; ${them} ${end} as interrupted` : "restarting taskbox now" };
    }
    this.restartFor = by;
    this.notice(`${who} asked taskbox to restart: it does once ${them} ${end}`);
    return { ok: true, said: `taskbox restarts once ${them} ${end}. taskbox restart --now restarts it at once and ends ${running.length > 1 ? "them" : "it"}` };
  }

  // --- Each turn ---------------------------------------------------------------------------------------

  async turn(): Promise<void> {
    if (this.turning) return;
    this.turning = true;
    try {
      await this.observe();
      this.apply({ type: "tick" });
      if (this.restartFor && idle(this.model)) this.restart(this.restartFor, true);
      for (const id of this.tokens.keys()) if (!["starting", "live"].includes(this.model.services[id]?.state ?? "")) this.tokens.delete(id);
      for (const f of dropDamaged(this.d.paths.dir, this.now)) this.d.log(`deleted ${f}: a damaged state file is kept 30 days`);
    } finally {
      this.turning = false;
    }
  }

  private async observe(): Promise<void> {
    let f: Partial<Facts> & { addresses?: Record<string, boolean>; names?: Record<string, string> } = {};
    try {
      f = await this.d.host.facts();
    } catch (x) {
      this.d.log(`couldn't read this Mac's facts: ${(x as Error).message}`);
    }
    const vms: Facts["vms"] = [];
    let sawVms = false;
    for (const x of this.d.executors) {
      if (!x.observe) continue;
      try {
        const o = await x.observe(this.ctx);
        if (o.vms) (sawVms = true), vms.push(...o.vms);
      } catch (e) {
        this.d.log(`${x.name} couldn't list what runs: ${(e as Error).message}`);
      }
    }
    const { addresses, names, ...facts } = f;
    if (addresses) this.peers.saw(addresses, names);
    // The tailnet is read by address; the engine wants each paired Mac's name.
    if (facts.tailnet && addresses) facts.tailnet = { ...facts.tailnet, peers: Object.fromEntries(Object.entries(this.shell.addresses).map(([n, a]) => [n, addresses[host(a)] === true])) };
    const r = this.shell.starts;
    this.apply({
      type: "facts",
      facts: { ...facts, ...(sawVms ? { vms } : {}), beat: { until: this.now + BEAT_MS }, ...(r.length ? { restarts: { count: r.length, since: r[0]! } } : {}) },
    });
  }

  // --- Effects -----------------------------------------------------------------------------------------

  readonly ctx: ExecutorCtx = {
    now: () => this.now,
    item: (id) => this.model.items[id],
    service: (id) => this.model.services[id],
    payload: (id) => {
      const p = this.readPayload(id);
      const t = this.tokens.get(id);
      return p && t ? { ...p, token: t } : p;
    },
    dir: (id) => {
      const d = this.itemDir(id);
      mkdirSync(d, { recursive: true, mode: 0o700 });
      return d;
    },
    report: (f) => queueMicrotask(() => this.report(f)),
    log: (l) => this.d.log(l),
  };

  private report(f: WorkFact): void {
    if (!(WORK_FACTS as readonly string[]).includes(f.type)) return this.d.log(`bug: an executor reported ${f.type}, which isn't a work fact`);
    // A job's step names are its own text: any key or token in them is cut out before anyone sees them.
    if (f.type === "item-progress") {
      const p = f.progress;
      f = { ...f, progress: { ...p, steps: p.steps.map((s) => ({ ...s, name: this.secretless(s.name).slice(0, STEP_NAME_MAX) })), ...(p.text ? { text: this.secretless(p.text).slice(0, STEP_NAME_MAX) } : {}) } };
    }
    this.apply(f);
  }

  private async run(e: Effect): Promise<void> {
    try {
      if ((WORK_EFFECTS as readonly string[]).includes(e.do)) return await this.work(e as WorkEffect);
      switch (e.do) {
        case "log":
          return this.d.log(e.text);
        case "log-bug":
          return this.d.log(`bug: ${e.text}`);
        case "notify":
          return this.notice(e.text);
        case "ask-approval":
          // The request itself is in the view's "Needs you", with Approve and Deny, on every paired Mac.
          return this.d.log(`${e.id} from ${this.model.items[e.id]?.from ?? "?"} asks to run on ${this.model.self.name}`);
        case "show-code":
          return this.notice(`${e.asked ? `${e.peer} wants to pair with ${this.model.self.name}` : `Pairing with ${e.peer}`}. Code ${spaced(e.code)}: if ${e.peer} shows the same, approve in Taskbox on both Macs.`);
        case "pin-key":
        case "forget-key":
          return this.d.log(`${e.do === "pin-key" ? "trusts" : "forgot"} ${e.peer}'s key`);
        case "announce":
          return await this.peers.announce(e.what);
        case "tell":
          return void (await this.send(e.mac, "tell", { id: e.id, text: e.text }).catch(() => undefined));
        case "remove-folder":
          return rmSync(this.itemDir(e.id), { recursive: true, force: true });
        case "connect-github":
          if (!this.d.connect) return this.d.log("bug: nothing on this Mac connects GitHub; the connect runs out at its time");
          return await this.d.connect(e, (f) => queueMicrotask(() => this.apply(f)));
        default:
          return await this.d.lifecycle.handle(e, (f) => queueMicrotask(() => this.apply(f)));
      }
    } catch (x) {
      this.d.log(`bug: ${e.do} failed: ${(x as Error).message}`);
    }
  }

  private async work(e: WorkEffect): Promise<void> {
    const x = this.d.executors.find((k) => k.handles.includes(e.do) && (k.takes?.(e, this.ctx) ?? true));
    if (x) return x.handle(e, this.ctx);
    // Nothing here runs this kind: say so at once rather than leave it to its lease.
    if (e.do === "start-item") return this.report({ type: "item-start-failed", id: e.id, reason: "prestart" });
    if (e.do === "clean-up") return this.report({ type: "cleaned-up", id: e.id });
    if (e.do === "start-service") return this.report({ type: "service-start-failed", id: e.id, reason: "nothing on this Mac runs services" });
    if (e.do === "close-service") return this.report({ type: "service-closed", id: e.id });
    this.d.log(`bug: nothing on this Mac takes ${e.do}`);
  }

  private itemDir(id: string): string {
    return join(this.d.paths.items, id);
  }

  // The order, and the code's archive when it names one: the bytes that Mac sent ahead (upload.ts), checked
  // against the size and hash it names as they came, moved into the item's own folder. A job never names a path.
  private savePayload(id: string, p: Payload, job: boolean, from: string): string | undefined {
    const text = JSON.stringify(p);
    if (!p || typeof p !== "object" || Array.isArray(p) || text.length > PAYLOAD_MAX) return `what to run must be a JSON object of at most ${PAYLOAD_MAX / 1024} KB`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) return "an item id is 1 to 64 letters, digits, dots, dashes or underscores";
    const s = p.source as { size?: unknown; sha256?: unknown } | undefined;
    let staged: string | undefined;
    if (job && s !== undefined) {
      if (!s || typeof s !== "object" || archiveProblem(s.size, s.sha256)) return "a job's code is its archive's size and sha256, sent first (taskbox run does)";
      staged = this.staged(from, s.sha256 as string);
      let size = -1;
      try {
        size = statSync(staged).size;
      } catch {}
      if (size !== s.size) return `${from} didn't send the code's archive first, or it was over an hour ago: run it again`;
    }
    mkdirSync(this.itemDir(id), { recursive: true, mode: 0o700 });
    if (staged) renameSync(staged, join(this.itemDir(id), SOURCE_FILE));
    writeFileSync(join(this.itemDir(id), "payload.json"), text, { mode: 0o600 });
    return undefined;
  }

  // --- Bytes: code in, logs and outputs out -----------------------------------------------------------------

  // Code a Mac sent ahead of its job, by its hash, in a folder of that Mac's own.
  private staged(from: string, sha: string): string {
    return join(this.d.paths.dir, "uploads", from, `${sha}.tar`);
  }

  // Somewhere for a Mac's code to stream to, or why not.
  incoming(from: string, size: unknown, sha: unknown): Incoming | string {
    const why = archiveProblem(size, sha);
    if (why) return why;
    sweep(join(this.d.paths.dir, "uploads"), this.now);
    const file = this.staged(from, sha as string);
    const me = this.model.self.name;
    const full = stagingProblem(file, size as number, { me, ...(from !== me ? { peer: from } : {}) });
    return full ?? new Incoming(file, size as number, sha as string);
  }

  // Code staged here for a job on a paired Mac: sent on there, beside a signed message naming it, then dropped here.
  async forward(peer: string, sha: string, size: number): Promise<{ ok: true } | { ok: false; why: string; code?: Code }> {
    const file = this.staged(this.model.self.name, sha);
    try {
      const address = this.shell.addresses[peer];
      if (!address || this.model.peers[peer]?.pairing !== "paired") return { ok: false, why: say("peer.not-paired-here", { me: this.model.self.name, peer }), code: "not-paired" };
      const env = await seal(this.d.key, { kind: "upload", from: this.model.self.name, to: peer, at: this.now, body: { size, sha256: sha } });
      let raw: unknown;
      try {
        raw = await this.d.transport.upload(address, env, file, bytesMs(size));
      } catch (x) {
        return { ok: false, why: `${peer} didn't take the code: ${(x as Error).message}` };
      }
      const r = this.peers.answerOf(peer, env, raw);
      return r.ok ? { ok: true } : r;
    } finally {
      rmSync(file, { force: true });
    }
  }


  // Who may read an item's log and outputs: the Mac that placed it, and this box itself; a private item's, only
  // the Mac that placed it (a private GitHub job's stay on GitHub). A GitHub job came from no paired Mac.
  private readable(id: string, asker: string): string | undefined {
    const it = this.model.items[id];
    const me = this.model.self.name;
    if (!it || (asker !== me && (it.from !== asker || it.github))) return `${me} holds no ${id} from ${asker}`;
    if (it.private && it.from !== asker) {
      const stop = isFinal(it.state) ? "" : ` To stop it: taskbox job cancel ${id}`;
      return it.from === "github" ? `${id} is private: its log stays on GitHub.${stop}` : `${id} is private: only ${it.from}, which sent it, can read its log and outputs.${stop}`;
    }
    return undefined;
  }

  // The item's log from offset, and where it stands.
  // streams: stderr lines keep their mark (ERR, work/folder.ts), for taskbox exec.
  logOf(id: string, offset: number, asker = this.model.self.name, streams = false): LogChunk {
    const no = this.readable(id, asker);
    if (no) return { ok: false, why: no };
    const it = this.model.items[id]!;
    const log = folderIn(this.itemDir(id)).log;
    const from = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    if (it.filesGone && from === 0) return { ok: false, why: filesGone(it) };
    const size = sizeOf(log);
    const c = chunkOf(log, from);
    // A private job's log goes once the Mac that sent it has read it to its end, after the job ended. A read that
    // starts past the end (job show's) brings none of it, so it isn't one.
    if (it.private && isFinal(it.state) && from <= size && c.offset >= size) rmSync(log, { force: true });
    return { ok: true, text: streams ? c.text : plainLog(c.text), offset: c.offset, state: it.state, ...(it.reason ? { reason: it.reason } : {}), final: isFinal(it.state), ...(it.progress ? { progress: it.progress } : {}) };
  }

  // The item's outputs archive here, or why there is none. private: the sender says once they have arrived
  // (outputsGot), and they go.
  outputsOf(id: string, asker = this.model.self.name): { ok: true; file: string; private?: true } | { ok: false; why: string } {
    const no = this.readable(id, asker);
    if (no) return { ok: false, why: no };
    const it = this.model.items[id]!;
    const file = folderIn(this.itemDir(id)).outputs;
    if (existsSync(file)) return { ok: true, file, ...(it.private ? { private: true as const } : {}) };
    if (!isFinal(it.state)) return { ok: false, why: `${id} is ${it.state}: its outputs come back once it ends` };
    if (it.filesGone) return { ok: false, why: filesGone(it) };
    if (it.private) return { ok: false, why: `${id}'s outputs aren't on ${this.model.self.name}: it is private, so they went once they were fetched, or 24 h after it ended. If it left nothing in out/, there were none` };
    return { ok: false, why: `${id} left nothing in its out/ folder, so there are no outputs to bring back: a job's outputs are the files its command writes into out/` };
  }

  // Text with every key and token cut out, the open services' own tokens included.
  secretless(text: string): string {
    return scrub(text, this.tokens.values());
  }

  // This Mac's log: its last lines, its lines since a time, or what came after an offset; any secret cut out.
  ownLog(want: LogWant = { lines: 100 }): LogRead {
    const r = readLog(this.d.paths.log, want);
    return { ...r, text: this.secretless(r.text) };
  }

  // A paired Mac's own log. Its last 100 lines work with any version; by time or from an offset needs log-since.
  async peerLog(peer: string, want: LogWant = { lines: 100 }): Promise<({ ok: true } & LogRead) | { ok: false; why: string }> {
    const a = "lines" in want ? await this.send(peer, "read-log", { offset: 0, lines: want.lines }) : await this.remoteOp(peer, "log-since", "since" in want ? { since: want.since } : { offset: want.offset, follow: true }, "read-log");
    if (!a.ok) return { ok: false, why: a.why };
    const b = a.body;
    if (!("lines" in want) && typeof b.end !== "number") return this.older(peer, "log-since");
    return { ok: true, text: String(b.tail ?? ""), end: typeof b.end === "number" ? b.end : 0, ...(b.cut === true ? { cut: true } : {}) };
  }

  // A paired Mac's item log; streams as for logOf.
  async remoteLog(peer: string, id: string, offset: number, streams = false): Promise<LogChunk> {
    const a = await this.send(peer, "read-log", { id, offset, ...(streams ? { streams } : {}) });
    if (!a.ok) return { ok: false, why: a.why };
    const b = a.body;
    if (typeof b.text !== "string" || typeof b.offset !== "number" || typeof b.state !== "string") return { ok: false, why: `${peer} answered a log taskbox can't read` };
    // A checklist taskbox can't read is left out: an older Mac sends none.
    const progress = b.progress && typeof b.progress === "object" && !progressProblem(b.progress as JobProgress) ? { progress: b.progress as JobProgress } : {};
    return { ok: true, text: b.text, offset: b.offset, state: b.state, ...(typeof b.reason === "string" ? { reason: b.reason } : {}), final: b.final === true, ...progress };
  }

  // The sender has a private job's outputs where it asked for them: they leave this Mac. Only once they have
  // arrived, so a fetch that broke off, or didn't unpack, can be tried again (until 24 h after it ended).
  outputsGot(id: string, asker = this.model.self.name): { ok: true } | { ok: false; why: string } {
    const no = this.readable(id, asker);
    if (no) return { ok: false, why: no };
    const it = this.model.items[id]!;
    if (it.private && isFinal(it.state)) rmSync(folderIn(this.itemDir(id)).outputs, { force: true });
    return { ok: true };
  }

  // A paired Mac's item outputs, fetched into this Mac's folder and checked against the size and hash it signed.
  async fetchOutputs(peer: string, id: string): Promise<{ ok: true; file: string; private?: true } | { ok: false; why: string; code?: Code }> {
    const address = this.shell.addresses[peer];
    if (!address || this.model.peers[peer]?.pairing !== "paired") return { ok: false, why: say("peer.not-paired-here", { me: this.model.self.name, peer }), code: "not-paired" };
    const dir = join(this.d.paths.dir, "fetched");
    sweep(dir, this.now, 0);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${peer}-${id}.tar`);
    const env = await seal(this.d.key, { kind: "outputs", from: this.model.self.name, to: peer, at: this.now, body: { id } });
    let raw: unknown;
    try {
      raw = await this.d.transport.download(address, env, file, bytesMs(2 * 1024 ** 3));
    } catch (x) {
      rmSync(file, { force: true });
      return { ok: false, why: `${peer} didn't send ${id}'s outputs: ${(x as Error).message}` };
    }
    const a = this.peers.answerOf(peer, env, raw);
    if (!a.ok) return rmSync(file, { force: true }), a;
    const got = await hashFile(file).catch(() => undefined);
    if (!got || got.size !== a.body.size || got.sha256 !== a.body.sha256) return rmSync(file, { force: true }), { ok: false, why: `${id}'s outputs from ${peer} don't match the size and sha256 it signed: try again` };
    return { ok: true, file, ...(a.body.private === true ? { private: true as const } : {}) };
  }

  // Once the work runs, or ends without running, its secrets have been delivered or never will be: they leave the
  // disk. A private item's command and variables go with them: what it runs is kept nowhere.
  private dropSecrets(id: string): void {
    const p = this.readPayload(id);
    const priv = this.model.items[id]?.private === true;
    if (!p || (p.secrets === undefined && !(priv && ((Array.isArray(p.command) && p.command.length) || p.env !== undefined)))) return;
    const { secrets: _, ...kept } = p;
    const rest = priv ? { ...kept, command: [], env: undefined } : kept;
    try {
      writeFileSync(join(this.itemDir(id), "payload.json"), JSON.stringify(rest), { mode: 0o600 });
    } catch (x) {
      this.d.log(`bug: ${id}'s secrets couldn't be removed from its order: ${(x as Error).message}`);
    }
  }

  private readPayload(id: string): Payload | undefined {
    try {
      return JSON.parse(readFileSync(join(this.itemDir(id), "payload.json"), "utf8")) as Payload;
    } catch {
      return undefined;
    }
  }

  // --- Between Macs: peer.ts ----------------------------------------------------------------------------

  readonly peers: Peers = new Peers(this);
  hello = (): Record<string, unknown> => this.peers.hello();
  receive = (raw: unknown, from: string): Promise<Reply> => this.peers.receive(raw, from);
  receiveUpload = (raw: unknown, body: AsyncIterable<Uint8Array>): Promise<Reply> => this.peers.receiveUpload(raw, body);
  receiveDownload = (raw: unknown) => this.peers.receiveDownload(raw);
  send = (peer: string, kind: Message["kind"], body: Record<string, unknown>): Promise<Sent> => this.peers.send(peer, kind, body);
  readPeers = (): Promise<void> => this.peers.readPeers();
  readPeer = (peer: string): Promise<string | undefined> => this.peers.readPeer(peer);
  remote = (peer: string, body: CommandBody, proof?: Proof, payload?: Payload, token?: string): Promise<Answer> => this.peers.remote(peer, body, proof, payload, token);
  pair = (address: string) => this.peers.pair(address);
  confirm = (peer: string, code: string, proof?: Proof): Answer => this.peers.confirm(peer, code, proof);
  pairing = () => this.peers.pairing();

  // Facts the CLI's setup reports (the account, a step) go through here, like any other event.
  fact(f: Fact): Answer {
    const r = this.apply(f);
    return r.refused ? { ok: false, why: r.refused.why } : { ok: true, fired: r.fired };
  }

}

// A host job's command as a shell would read it: each word quoted when it holds anything but plain characters.
// Cut past COMMAND_SHOWN characters, saying how much more there is. Made plain where it is shown (plain.ts, Plain.swift).
export const COMMAND_SHOWN = 2_000;
export function commandLine(p: Payload | undefined): string {
  const words = Array.isArray(p?.command) ? (p.command as unknown[]).map(String) : [];
  const line = words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`)).join(" ");
  return line.length > COMMAND_SHOWN ? `${line.slice(0, COMMAND_SHOWN)}… (${line.length - COMMAND_SHOWN} more characters)` : line;
}
