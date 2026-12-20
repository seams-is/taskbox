// Test doubles for the shell: a clock the test moves, a device key that makes real sk-ecdsa SSH signatures in
// process (so verification is the real code), a fake Mac, a fake executor, and an in-process network that
// joins agents by address. Nothing here touches the machine: state lives in temp folders.
import { createECDH, createHash, createPrivateKey, generateKeyPairSync, type KeyObject, sign as ecSign } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../src/shell/clock.ts";
import { type Facts, isMachineId, machineId, type Offers, type WorkKind } from "../src/engine/index.ts";
import { Agent, type AgentDeps, type Host, type Transport } from "../src/shell/agent.ts";
import type { Executor, ExecutorCtx, WorkEffect } from "../src/shell/effects.ts";
import { PEER_NS, type DeviceKey } from "../src/shell/keys.ts";
import { lifecycle } from "../src/shell/lifecycle.ts";
import { BOTH, bothId, offersId, PERSON_NS, type ProofAction, type Proof, proofText } from "../src/shell/person.ts";
import { pathsFor } from "../src/shell/store.ts";
import type { Envelope, Message } from "../src/shell/wire.ts";
import type { Reply } from "../src/shell/peer.ts";
import { ask, request } from "../src/shell/socket.ts";
import type { GithubKey } from "../src/shell/setup/github-app.ts";
import { tmp } from "./tmpclean.ts";

export const T0 = Date.UTC(2026, 11, 4, 9, 0, 0);

export class FakeClock implements Clock {
  t = T0;
  private timers: { at: number; f: () => void; every?: number; id: number }[] = [];
  private n = 0;
  now = () => this.t;
  after(ms: number, f: () => void) {
    const id = ++this.n;
    this.timers.push({ at: this.t + ms, f, id });
    return () => void (this.timers = this.timers.filter((x) => x.id !== id));
  }
  every(ms: number, f: () => void) {
    const id = ++this.n;
    this.timers.push({ at: this.t + ms, f, every: ms, id });
    return () => void (this.timers = this.timers.filter((x) => x.id !== id));
  }
  sleep(ms: number) {
    return new Promise<void>((r) => this.after(ms, r));
  }
  timeout(ms: number) {
    const c = new AbortController();
    this.after(ms, () => c.abort());
    return c.signal;
  }
  // The Mac sleeps for ms: the time moves on and no timer fires, as macOS's timers wait out a sleep.
  sleepFor(ms: number): void {
    this.t += ms;
    for (const x of this.timers) x.at += ms;
  }
  // Moves time on, firing each timer due on the way, and lets the promises they start settle.
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = next.at;
      if (next.every) next.at += next.every;
      else this.timers = this.timers.filter((x) => x !== next);
      next.f();
      await settle();
    }
    this.t = end;
    await settle();
  }
}

export const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => queueMicrotask(r));
};

const str = (b: Buffer | string) => {
  const v = typeof b === "string" ? Buffer.from(b) : b;
  const n = Buffer.alloc(4);
  n.writeUInt32BE(v.length);
  return Buffer.concat([n, v]);
};
const mpint = (b: Buffer) => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.subarray(i);
  return str(v[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
};
const SK = "sk-ecdsa-sha2-nistp256@openssh.com";

// A P-256 key pair: from seed, always the same one, so a test Mac's id is known by its name alone.
function keyPair(seed?: string): { privateKey: KeyObject; q: Buffer } {
  if (seed === undefined) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    return { privateKey, q: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]) };
  }
  const ecdh = createECDH("prime256v1");
  const d = createHash("sha256").update(`taskbox-test-key:${seed}`).digest();
  ecdh.setPrivateKey(d);
  const q = ecdh.getPublicKey();
  const b64 = (b: Buffer) => b.toString("base64url");
  return { privateKey: createPrivateKey({ key: { kty: "EC", crv: "P-256", x: b64(q.subarray(1, 33)), y: b64(q.subarray(33)), d: b64(d) }, format: "jwk" }), q };
}

