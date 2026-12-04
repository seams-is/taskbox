// The background process: it owns this Mac's one engine model. It loads it (recovering after a crash, power
// cut or reboot as state-machine.md's S2/S3 row says), feeds the engine time, observed facts and events, saves
// each change atomically before anything acts on it, and hands the effects to the executors, the network or
// the install's own handlers. Nothing else changes the model: the CLI and peers send events here.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../clock.ts";
import {
  type By, type Command, create, type Effect, type Event, type Facts, type Fact, type Model, PROTOCOL, READ_EVERY_MS, type Result, RESTARTS_WINDOW_MS, status, step, stored, view, type View,
} from "../engine/index.ts";
import { type Executor, type ExecutorCtx, type Payload, PAYLOAD_MAX, WORK_EFFECTS, WORK_FACTS, type WorkEffect, type WorkFact } from "./effects.ts";
import type { DeviceKey } from "./keys.ts";
import { writeMarker } from "./update/marker.ts";
import { freshShell, load, type Paths, save, type ShellRecord } from "./store.ts";
import { code as pairCode, commit, type Envelope, type Message, open, seal, Seen, signedBy } from "./wire.ts";
import { randomBytes } from "node:crypto";

export const TURN_MS = 5_000; // facts and a tick: the clock moves leases, timeouts and starts
export const BEAT_MS = 60_000; // the agent's own heartbeat reaches this far; a stalled loop reads Failing after it plus grace
export const READ_TIMEOUT_MS = 20_000; // a peer read gives up after this (peers.ts)
export const PLACE_RETRY_MS = 2 * 60_000; // a lost placement reply is retried with the same id this long (3.3)
const PLACE_EVERY_MS = 5_000;

// What the agent reads from this Mac. All of it read-only: taskbox changes no macOS setting.
export interface Host {
  facts(): Promise<Partial<Facts> & { addresses?: Record<string, boolean> }>;
  boot(): Promise<string>; // kern.boottime: tells a crash restart from a reboot
}

// How Macs reach each other: a signed envelope out, the signed reply back. Throws when the Mac isn't reached.
export interface Transport {
  post(address: string, e: Envelope, timeoutMs: number): Promise<unknown>;
  hello(address: string, timeoutMs: number): Promise<unknown>;
}

// The install's own effects: the updater, the installer's removal and the app's windows. See lifecycle.ts.
export interface Lifecycle {
  handle(e: Effect, report: (f: Fact) => void): Promise<void>;
}

export interface AgentDeps {
  paths: Paths;
  clock: Clock;
  self: { name: string; uid: number };
  version: string;
  key: DeviceKey;
  host: Host;
  transport: Transport;
  executors: Executor[];
  lifecycle: Lifecycle;
  notify(text: string): void;
  log(line: string): void;
  // Judges a command before the engine sees it, from here or a paired Mac (the updater: what "verified" means).
  vet?(c: Command): Command | string;
}

export type CommandBody = Command extends infer C ? (C extends { by: By } ? Omit<C, "by"> : never) : never;
export type Answer = { ok: true; fired: string[]; status?: ReturnType<typeof status> } | { ok: false; why: string; unsure?: boolean };

interface Pending {
  theirKey: string;
  address: string;
  theirCommit?: string;
  myNonce?: string;
  at: number;
}

export class Agent {
  model!: Model;
  shell!: ShellRecord;
  private seen = new Seen();
  private pending = new Map<string, Pending>(); // pairing under way, by the other Mac's name
  private watchers = new Set<(v: View) => void>();
  private stops: (() => void)[] = [];
  private turning = false;
  private shown = ""; // the last view sent to watchers: they hear only of changes
  // Each open service's tunnel token, in memory only: never on disk, and gone with the process (a restart
  // fails the service as interrupted anyway). Dropped once the service ends.
  private tokens = new Map<string, string>();

  constructor(readonly d: AgentDeps) {}

  get now(): number {
    return this.d.clock.now();
  }