// A P-256 key that signs as Apple's Secure Enclave provider does through ssh-keygen -Y sign.
export function testKey(flags = 0, ns = PEER_NS, seed?: string): DeviceKey & { blob: Buffer; signNow(message: string, namespace?: string): string } {
  const { privateKey, q } = keyPair(seed);
  const app = "ssh:";
  const blob = Buffer.concat([str(SK), str("nistp256"), str(q), str(app)]);
  return {
    blob,
    key: `${SK} ${blob.toString("base64")}`,
    async sign(message: string, namespace = ns) {
      return this.signNow(message, namespace);
    },
    signNow(message: string, namespace = ns) {
      const digest = createHash("sha512").update(message).digest();
      const signed = Buffer.concat([Buffer.from("SSHSIG"), str(namespace), str(""), str("sha512"), str(digest)]);
      const counter = Buffer.alloc(4);
      const sk = Buffer.concat([createHash("sha256").update(app).digest(), Buffer.from([flags]), counter, createHash("sha256").update(signed).digest()]);
      const rs = ecSign("sha256", sk, { key: privateKey, dsaEncoding: "ieee-p1363" });
      const sig = Buffer.concat([str(SK), str(Buffer.concat([mpint(rs.subarray(0, 32)), mpint(rs.subarray(32))])), Buffer.from([flags]), counter]);
      const version = Buffer.alloc(4);
      version.writeUInt32BE(1);
      const all = Buffer.concat([Buffer.from("SSHSIG"), version, str(blob), str(namespace), str(""), str("sha512"), str(sig)]);
      return `-----BEGIN SSH SIGNATURE-----\n${all.toString("base64").match(/.{1,70}/g)!.join("\n")}\n-----END SSH SIGNATURE-----\n`;
    },
  };
}

export class FakeHost implements Host {
  bootId = "boot-1";
  f: Partial<Facts> & { addresses?: Record<string, boolean>; names?: Record<string, string> } = { ramGB: 64, failing: [], sleeps: false, network: { selfOnline: true, peers: {} }, addresses: {} };
  reads = 0;
  async facts() {
    this.reads++;
    return structuredClone(this.f);
  }
  async boot() {
    return this.bootId;
  }
}

// Records what it is handed; the test reports the facts, or auto makes starts come up.
export class FakeExecutor implements Executor {
  readonly name = "fake";
  readonly handles = ["start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm", "start-warm", "delete-stale-runners"] as const;
  seen: WorkEffect[] = [];
  running = new Set<string>();
  ctx?: ExecutorCtx;
  constructor(public auto = true) {}
  async handle(e: WorkEffect, ctx: ExecutorCtx) {
    this.ctx = ctx;
    this.seen.push(e);
    if (!this.auto) return;
    if (e.do === "start-item") this.running.add(e.id), ctx.report({ type: "item-up", id: e.id });
    if (e.do === "clean-up") this.running.delete(e.id), ctx.report({ type: "cleaned-up", id: e.id });
    // A service is live at once, at a made-up quick-tunnel URL.
    if (e.do === "start-service") this.running.add(e.id), ctx.report({ type: "service-live", id: e.id, url: `https://${e.id}.trycloudflare.com` });
    if (e.do === "close-service") this.running.delete(e.id), ctx.report({ type: "service-closed", id: e.id });
  }
  async alive() {
    return [...this.running];
  }
  halted = 0;
  async halt() {
    this.halted++;
    this.running.clear();
  }
}

// A reply as the other Mac reads it: a signed one's message, or an unsigned refusal (marked so) as its body.
export const replyOf = (r: Reply): Message & { unsigned?: true } => ("m" in r ? (JSON.parse(r.m) as Message) : ({ body: { ...r }, unsigned: true } as unknown as Message & { unsigned: true }));

// Agents joined by address in process. A Mac in `down` doesn't answer.
export class Net {
  agents = new Map<string, Agent>();
  down = new Set<string>();
  silent = new Set<string>(); // an address whose connects time out (a firewall drops them); down ones are refused
  deaf = new Set<string>(); // a Mac that sends but takes nothing: its address answers no one
  tamper?: (e: Envelope) => Envelope;
  loseReplies = 0; // the next n replies are lost after the receiver acted
  sent: Envelope[] = [];
  transportFor(me: string): Transport {
    const reach = (address: string) => {
      const a = this.agents.get(address);
      // A Mac that is down sends nothing either.
      if (this.silent.has(address)) throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
      if (!a || this.down.has(address) || this.deaf.has(address) || this.down.has(me)) throw new Error("connection refused");
      return a;
    };
    return {
      probe: async (address) => (this.silent.has(address) ? "timeout" : "refused"),
      post: async (address, e) => {
        const a = reach(address);
        const sent = structuredClone(this.tamper ? this.tamper(e) : e);
        this.sent.push(structuredClone(sent));
        const back = structuredClone(await a.receive(sent, me));
        if (this.loseReplies > 0) {
          this.loseReplies--;
          throw new Error("connection reset");
        }
        return back;
      },
      hello: async (address) => reach(address).hello(),
      upload: async (address, e, file) => {
        const a = reach(address);
        return structuredClone(await a.receiveUpload(structuredClone(e), Bun.file(file).stream()));
      },
      download: async (address, e, file) => {
        const a = reach(address);
        const d = await a.receiveDownload(structuredClone(e));
        if (d.file) await Bun.write(file, Bun.file(d.file));
        return structuredClone(d.reply);
      },
    };
  }
}

export interface Mac {
  agent: Agent;
  person?: DeviceKey; // its person key, as the app signs with it after Touch ID or the password
  host: FakeHost;
  exec: FakeExecutor;
  key: DeviceKey;
  dir: string;
  notices: string[];
  logs: string[];
}

// Each test Mac's person key, by the function its agent reads it with: installed() gives the person's yes with it,
// as setup does. personDep() makes one for an agent built by hand.
const persons = new WeakMap<() => string | undefined, ReturnType<typeof testKey>>();
export function personDep(k = personKey()): () => string {
  const f = () => k.key;
  persons.set(f, k);
  return f;
}

// A test agent's own figures: fixed, so a test process's real memory never raises check taskbox-memory.
export const fakeStats = () => ({ footprint: 50e6, rss: 60e6, cpu: { user: 1.5, system: 0.5 }, uptime: 600 });

// A test Mac's device key unless a test gives it another, and so its id: the same for its name in every test,
// so tests that run at once agree on it. A fresh object each time, as tests wrap its sign.
export const keyFor = (name: string) => testKey(0, PEER_NS, name);
const IDS = new Map<string, string>();
export const id = (name: string): string => (isMachineId(name) ? name : (IDS.get(name) ?? (IDS.set(name, machineId(keyFor(name).key)), IDS.get(name)!)));

// Every Mac has a person key, as Taskbox.app makes on every Mac; person: null is one whose app hasn't made it yet.
export function mac(name: string, o: { clock: FakeClock; net?: Net; dir?: string; key?: DeviceKey; exec?: FakeExecutor; host?: FakeHost; uid?: number; person?: DeviceKey | null; connect?: AgentDeps["connect"]; restartDue?: AgentDeps["restartDue"]; stats?: AgentDeps["stats"]; appStats?: AgentDeps["appStats"] } = { clock: new FakeClock() }): Mac {
  const dir = o.dir ?? tmp(`shell-${name}-`);
  const paths = pathsFor(dir, join(dir, "state"));
  const key = o.key ?? keyFor(name);
  const host = o.host ?? new FakeHost();
  const exec = o.exec ?? new FakeExecutor();
  const notices: string[] = [];
  const logs: string[] = [];
  const log = (l: string) => void logs.push(l);
  const notify = (t: string) => void notices.push(t);
  const net = o.net ?? new Net();
  const person = o.person === null ? undefined : (o.person ?? personKey());
  const agent = new Agent({
    paths, clock: o.clock, self: { id: machineId(key.key), name, uid: o.uid ?? 501 }, version: "4.0.0", key, person: person && "signNow" in person ? personDep(person as ReturnType<typeof testKey>) : () => person?.key, host, transport: net.transportFor(name), executors: [exec],
    lifecycle: lifecycle({ paths, unregister: async () => void logs.push("unregistered"), log, notify }), notify, log, ...(o.connect ? { connect: o.connect } : {}), ...(o.restartDue ? { restartDue: o.restartDue } : {}), stats: o.stats ?? fakeStats, ...(o.appStats ? { appStats: o.appStats } : {}),
  });
  net.agents.set(name, agent);
  return { agent, host, exec, key, dir, notices, logs, ...(person ? { person } : {}) };
}

// A person's yes at m, as Taskbox.app sends it: for action on box (m itself by default) about what.
export function yes(m: Mac, action: Proof["action"], what: string, on = m.agent.model.self.id, at = m.agent.now): Promise<Proof> {
  if (!m.person) throw new Error(`${m.agent.model.self.name} has no person key`);
  return proof(m.person, { machine: m.agent.model.self.id, on, action, id: what, at });
}

// The person at m typed the code peer (by name or id) shows, and said yes.
export async function confirm(m: Mac, peer: string, code: string) {
  return m.agent.confirm(id(peer), code, await yes(m, "confirm-code", id(peer)));
}