  // Load or create, then recovery: the update marker's phase is in the model, so agent-started lets the engine
  // fail what was interrupted (W14), sweep leaked VMs and re-ask for the step an update or removal was in.
  async start(o: { loop?: boolean } = {}): Promise<void> {
    mkdirSync(this.d.paths.dir, { recursive: true, mode: 0o700 });
    const got = load(this.d.paths.state, this.d.self, this.d.version, this.now);
    this.model = got?.model ?? create(this.d.self, this.d.version);
    this.shell = got?.shell ?? freshShell();
    const boot = await this.d.host.boot().catch(() => "");
    if (this.shell.running && boot && this.shell.boot === boot) this.shell.starts.push(this.now);
    this.shell.starts = this.shell.starts.filter((t) => this.now - t <= RESTARTS_WINDOW_MS);
    this.shell.running = true;
    this.shell.boot = boot;
    this.persist(this.model);
    await this.observe();
    const alive = (await Promise.all(this.d.executors.map((x) => x.alive(this.ctx).catch(() => [] as string[])))).flat();
    this.apply({ type: "agent-started", version: this.d.version, alive });
    if (o.loop !== false) {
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

  // The only way the model changes. Saved before any effect runs, so a crash between the two re-asks
  // for the effect at the next start rather than losing the change.
  apply(e: Event): Result {
    const r = step(this.model, e, this.now);
    if (r.refused) {
      if (r.refused.bug) this.d.log(`bug: ${e.type} refused: ${r.refused.why}`);
      return r;
    }
    const changed = JSON.stringify(stored(r.model)) !== JSON.stringify(stored(this.model));
    if (changed) {
      try {
        this.persist(r.model);
      } catch (x) {
        this.d.log(`bug: couldn't save taskbox's state: ${(x as Error).message}`);
        return { ...r, model: this.model, effects: [], refused: { why: `taskbox couldn't save its state (${(x as Error).message}): free disk space, then try again`, bug: true } };
      }
    }
    this.model = r.model;
    for (const f of r.effects) queueMicrotask(() => void this.run(f));
    if (this.watchers.size) {
      const v = this.view();
      const text = JSON.stringify(v);
      if (text !== this.shown) {
        this.shown = text;
        for (const w of this.watchers) w(v);
      }
    }
    return r;
  }

  private persist(m: Model): void {
    save(this.d.paths.state, m, this.shell);
  }

  view(): View {
    return view(this.model, this.now);
  }

  watch(f: (v: View) => void): () => void {
    this.shown = "";
    this.watchers.add(f);
    return () => this.watchers.delete(f);
  }

  // A person's or agent's command at this Mac.
  local(body: CommandBody, person: boolean, payload?: Payload, token?: string): Answer {
    return this.command({ ...body, by: { mac: this.model.self.name, at: this.now, person } } as Command, payload, token);
  }

  private command(cmd: Command, payload?: Payload, token?: string): Answer {
    const c = this.d.vet ? this.d.vet(cmd) : cmd;
    if (typeof c === "string") return { ok: false, why: c };
    const id = c.type === "submit" ? c.item.id : c.type === "serve" ? c.service.id : undefined;
    const fresh = id !== undefined && !this.model.items[id] && !this.model.services[id];
    if (c.type === "serve" && !!c.service.token !== (typeof token === "string" && token.length > 0)) return { ok: false, why: "a service with a token needs the token, and only then" };
    if (c.type !== "serve" && token !== undefined) return { ok: false, why: "only a service takes a token" };
    if (fresh && payload) {
      const why = this.savePayload(id!, payload);
      if (why) return { ok: false, why };
    }
    const r = this.apply(c);
    if (r.refused) {
      if (fresh && payload && !this.model.items[id!] && !this.model.services[id!]) rmSync(this.itemDir(id!), { recursive: true, force: true });
      return { ok: false, why: r.refused.why };
    }
    if (c.type === "serve" && token) this.tokens.set(c.service.id, token);
    return { ok: true, fired: r.fired, status: status(this.model, this.now) };
  }

  // --- Each turn ---------------------------------------------------------------------------------------

  async turn(): Promise<void> {
    if (this.turning) return;
    this.turning = true;
    try {
      await this.observe();
      this.apply({ type: "tick" });
      for (const id of this.tokens.keys()) if (!["starting", "live"].includes(this.model.services[id]?.state ?? "")) this.tokens.delete(id);
    } finally {
      this.turning = false;
    }
  }

  private async observe(): Promise<void> {
    let f: Partial<Facts> & { addresses?: Record<string, boolean> } = {};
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
    const { addresses, ...facts } = f;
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
          return this.d.notify(e.text);
        case "ask-approval":
          return this.d.notify(`${e.id} from ${this.model.items[e.id]?.from ?? "?"} asks to run on ${this.model.self.name}: taskbox approve ${e.id}`);
        case "show-code":
          return this.d.notify(`Pairing with ${e.peer}: the code is ${e.code}. Check it shows the same there.`);
        case "pin-key":
        case "forget-key":
          return this.d.log(`${e.do === "pin-key" ? "trusts" : "forgot"} ${e.peer}'s key`);
        case "announce":
          return await this.announce(e.what);
        case "tell":
          return void (await this.send(e.mac, "tell", { id: e.id, text: e.text }).catch(() => undefined));
        case "send-cancel": {
          const a = await this.send(e.peer, "command", { event: { type: "cancel", id: e.id } });
          if (a.ok || /cancelled|done|failed|denied|no item/.test(a.why)) this.apply({ type: "cancel-delivered", peer: e.peer, id: e.id });
          return;
        }
        case "write-marker":
          return writeMarker(this.d.paths.marker, { to: e.to, from: e.from, since: e.since });
        case "delete-marker":
          return rmSync(this.d.paths.marker, { force: true });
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

  private savePayload(id: string, p: Payload): string | undefined {
    const text = JSON.stringify(p);
    if (!p || typeof p !== "object" || Array.isArray(p) || text.length > PAYLOAD_MAX) return `what to run must be a JSON object of at most ${PAYLOAD_MAX / 1024} KB`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) return "an item id is 1 to 64 letters, digits, dots, dashes or underscores";
    mkdirSync(this.itemDir(id), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.itemDir(id), "payload.json"), text, { mode: 0o600 });
    return undefined;
  }

  private readPayload(id: string): Payload | undefined {
    try {
      return JSON.parse(readFileSync(join(this.itemDir(id), "payload.json"), "utf8")) as Payload;
    } catch {
      return undefined;
    }
  }

  // --- Between Macs: out ---------------------------------------------------------------------------------

  private paired(): string[] {
    return Object.values(this.model.peers).filter((p) => p.pairing === "paired").map((p) => p.name);
  }

  private async announce(what: string): Promise<void> {
    await Promise.all(this.paired().map((p) => this.send(p, "announce", { what }).catch(() => undefined)));
  }

  // Sends one signed message to a paired Mac and opens its signed reply. A reply signed by another key than
  // the pinned one is returned with that key, for P5; nothing in it is acted on.
  async send(peer: string, kind: Message["kind"], body: Record<string, unknown>): Promise<{ ok: true; key: string; body: Record<string, unknown> } | { ok: false; why: string; unreached?: boolean }> {
    const address = this.shell.addresses[peer];
    if (!address) return { ok: false, why: `taskbox doesn't know where ${peer} is: pair again` };
    const env = await seal(this.d.key, { kind, from: this.model.self.name, to: peer, at: this.now, body });
    const id = (JSON.parse(env.m) as Message).id;
    let raw: unknown;
    try {
      raw = await this.d.transport.post(address, env, READ_TIMEOUT_MS);
    } catch (x) {
      return { ok: false, unreached: true, why: `${peer} didn't answer: ${(x as Error).message}` };
    }
    const signer = signedBy(raw as Envelope);
    const o = open(raw, this.model.self.name, this.now, () => signer);
    if (!o.ok) return { ok: false, why: `${peer}'s answer: ${o.why}` };
    if (o.m.kind !== "reply" || o.m.re !== id || o.m.from !== peer) return { ok: false, why: `${peer}'s answer isn't for this request` };
    const pinned = this.model.peers[peer]?.key;
    if (o.key !== pinned) {
      if (kind === "status") return { ok: true, key: o.key, body: o.m.body };
      return { ok: false, why: `${peer} answered with a key ${this.model.self.name} doesn't trust` };
    }
    if (typeof o.m.body.refused === "string") return { ok: false, why: o.m.body.refused };
    return { ok: true, key: o.key, body: o.m.body };
  }

  // Each paired Mac's status, every 15 s. Silence changes nothing: Reach is computed from the last answer's age.
  async readPeers(): Promise<void> {
    await Promise.all(this.paired().map((p) => this.readPeer(p)));
  }

  async readPeer(peer: string): Promise<void> {
    const a = await this.send(peer, "status", {});
    if (!a.ok) {
      // Its own signed word that this Mac isn't paired there (P4: told removed).
      if (/isn't paired with/.test(a.why) && !a.unreached) this.apply({ type: "peer-removed", peer });
      return;
    }
    const s = a.body.status as ReturnType<typeof status> | undefined;
    const protocol = typeof a.body.protocol === "number" ? a.body.protocol : 0;
    if (!s || typeof s !== "object" || s.name !== peer) return this.d.log(`${peer} answered a status taskbox can't read`);
    this.apply({ type: "peer-answered", peer, key: a.key, protocol, status: s });
  }

  // A command for a paired Mac, signed here. A placement whose reply is lost is retried with the same id
  // for 2 min; the box answers "already have it", so the item exists once or not at all (3.3).
  // A token rides in the signed body, over the tailnet only, which WireGuard encrypts.
  async remote(peer: string, body: CommandBody, person: boolean, payload?: Payload, token?: string): Promise<Answer> {
    const until = this.now + PLACE_RETRY_MS;
    for (;;) {
      const a = await this.send(peer, "command", { event: body, person, ...(payload ? { payload } : {}), ...(token !== undefined ? { token } : {}) });
      if (a.ok) {
        void this.readPeer(peer);
        return { ok: true, fired: Array.isArray(a.body.fired) ? (a.body.fired as string[]) : [], status: a.body.status as ReturnType<typeof status> };
      }
      if (!a.unreached || body.type !== "submit" || this.now >= until) {
        if (a.unreached && body.type === "submit") return { ok: false, unsure: true, why: `Not sure ${peer} got ${body.item.id}: taskbox job show ${body.item.id} ${peer} when it's back` };
        return { ok: false, why: a.why };
      }
      await this.d.clock.sleep(PLACE_EVERY_MS);
    }
  }

  // --- Between Macs: in ----------------------------------------------------------------------------------

  // What an unpaired Mac may read: enough to add this one (setup's step), nothing about its work.
  hello(): Record<string, unknown> {
    const s = status(this.model, this.now);
    return { taskbox: 1, name: this.model.self.name, protocol: PROTOCOL, version: this.model.install.version, install: s.install, ...(s.setup ? { setup: s.setup } : {}) };
  }

  async receive(raw: unknown, from: string): Promise<Envelope> {
    const me = this.model.self.name;
    let peek: Message | undefined;
    try {
      peek = JSON.parse((raw as Envelope).m) as Message;
    } catch {}
    const keyOf = (m: Message): string | undefined => {
      if (m.kind === "pair-ask") return typeof m.key === "string" && m.key === signedBy(raw as Envelope) ? m.key : undefined;
      if (m.kind === "pair-reveal") return this.pending.get(m.from)?.theirKey;
      const p = this.model.peers[m.from];
      return p?.pairing === "paired" ? p.key : undefined;
    };
    // Paired on this side's screen but not confirmed here yet: say so, so the other Mac doesn't take it for unpaired.
    if (peek && peek.kind !== "pair-ask" && peek.kind !== "pair-reveal" && this.model.peers[peek.from]?.pairing === "pairing")
      return seal(this.d.key, { kind: "reply", from: me, to: peek.from, at: this.now, re: peek.id, body: { refused: `${me} is still pairing with ${peek.from}: confirm the code on ${me}` } });
    const o = open(raw, me, this.now, keyOf);
    const reply = (body: Record<string, unknown>, extra: Partial<Message> = {}) =>
      seal(this.d.key, { kind: "reply", from: me, to: peek && typeof peek.from === "string" ? peek.from : "?", at: this.now, re: peek?.id ?? "", body, ...extra });
    if (!o.ok) return reply({ refused: o.why });
    if (!this.seen.fresh(o.m.id, this.now)) return reply({ refused: "this message was already used" });
    const m = o.m;
    switch (m.kind) {
      case "status":
        return reply({ protocol: PROTOCOL, status: status(this.model, this.now) });
      case "command": {
        const ev = m.body.event as CommandBody | undefined;
        if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return reply({ refused: "not a command" });
        const payload = m.body.payload as Payload | undefined;
        const token = typeof m.body.token === "string" ? m.body.token : undefined;
        const a = this.command({ ...ev, by: { mac: m.from, key: o.key, at: m.at, person: m.body.person === true } } as Command, payload, token);
        return reply(a.ok ? { fired: a.fired, status: a.status } : { refused: a.why });
      }
      case "announce":
        if (m.body.what === "removed") this.apply({ type: "peer-removed", peer: m.from });
        else void this.readPeer(m.from);
        return reply({});
      case "tell":
        this.d.notify(`${m.from}: ${String(m.body.id).slice(0, 64)}: ${String(m.body.text).slice(0, 200)}`);
        return reply({});
      case "pair-ask": {
        if (typeof m.body.commit !== "string" || !/^[0-9a-f]{64}$/.test(m.body.commit)) return reply({ refused: "not a pairing request" });
        if (this.pending.size >= 4) return reply({ refused: `${me} is already pairing: try again in 5 min` });
        const myNonce = randomBytes(16).toString("hex");
        this.pending.set(m.from, { theirKey: o.key, address: from, theirCommit: m.body.commit, myNonce, at: this.now });
        this.d.clock.after(5 * 60_000, () => this.pending.get(m.from)?.myNonce === myNonce && this.pending.delete(m.from));
        return reply({ nonce: myNonce }, { key: this.d.key.key });
      }
      case "pair-reveal": {
        const p = this.pending.get(m.from)!;
        const nonce = m.body.nonce;
        if (typeof nonce !== "string" || commit(p.theirKey, nonce) !== p.theirCommit) return reply({ refused: "the pairing request didn't match what it promised" });
        const c = pairCode({ key: p.theirKey, nonce }, { key: this.d.key.key, nonce: p.myNonce! });
        const r = this.apply({ type: "pair-asked", peer: m.from, code: c });
        return reply(r.refused ? { refused: r.refused.why } : {});
      }
      default:
        return reply({ refused: `${m.kind} isn't something ${me} takes` });
    }
  }

  // --- Pairing, from this side ---------------------------------------------------------------------------

  // Asks the Mac at address to pair: commit, its nonce, reveal. Both Macs then show the same six digits.
  async pair(address: string): Promise<{ ok: true; peer: string; code: string } | { ok: false; why: string }> {
    let hi: Record<string, unknown>;
    try {
      hi = (await this.d.transport.hello(address, READ_TIMEOUT_MS)) as Record<string, unknown>;
    } catch (x) {
      return { ok: false, why: `nothing answered at ${address}: is taskbox running there? (${(x as Error).message})` };
    }
    const peer = hi?.name;
    if (hi?.taskbox !== 1 || typeof peer !== "string") return { ok: false, why: `${address} isn't taskbox` };
    if (peer === this.model.self.name) return { ok: false, why: "that's this Mac" };
    const mine = randomBytes(16).toString("hex");
    const ask = await seal(this.d.key, { kind: "pair-ask", from: this.model.self.name, to: peer, at: this.now, key: this.d.key.key, body: { commit: commit(this.d.key.key, mine) } });
    const askId = (JSON.parse(ask.m) as Message).id;
    let raw: unknown;
    try {
      raw = await this.d.transport.post(address, ask, READ_TIMEOUT_MS);
    } catch (x) {
      return { ok: false, why: `${peer} didn't answer: ${(x as Error).message}` };
    }
    const o = open(raw, this.model.self.name, this.now, (m) => (typeof m.key === "string" && m.key === signedBy(raw as Envelope) ? m.key : undefined));
    if (!o.ok) return { ok: false, why: o.why };
    if (o.m.re !== askId || o.m.from !== peer) return { ok: false, why: `${peer}'s answer isn't for this request` };
    if (typeof o.m.body.refused === "string") return { ok: false, why: o.m.body.refused };
    const theirs = o.m.body.nonce;
    if (typeof theirs !== "string" || !/^[0-9a-f]{32}$/.test(theirs)) return { ok: false, why: `${peer} didn't answer a pairing request` };
    const reveal = await seal(this.d.key, { kind: "pair-reveal", from: this.model.self.name, to: peer, at: this.now, body: { nonce: mine } });
    try {
      const back = await this.d.transport.post(address, reveal, READ_TIMEOUT_MS);
      const r = open(back, this.model.self.name, this.now, () => o.key);
      if (!r.ok) return { ok: false, why: r.why };
      if (typeof r.m.body.refused === "string") return { ok: false, why: r.m.body.refused };
    } catch (x) {
      return { ok: false, why: `${peer} didn't answer: ${(x as Error).message}` };
    }
    const c = pairCode({ key: this.d.key.key, nonce: mine }, { key: o.key, nonce: theirs });
    const a = this.local({ type: "pair", peer, code: c }, true);
    if (!a.ok) return { ok: false, why: a.why };
    this.pending.set(peer, { theirKey: o.key, address, at: this.now });
    this.d.clock.after(5 * 60_000, () => this.pending.get(peer)?.theirKey === o.key && this.pending.delete(peer));
    return { ok: true, peer, code: c };
  }

  // The person typed the code the other Mac shows. Only then is its key pinned and its address kept.
  confirm(peer: string, theirCode: string, person: boolean): Answer {
    const p = this.pending.get(peer);
    if (!p) return { ok: false, why: `${this.model.self.name} isn't pairing with ${peer}: start again with taskbox pair` };
    const a = this.local({ type: "confirm-code", peer, theirCode, key: p.theirKey }, person);
    if (a.ok || this.model.peers[peer]?.pairing !== "pairing") this.pending.delete(peer);
    if (a.ok && this.model.peers[peer]?.pairing !== "paired") return { ok: false, why: `The codes don't match, so nothing was paired. Start again with taskbox pair, and check the code on ${peer}.` };
    if (a.ok) {
      this.shell.addresses[peer] = p.address;
      this.persist(this.model);
      void this.readPeer(peer);
    }
    return a;
  }

  pairing(): { peer: string; code: string; since: number }[] {
    return Object.values(this.model.peers).filter((p) => p.pairing === "pairing" && p.code).map((p) => ({ peer: p.name, code: p.code!, since: p.codeSince ?? 0 }));
  }

  // Facts the CLI's setup reports (the account, a step) go through here, like any other event.
  fact(f: Fact): Answer {
    const r = this.apply(f);
    return r.refused ? { ok: false, why: r.refused.why } : { ok: true, fired: r.fired };
  }

}

// "100.64.0.2:47821" or "[fd7a::1]:47821" to its host part.
export const host = (address: string): string => address.replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([^:]+):\d+$/, "$1");