// A person key, as Touch ID signs: the user-present flag set, under taskbox-person.
export const personKey = () => testKey(1, PERSON_NS);
// What Taskbox.app sends for a person's yes at mac, to do action on box.
export async function proof(person: DeviceKey, p: Omit<Proof, "sig">): Promise<Proof> {
  return { ...p, sig: await person.sign(proofText(p)) };
}

export const ACCOUNT = { uid: 501, guid: "11111111-2222-3333-4444-555555555555", name: "builder" };
export const OFFERS = { vm: true, host: true, github: false, noSecrets: false };

// The person's yes at a's Mac to these settings, as the app signs it after Touch ID (none: a Mac with no person key).
export function offersYes(a: Agent, offers: Offers, caps?: Record<WorkKind, number>): Proof | undefined {
  return personYes(a, "set-offers", offersId(offers, caps));
}

// The person's yes at a's Mac to one action on it, as the app signs it after Touch ID (none: no person key).
export function personYes(a: Agent, action: ProofAction, what: string): Proof | undefined {
  const k = a.d.person && persons.get(a.d.person);
  if (!k) return undefined;
  const p = { machine: a.model.self.id, on: a.model.self.id, action, id: what, at: a.now };
  return { ...p, sig: k.signNow(proofText(p)) };
}

// Taskbox.app on a Mac, as far as asks go: it watches over the socket and answers each ask from the command line with
// the person's yes, as Touch ID gives it. Ends when stop() says so or the socket closes.
export function fakeApp(socket: string, person: DeviceKey, mac: string, now: () => number): { stop(): void } {
  let stopped = false;
  const answered = new Set<string>();
  void request(socket, { op: "watch" }, (v) => {
    const k = v.asking as { id: string; event: { type: string; offers: Offers; caps?: Record<WorkKind, number>; account?: { name: string } }; wholeMac?: { name: string } } | undefined;
    if (k && !answered.has(k.id)) {
      answered.add(k.id);
      const yes: { action: ProofAction; id: string } =
        k.event.type === "set-whole-mac" ? { action: "set-whole-mac", id: k.event.account!.name }
        : k.wholeMac ? { action: BOTH, id: bothId(k.event.offers, k.wholeMac.name, k.event.caps) }
        : { action: "set-offers", id: offersId(k.event.offers, k.event.caps) };
      // The snapshot names this Mac's id, which the proof names.
      const me = typeof v.id === "string" ? v.id : id(mac);
      void proof(person, { machine: me, on: me, ...yes, at: now() }).then((p) => ask(socket, { op: "answer-ask", id: k.id, proof: p })).catch(() => undefined);
    }
    return !stopped;
  }).catch(() => undefined);
  return { stop: () => void (stopped = true) };
}

// The separate account whole-Mac work is for: the fake setup hosts list it beside ACCOUNT.
export const WHOLE_MAC = { uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" };

// Setting up through the engine's own setup facts, as setup.ts does, without a real Mac.
export function installed(a: Agent, offers = OFFERS): void {
  const ok = (r: { ok: boolean; why?: string }) => {
    if (!r.ok) throw new Error(r.why);
  };
  ok(a.fact({ type: "pkg-installed", version: "4.0.0", macos: 26 }));
  ok(a.local({ type: "set-offers", offers }, offersYes(a, offers)));
  ok(a.fact({ type: "account-read", account: ACCOUNT }));
  if (offers.host) ok(a.local({ type: "set-whole-mac", account: WHOLE_MAC }, personYes(a, "set-whole-mac", WHOLE_MAC.name)));
  for (const s of ["offers", "account", "whole-mac", "checks", "tailscale", "agent", "pair"] as const) ok(a.fact({ type: "setup-step", step: s, state: s === "whole-mac" && !offers.host ? "skipped" : "done" }));
  for (const need of ["tools", "github"] as const) ok(a.fact({ type: "requirement", need, state: "done" }));
}

// The GitHub App's key in memory, as the login keychain holds it in a release (setup/github.ts keychainKey).
// refuse: why it throws, as a locked or refusing keychain does.
export function memoryKey(pem?: string): GithubKey & { pem?: string; refuse?: string } {
  const k: GithubKey & { pem?: string; refuse?: string } = {
    ...(pem !== undefined ? { pem } : {}),
    read: () => {
      if (k.refuse) throw new Error(k.refuse);
      return k.pem;
    },
    write: (v) => {
      if (k.refuse) throw new Error(k.refuse);
      k.pem = v;
    },
    forget: () => {
      if (k.refuse) throw new Error(k.refuse);
      delete k.pem;
    },
  };
  return k;
}
