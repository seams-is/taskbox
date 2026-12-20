// Between Macs: this Mac's front door (signed requests in, and the signed replies to them), its requests out to
// paired Macs, and pairing. The agent (agent.ts) owns the model; this side reads it and sends it events.
//
// The front door does no signing work for a stranger it can't afford: a request whose signature doesn't check
// gets a plain, unsigned refusal, which the sender may show but never acts on. Signing goes through a small cap,
// and what an unpaired address can make this Mac sign (pairing, "not paired here") through a per-address bucket.
// Only ids from keys this Mac knows go into the replay cache, so a stranger can't grow it.
import { randomBytes } from "node:crypto";
import { type Code, CODE_MS, type Command, isCode, isMachineId, machineId, nameOf, pairingGrant, PROTOCOL, reasonText, status, history, historyQuery, type StatusAnswer } from "../engine/index.ts";
import { say } from "../copy/copy.ts";
import { STALE_MS } from "../engine/time.ts";
import { type Answer, type Agent, type CommandBody, OPS, PLACE_RETRY_MS, READ_TIMEOUT_MS } from "./agent.ts";
import type { Payload } from "./effects.ts";
import type { LogWant } from "./diagnose.ts";
import type { Proof } from "./person.ts";
import { plain } from "./plain.ts";
import { skKeyProblem } from "./sshsig.ts";
import { hashFile } from "./work/order.ts";
import { isIP } from "node:net";
import { code as pairCode, commit, type Envelope, type Message, open, PEER_PORT, seal, Seen, signedBy } from "./wire.ts";
import { boundKey, type Statement, statedCert } from "./tls.ts";

const PLACE_EVERY_MS = 5_000;
const PROBE_MS = 5_000; // a bare connect to a paired Mac's port gives up after this
const BLOCKED_PROBES = 3; // timeouts in a row before the port is said blocked
export const SIGNS_AT_ONCE = 4; // replies being signed at once; past it a stranger's waits for nothing
export const PENDING_MAX = 4; // pairings asked of this Mac at once, from different addresses
// How long Add a Mac (or taskbox pair) keeps this Mac open to pairing on the direct path after its last use, and
// its direct listener up while no Mac is paired directly.
export const PAIR_WINDOW_MS = 5 * 60_000;
// What all strangers together can make this Mac sign: a burst, then one a second, however many addresses they use.
export const STRANGERS_SIZE = 20;
export const STRANGERS_EVERY_MS = 1_000;
// What one unpaired address can make this Mac sign: a burst, then one every BUCKET_EVERY_MS. A pairing takes 2.
export const BUCKET_SIZE = 6;
export const BUCKET_EVERY_MS = 10_000;
export const BUCKETS_MAX = 256;

// A refusal sent without a signature, to a request whose signature didn't check (or that this Mac wouldn't sign
// for): words to show, and a code to pick the words by. Nothing that changes state is ever taken from one.
export interface Unsigned {
  refused: string;
  code?: Code;
}
export type Reply = Envelope | Unsigned;
const unsigned = (why: string, code?: Code): Unsigned => ({ refused: why, ...(code ? { code } : {}) });
// What stands for a Mac on protocol 1's status, which this Mac can't read: nothing in it is offered or running.
const olderStatus = (name: string): StatusAnswer => ({ name, account: "", version: "", protocol: 1, sleeps: false, install: "installed", admission: "open", generation: 0, health: "ok", failing: [], capacity: "full", fullKinds: [], outsideVms: 0, items: [] });

// An unsigned refusal from the other Mac, if that's what came back: its words made safe to print.
function unsignedOf(raw: unknown): { why: string; code?: Code } | undefined {
  if (!raw || typeof raw !== "object" || "m" in raw || typeof (raw as Unsigned).refused !== "string") return undefined;
  const r = raw as Unsigned;
  return { why: plain(r.refused.slice(0, 300)), ...(isCode(r.code) ? { code: r.code } : {}) };
}

// A token bucket per address: what an unpaired address may make this Mac sign. Bounded: past BUCKETS_MAX
// addresses, the one heard from longest ago is dropped (it starts again full, which is the most it could have).
// Why nothing came back from a paired Mac, as a person can act on it: fetch's own words ("The operation timed out",
// "Unable to connect") say neither what happened nor what to do. Nothing came back, so nothing there is known done.
// direct: it was dialled on the direct path, where a refusal at once is as often this Mac's Local Network
// permission or the other's firewall as Taskbox not running there.
export function unreachedWhy(peer: string, x: unknown, direct = false): string {
  const e = (x ?? {}) as { name?: unknown; code?: unknown; message?: unknown; direct?: unknown };
  direct ||= e.direct === true;
  const words = `${String(e.code ?? "")} ${String(e.message ?? "")}`;
  // Refused here before anything was sent: the transport's own words say what to do.
  if (e.code === "NO_PIN" || e.code === "NOT_CARRIED") return String(e.message);
  // Another certificate than the one pinned at pairing answered there (tls.ts Pinned): nothing was sent.
  if (/CERT/.test(String(e.code ?? "")) || String(e.message ?? "").includes(say("tls.not-pinned"))) return say("peer.cert-changed", { peer });
  if (e.name === "TimeoutError" || e.name === "AbortError" || /timed? ?out/i.test(words)) return say("peer.slow", { peer });
  if (direct && /refused|EPERM|EHOSTUNREACH|ENETUNREACH/i.test(words)) return say("peer.refused-direct", { peer });
  // Refused, or closed by that Mac mid-answer (Taskbox quit there while a request was open): its network answered.
  if (/refused|ECONNRESET/i.test(words)) return say("peer.refused", { peer });
  return say("peer.unreached", { peer });
}

export class Buckets {
  private at = new Map<string, { tokens: number; t: number }>();
  constructor(private size = BUCKET_SIZE, private every = BUCKET_EVERY_MS, private max = BUCKETS_MAX) {}
  take(address: string, now: number): boolean {
    const b = this.at.get(address) ?? { tokens: this.size, t: now };
    this.at.delete(address);
    const refill = Math.floor((now - b.t) / this.every);
    if (refill > 0) (b.tokens = Math.min(this.size, b.tokens + refill)), (b.t += refill * this.every);
    if (b.tokens >= this.size) b.t = now;
    const ok = b.tokens > 0;
    if (ok) b.tokens--;
    this.at.set(address, b);
    if (this.at.size > this.max) this.at.delete(this.at.keys().next().value!);
    return ok;
  }
  get held(): number {
    return this.at.size;
  }
}

// At most n signatures at once (each is the Secure Enclave, through ssh-keygen). A paired Mac's reply waits its
// turn; a stranger's is dropped when all are busy.
export class SignCap {
  private busy = 0;
  private waiting: (() => void)[] = [];
  signs = 0; // made, ever: what the tests count
  constructor(private n = SIGNS_AT_ONCE) {}
  async run<T>(f: () => Promise<T>, wait: boolean): Promise<T | undefined> {
    if (this.busy >= this.n) {
      if (!wait) return undefined;
      await new Promise<void>((r) => this.waiting.push(r)); // the slot is handed over: busy stays as it is
    } else this.busy++;
    try {
      this.signs++;
      return await f();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.busy--;
    }
  }
}

interface Pending {
  theirKey: string;
  theirPerson?: string;
  address: string;
  theirCommit?: string;
  myNonce?: string;
  at: number;
  name: string; // what it calls itself, for display
  cert?: string; // on the direct path: its certificate, bound to theirKey by its statement, pinned once confirmed
}

type Said = (body: Record<string, unknown>, extra?: Partial<Message>) => Promise<Reply>;
// unsent: this Mac couldn't sign it, so it never left: the other Mac said nothing.
export type Sent = { ok: true; key: string; body: Record<string, unknown> } | { ok: false; why: string; code?: Code; unreached?: boolean; unsigned?: boolean; unsent?: boolean };

// How often a Mac's signed messages are told to the engine as proof it is alive: well inside the 40 s a read may be old.
const HEARD_EVERY_MS = 5_000;

export class Peers {
  private seen = new Seen();
  private pending = new Map<string, Pending>(); // pairing under way, by the other machine's id
  readonly buckets = new Buckets();
  readonly strangers = new Buckets(STRANGERS_SIZE, STRANGERS_EVERY_MS, 1);
  readonly cap = new SignCap();
  // What each paired Mac said it answers, at its last status read (OPS); undefined: it didn't say, so it's older.
  readonly ops = new Map<string, readonly string[] | undefined>();
  // Tailscale at the last turn: each address it lists, online or not.
  private online: Record<string, boolean> = {};
  // On the direct path: this machine's certificate and its statement, signed once at the start (service.ts), sent
  // in hello (while open to pairing) and in a pairing ask.
  tls?: Statement;
  private openUntil = 0;

  // The person has Add a Mac open here, or taskbox pair waiting: for PAIR_WINDOW_MS this Mac takes pairing asks, and
  // its direct listener runs. An ask at any other time is refused.
  openToPairing(): void {
    const was = this.openForPairing;
    this.openUntil = this.a.now + PAIR_WINDOW_MS;
    if (!was) this.onWindow?.();
  }
  onWindow?: () => void; // the direct path came into use: its listener starts now, not at the next turn
  get openForPairing(): boolean {
    return this.a.now < this.openUntil;
  }
  // The direct path is in use: a Mac is paired directly (its certificate is pinned), the window is open, or a
  // pairing begun on it is still waiting for the person (the window may lapse before they confirm).
  directInUse(): boolean {
    return this.openForPairing || this.paired().some((p) => this.a.shell.certs?.[p] !== undefined) || [...this.pending.values()].some((p) => p.cert !== undefined);
  }
  // Whether an address is on the direct path, or a peer is reached there (its certificate pinned).
  private direct(address: string, peer?: string): boolean {
    return (peer !== undefined && this.a.shell.certs?.[peer] !== undefined) || this.a.d.transport.tls?.(host(address)) === true;
  }

  constructor(private a: Agent) {}

  private get me(): string {
    return this.a.model.self.id;
  }
  private get myName(): string {
    return this.a.model.self.name;
  }
  // A machine's name, for words a person reads.
  private nameOf(id: string): string {
    return nameOf(this.a.model, id);
  }

  paired(): string[] {
    return Object.values(this.a.model.machines).filter((p) => p.state === "ready").map((p) => p.id);
  }

  // --- Tailscale's word, each turn --------------------------------------------------------------------------

  // Each turn's read of Tailscale: which addresses are online, and each tailnet name's one address. A paired Mac
  // whose address Tailscale no longer lists, while a machine of its name is there at another, may have moved (its
  // node signed in again). A name is anyone's, so the new address is kept only once a status read sent there is
  // answered with the key pinned for that Mac; until then nothing else goes there, and its answers change nothing.
  saw(online: Record<string, boolean>, names?: Record<string, string>): void {
    this.online = online;
    if (!names) return;
    for (const peer of this.paired()) {
      const cur = this.a.shell.addresses[peer];
      const at = names[this.nameOf(peer).toLowerCase()];
      // An address kept for a paired Mac is one the network allowed (net.ts urlOf, serve: IPv4 only), or a
      // name: only an address can have moved.
      // One paired directly is reached at its pinned certificate, never moved by Tailscale's word.
      if (!cur || !at || this.a.shell.certs?.[peer] !== undefined || isIP(host(cur)) !== 4 || online[host(cur)] !== undefined || host(cur) === at) continue;
      void this.proveMove(peer, cur, at);
    }
  }

  private proving = new Set<string>();
  private unproven = new Map<string, string>(); // the address each paired Mac's name was last at, unproven: said once
  private async proveMove(peer: string, cur: string, at: string): Promise<void> {
    if (this.proving.has(peer)) return;
    this.proving.add(peer);
    try {
      const a = await this.send(peer, "status", {}, at);
      if (!a.ok || this.a.shell.addresses[peer] !== cur) {
        if (this.unproven.get(peer) !== at) this.a.d.log(say("peer.move-unproven", { peer: this.nameOf(peer), at }), "warn");
        this.unproven.set(peer, at);
        return;
      }
      this.unproven.delete(peer);
      this.a.shell.addresses[peer] = at;
      this.a.d.log(say("peer.moved", { peer: this.nameOf(peer), at, old: host(cur) }));
      this.a.persist(this.a.model);
    } finally {
      this.proving.delete(peer);
    }
  }

  // Tailscale says the paired Mac is offline: a command for it isn't sent, and nothing waits to be. Status reads
  // still go (Tailscale's word can lag), so it shows Ready the moment it answers.
  private offline(peer: string): boolean {
    const at = this.a.shell.addresses[peer];
    return !!at && this.online[host(at)] === false;
  }

  // --- Out ------------------------------------------------------------------------------------------------

  async announce(what: string): Promise<void> {
    await Promise.all(this.paired().map((p) => this.send(p, "announce", { what }).catch(() => undefined)));
  }

  // Sends one signed message to a ready machine and opens its reply, signed by the key pinned for it. Another key
  // answering there is another machine: said, and nothing in it is acted on. An unsigned refusal's words are
  // returned to show, marked unsigned.
  // to: another address to send it to than the one kept for that machine (a move being proved).
  async send(peer: string, kind: Message["kind"], body: Record<string, unknown>, to?: string): Promise<Sent> {
    const name = this.nameOf(peer);
    const address = to ?? this.a.shell.addresses[peer];
    if (!address) return { ok: false, why: say("peer.where", { peer: name }) };
    // A sign that failed (keys.ts tried it twice) is this send's failure, said where it was asked for: nothing went.
    let env: Envelope;
    try {
      env = await seal(this.a.d.key, { kind, from: this.me, to: peer, at: this.a.now, body });
    } catch (x) {
      return { ok: false, unsent: true, why: (x as Error).message };
    }
    const id = (JSON.parse(env.m) as Message).id;
    let raw: unknown;
    try {
      raw = await this.a.d.transport.post(address, env, READ_TIMEOUT_MS, this.a.shell.certs?.[peer]);
    } catch (x) {
      return { ok: false, unreached: true, why: unreachedWhy(name, x, this.direct(address, peer)) };
    }
    const plainNo = unsignedOf(raw);
    if (plainNo) return { ok: false, unsigned: true, ...plainNo };
    const signer = signedBy(raw as Envelope);
    if (signer && machineId(signer) !== peer) return { ok: false, why: say("peer.other-machine", { peer: name, me: this.myName }) };
    const o = open(raw, this.me, this.a.now, () => this.a.model.machines[peer]?.key, (x) => this.nameOf(x));
    if (!o.ok) return { ok: false, why: say("peer.answer", { peer: name, why: o.why }) };
    if (o.m.kind !== "reply" || o.m.re !== id || o.m.from !== peer) return { ok: false, why: say("peer.wrong-answer", { peer: name }) };
    const no = refusal(o.m.body);
    // Its health and logs aren't shared: said here, the same from any version, with where to turn sharing on.
    if (no?.code === "not-shared") return { ...no, why: say("peer.not-shared", { mac: name }) };
    return no ?? { ok: true, key: o.key, body: o.m.body };
  }

  // A paired Mac's signed answer to env (an upload or outputs request), read as ok or its reason.
  answerOf(peer: string, env: Envelope, raw: unknown): { ok: true; body: Record<string, unknown> } | { ok: false; why: string; code?: Code } {
    const plainNo = unsignedOf(raw);
    if (plainNo) return { ok: false, ...plainNo };
    const id = (JSON.parse(env.m) as Message).id;
    const o = open(raw, this.me, this.a.now, () => this.a.model.machines[peer]?.key, (x) => this.nameOf(x));
    if (!o.ok) return { ok: false, why: say("peer.answer", { peer: this.nameOf(peer), why: o.why }) };
    if (o.m.kind !== "reply" || o.m.re !== id || o.m.from !== peer) return { ok: false, why: say("peer.wrong-answer", { peer: this.nameOf(peer) }) };
    return refusal(o.m.body) ?? { ok: true, body: o.m.body };
  }

  // Each paired Mac's status, every 15 s. Silence changes nothing: Reach is computed from the last answer's age.
  async readPeers(): Promise<void> {
    this.a.handovers();
    await Promise.all(this.paired().map((p) => this.reading.get(p) ?? this.readPeer(p)));
  }

  // Why it couldn't be read, if it couldn't. One read of a Mac at a time: the 15 s round waits on a Mac's read
  // still under way (one that doesn't answer takes 20 s) rather than start another, and a read asked for then (it announced a
  // change, it was just paired) runs once that one ends, however many asked.
  private reading = new Map<string, Promise<string | undefined>>();
  private again = new Map<string, Promise<string | undefined>>();
  readPeer(peer: string): Promise<string | undefined> {
    const going = this.reading.get(peer);
    if (going) {
      const next = this.again.get(peer) ?? going.catch(() => undefined).then(() => (this.again.delete(peer), this.readPeer(peer)));
      this.again.set(peer, next);
      return next;
    }
    const r = this.readOnce(peer).finally(() => this.reading.delete(peer));
    this.reading.set(peer, r);
    return r;
  }

  // A paired Mac the network lists online whose taskbox port times out when dialled, read after read: something between
  // the Macs drops it (a firewall, a network access rule). Refused is not that: the Mac answered, so the path is
  // open and taskbox isn't running there, which Reach already says. Said only after BLOCKED_PROBES timeouts spanning
  // STALE_MS, so a blip, a sleep or a restart never is; a Mac that may sleep isn't held to it (its silence is sleep).
  private timedOut = new Map<string, { since: number; n: number }>();
  blocked(peer: string): number | undefined {
    const t = this.timedOut.get(peer);
    const at = this.a.shell.addresses[peer];
    return t && at && t.n >= BLOCKED_PROBES && this.a.now - t.since >= STALE_MS ? portOf(at) : undefined;
  }
  private async probe(peer: string, unreached: boolean): Promise<void> {
    const at = this.a.shell.addresses[peer];
    const probe = this.a.d.transport.probe;
    const worth = unreached && !!at && !!probe && this.online[host(at)] === true && this.a.shell.certs?.[peer] === undefined && this.a.model.machines[peer]?.read?.status.sleeps !== true;
    const r = worth ? await probe!.call(this.a.d.transport, at!, PROBE_MS).catch(() => "refused" as const) : "open";
    if (r !== "timeout") return void this.timedOut.delete(peer);
    const t = this.timedOut.get(peer) ?? { since: this.a.now, n: 0 };
    t.n++;
    this.timedOut.set(peer, t);
  }

  private async readOnce(peer: string): Promise<string | undefined> {
    const a = await this.send(peer, "status", {});
    await this.probe(peer, !a.ok && !!a.unreached);
    if (!a.ok) {
      const port = this.blocked(peer);
      if (port !== undefined) return say("mac.port-blocked", { mac: this.nameOf(peer), port: String(port) });
      // Its own signed word that this Mac isn't paired there (P4: told removed): its code, or, from a Mac too old
      // to send codes, its words. An unsigned word is anyone's, so it changes nothing.
      const removed = a.code ? a.code === "not-paired" : /isn't paired with/.test(a.why);
      if (removed && !a.unreached && !a.unsigned && !a.unsent) this.a.apply({ type: "peer-removed", peer });
      // A Mac on protocol 1 can't read a message from a machine id, and says so unsigned: it is shown as an older
      // taskbox (its update brings it back) rather than left to look lost. Only how it is shown changes.
      const unread = a.code ? a.code === "not-for-here" : /not a taskbox message for this Mac/.test(a.why);
      if (unread && a.unsigned && this.a.model.machines[peer]?.state === "ready") this.a.apply({ type: "peer-answered", peer, protocol: 1, status: olderStatus(this.nameOf(peer)) });
      return a.why;
    }
    const s = a.body.status as ReturnType<typeof status> | undefined;
    const protocol = typeof a.body.protocol === "number" ? a.body.protocol : 0;
    this.ops.set(peer, Array.isArray(a.body.ops) ? (a.body.ops as unknown[]).filter((x): x is string => typeof x === "string") : undefined);
    if (!s || typeof s !== "object" || typeof s.name !== "string" || !Array.isArray(s.items)) {
      this.a.d.log(say("peer.status-unread", { peer: this.nameOf(peer) }), "warn");
      return say("peer.status-unread", { peer: this.nameOf(peer) });
    }
    this.a.apply({ type: "peer-answered", peer, protocol, status: s });
    if (this.a.model.machines[peer]?.handover === "due") void this.handOver(peer);
    return undefined;
  }

  // This Mac's person key handover (handover.ts), to a paired Mac that still pins the old key, once it answers
  // and says it takes one: one that doesn't yet gets it when it is updated. Inside a message this Mac's device key
  // signs. Taken: done. Refused with its signed word: it can't take this one, so it must be paired again.
  private handing = new Set<string>();
  private async handOver(peer: string): Promise<void> {
    const h = this.a.d.handover?.();
    const mine = this.a.myPerson();
    if (h?.state !== "made" || !mine || this.handing.has(peer) || !this.ops.get(peer)?.includes("hand-over")) return;
    this.handing.add(peer);
    try {
      const a = await this.send(peer, "command", { event: { type: "hand-over", peer: this.me, old: h.old, new: mine, sig: h.sig } });
      if (a.ok) {
        this.a.apply({ type: "handover-taken", peer });
        this.a.d.log(say("peer.took-key", { peer: this.nameOf(peer) }));
        this.a.handovers(); // the last to take it: the old key's files go now
      } else if (!a.unreached && !a.unsigned && !a.unsent && a.code !== "busy" && a.code !== "still-pairing") {
        this.a.notice(say("handover.refused", { mac: this.nameOf(peer), why: a.why }));
        this.a.apply({ type: "handover-due", peer, lost: true });
      }
    } finally {
      this.handing.delete(peer);
    }
  }

  // A command for a paired Mac, signed here. A placement whose reply is lost is retried with the same id
  // for 2 min; the box answers "already have it", so the item exists once or not at all (3.3). One for a Mac
  // Tailscale says is offline fails at once: nothing is queued for later.
  // A token rides in the signed body, over the tailnet only, which WireGuard encrypts.
  async remote(peer: string, body: CommandBody, proof?: Proof, payload?: Payload, token?: string): Promise<Answer> {
    if (this.offline(peer)) return { ok: false, why: say("peer.offline", { peer: this.nameOf(peer) }) };
    const until = this.a.now + PLACE_RETRY_MS;
    for (;;) {
      const a = await this.send(peer, "command", { event: body, ...(proof ? { proof } : {}), ...(payload ? { payload } : {}), ...(token !== undefined ? { token } : {}) });
      if (a.ok) {
        void this.readPeer(peer);
        const at = this.a.shell.addresses[peer];
        return { ok: true, fired: Array.isArray(a.body.fired) ? (a.body.fired as string[]) : [], status: a.body.status as ReturnType<typeof status>, ...(at ? { address: host(at) } : {}) };
      }
      if (!a.unreached || body.type !== "submit" || this.a.now >= until) {
        if (a.unreached && body.type === "submit") return { ok: false, unsure: true, why: say("peer.unsure", { peer: this.nameOf(peer), id: body.item.id }) };
        return { ok: false, why: a.why, code: a.code };
      }
      await this.a.d.clock.sleep(PLACE_EVERY_MS);
    }
  }

  // --- In -------------------------------------------------------------------------------------------------

  // What an unpaired Mac may read: enough to add this one (setup's step), nothing about its work. direct: asked on
  // the direct path, by anyone on this network: no version or ops, and the statement (which names the device key)
  // only while this Mac is open to pairing.
  hello(direct = false): Record<string, unknown> {
    const s = status(this.a.model, this.a.now);
    const base = { taskbox: 1, id: this.me, name: this.myName, protocol: PROTOCOL, install: s.install, ...(s.setup ? { setup: s.setup } : {}) };
    if (direct) return { ...base, ...(this.tls && this.openForPairing ? { tls: this.tls } : {}) };
    return { ...base, ops: OPS, version: this.a.model.install.version };
  }

  // A request on /v1, from the address it came from. A paired Mac's signed request on the direct path from another
  // address than the one kept for it may mean it moved (DHCP, another network): that address is proved with a
  // status read pinned to its certificate, and kept once it answers with its pinned key.
  async receive(raw: unknown, from: string): Promise<Reply> {
    const r = await this.opened(raw, from);
    if ("reply" in r) return r.reply;
    const cur = this.a.shell.addresses[r.m.from];
    if (cur && this.a.shell.certs?.[r.m.from] && this.a.model.machines[r.m.from]?.state === "ready" && host(cur) !== from && this.a.d.transport.tls?.(from)) {
      const port = /:(\d+)$/.exec(cur.replace(/^\[.*\]/, ""))?.[1];
      void this.proveMove(r.m.from, cur, port ? `${from}:${port}` : from);
    }
    return this.answer(r.m, r.key, r.say, from);
  }

  // A paired Mac's code, streamed beside its signed "upload" message; the signed reply.
  async receiveUpload(raw: unknown, body: AsyncIterable<Uint8Array>): Promise<Reply> {
    const r = await this.opened(raw);
    if ("reply" in r) return r.reply;
    if (r.m.kind !== "upload") return r.say({ refused: say("peer.not-upload") });
    const inc = this.a.incoming(r.m.from, r.m.body.size, r.m.body.sha256);
    if (typeof inc === "string") return r.say({ refused: inc });
    try {
      for await (const b of body) {
        inc.write(b);
      }
    } catch (x) {
      inc.abort();
      return r.say({ refused: say("peer.code-stopped", { why: (x as Error).message }) });
    }
    const why = inc.finish();
    return r.say(why ? { refused: why } : {});
  }

  // A paired Mac asks for an item's outputs: the file to send, and the signed reply naming its size and sha256.
  async receiveDownload(raw: unknown): Promise<{ reply: Envelope; file: string } | { reply: Reply; file?: undefined }> {
    const r = await this.opened(raw);
    if ("reply" in r) return { reply: r.reply };
    if (r.m.kind !== "outputs" || typeof r.m.body.id !== "string") return { reply: await r.say({ refused: say("peer.not-outputs") }) };
    const o = this.a.outputsOf(r.m.body.id, r.m.from);
    if (!o.ok) return { reply: await r.say({ refused: o.why }) };
    const h = await hashFile(o.file);
    // A private job's stay until the Mac that placed it says they arrived (outputs-got).
    return { reply: (await r.say({ size: h.size, sha256: h.sha256, ...(o.private ? { private: true } : {}) })) as Envelope, file: o.file };
  }

  // Signs a reply. A known key's waits its turn under the cap; a stranger's (wait false) is signed only if its
  // address has a token left and a slot is free, else undefined.
  private signed(m: Omit<Message, "v" | "id">, stranger?: string): Promise<Envelope | undefined> {
    if (stranger !== undefined && (!this.buckets.take(stranger, this.a.now) || (this.direct(stranger) && !this.strangers.take("", this.a.now)))) return Promise.resolve(undefined);
    return this.cap.run(() => seal(this.a.d.key, m), stranger === undefined);
  }

  // An envelope opened, checked fresh, and from a Mac this one has paired with; or the refusal to send back.
  // from: the address it came from, on /v1 only: there a Mac that was unpaired here gets a signed "not paired",
  // so it lets go too (P4), within its address's bucket. Every other refusal before a signature checks is unsigned.
  private async opened(raw: unknown, from?: string): Promise<{ reply: Reply } | { m: Message; key: string; say: Said }> {
    const me = this.me;
    let peek: Message | undefined;
    try {
      peek = JSON.parse((raw as Envelope).m) as Message;
    } catch {}
    // A Mac still pairing is checked against the key its code was computed over, so nothing is said to anyone else.
    const keyOf = (m: Message): string | undefined => {
      if (m.kind === "pair-ask") return typeof m.key === "string" && m.key === signedBy(raw as Envelope) ? m.key : undefined;
      if (m.kind === "pair-reveal") return this.pending.get(m.from)?.theirKey;
      const p = this.a.model.machines[m.from];
      return p?.state === "ready" ? p.key : p?.state === "requested" ? p.askedKey : undefined;
    };
    const o = open(raw, me, this.a.now, keyOf, (x) => this.nameOf(x));
    const msg = (body: Record<string, unknown>, extra: Partial<Message> = {}) => ({ ...replyTo(me, peek!, this.a.now, body), ...extra });
    if (!o.ok) {
      // From a Mac on protocol 1, which names itself by its name: what to do there, in words it shows.
      if (o.code === "not-for-here" && peek?.v === 1 && typeof peek.from === "string" && !isMachineId(peek.from)) return { reply: unsigned(say("wire.newer-here", { me: this.myName }), "not-for-here") };
      // A reveal for a pairing whose nonce is gone here: it expired (5 min, or taskbox restarted).
      if (o.code === "not-paired" && peek?.kind === "pair-reveal") return { reply: unsigned(say("pair.expired", { peer: this.myName }), "not-paired") };
      // open() checked its form, its time and that it's for this Mac before it looked for a key.
      // Not on the direct path: there anyone on the network could ask, and a plain refusal says as much.
      if (o.code === "not-paired" && from !== undefined && !this.direct(from)) {
        const env = await this.signed(msg(no(o.why, o.code)), from);
        if (env) return { reply: env };
      }
      return { reply: unsigned(o.why, o.code) };
    }
    const m = o.m;
    // An ask carries its own key, which anyone can make: its id is never kept. Every other key is one this Mac knows.
    if (m.kind !== "pair-ask") {
      const fresh = this.seen.fresh(m.id, this.a.now);
      if (fresh === "used") return { reply: unsigned(say("peer.replayed"), "replayed") };
      if (fresh === "full") return { reply: unsigned(say("peer.busy", { me: this.myName }), "busy") };
    }
    const reply: Said = async (body, extra) => (await this.signed(msg(body, extra)))!;
    // Paired on the other Mac's screen but not confirmed here yet: say so, now that its signature checked, so it
    // doesn't take this Mac for unpaired.
    if (m.kind !== "pair-ask" && m.kind !== "pair-reveal" && this.a.model.machines[m.from]?.state === "requested") return { reply: await reply(no(say("peer.still-pairing", { me: this.myName, peer: this.nameOf(m.from) }), "still-pairing")) };
    this.hear(m.from);
    return { m, key: o.key, say: reply };
  }

  // A message signed by a paired Mac's pinned key is proof it is alive (reach, observed.ts), as an answer to a read
  // is. Told to the engine at most every HEARD_EVERY_MS, so a Mac that sends often costs nothing.
  private hear(peer: string): void {
    const p = this.a.model.machines[peer];
    if (p?.state !== "ready" || !p.read || this.a.now - (p.read.heard ?? 0) < HEARD_EVERY_MS) return;
    this.a.apply({ type: "peer-heard", peer });
  }

  private async answer(m: Message, key: string, reply: Said, from: string): Promise<Reply> {
    const me = this.myName;
    const a = this.a;
    const peer = this.nameOf(m.from);
    const paired = a.model.machines[m.from]?.state === "ready";
    const notPaired = () => reply(no(say("peer.not-paired", { me }), "not-paired"));
    // Its own log and health go to a paired Mac only while this Mac shares them (Share health and logs, off by
    // default): read again at each request, so turning it off holds from the next one.
    const shares = a.model.settings.offers.diagnostics === true;
    switch (m.kind) {
      case "status":
        return reply({ protocol: PROTOCOL, ops: OPS, status: status(a.model, a.now) });
      // Whatever it sends goes to the engine as from that Mac, which takes only what SENDERS lets a paired Mac ask.
      case "command": {
        const ev = m.body.event as CommandBody | undefined;
        if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return reply(no(say("peer.not-command"), "bad-request"));
        const payload = m.body.payload as Payload | undefined;
        const token = typeof m.body.token === "string" ? m.body.token : undefined;
        const r = a.command({ ...ev, by: { machine: m.from, key, at: m.at } } as Command, m.body.proof, payload, token);
        return reply(r.ok ? { fired: r.fired, status: r.status } : no(r.why, r.code));
      }
      case "read-log": {
        // A paired Mac may read the log of each item it placed here, and this Mac's own log while it shares it.
        if (!paired) return notPaired();
        if (m.body.id === undefined) {
          if (!shares) return reply(no(say("peer.not-shared", { mac: me }), "not-shared"));
          const b = m.body;
          const want: LogWant = typeof b.since === "number" ? { since: b.since } : b.follow === true && typeof b.offset === "number" ? { offset: b.offset } : { lines: typeof b.lines === "number" ? Math.max(1, Math.min(1000, b.lines)) : 100 };
          // A follow's next reads aren't logged: each would add a line to what it follows.
          if (!("offset" in want)) a.d.log(say("peer.read-log", { peer }), "info", { peer });
          // json: its lines as the file holds them, for the asker to show; an older asker sends none and gets text.
          const r = a.ownLog(want, b.json === true);
          return reply({ tail: r.text, end: r.end, ...(r.cut ? { cut: true } : {}) });
        }
        if (typeof m.body.id !== "string") return reply(no(say("peer.not-log"), "bad-request"));
        const c = await a.logWhen(m.body.id, Number(m.body.offset ?? 0), m.from, m.body.streams === true, Number(m.body.wait ?? 0));
        return reply(c.ok ? { ...c } : { refused: c.why });
      }
      // Its jobs, older ones included, a page at a time: status carries only the open ones and the last day's.
      case "items":
        if (!paired) return notPaired();
        return reply({ ...history(a.model, a.now, historyQuery(m.body)) });
      case "outputs-got": {
        if (!paired) return notPaired();
        const r = a.outputsGot(String(m.body.id ?? ""), m.from);
        return reply(r.ok ? {} : { refused: r.why });
      }
      // A paired Mac manages this one (pairing is the consent): it may read about it (its health only while this Mac
      // shares it) and its VMs, and stop one.
      case "restart": {
        if (!paired) return notPaired();
        const r = a.restart(m.from, m.body.now === true);
        return reply(r.ok ? { said: r.said } : { refused: r.why });
      }
      case "about":
      case "vm-list":
      case "vm-stop": {
        if (!paired) return notPaired();
        if (m.kind === "about") {
          a.d.log(say("peer.read-about", { peer }), "info", { peer });
          const about = await a.about();
          if (shares) return reply({ about });
          // Not shared: about without its telemetry, and the code that says why.
          const { telemetry: _, ...rest } = about;
          return reply({ about: rest, code: "not-shared" });
        }
        if (m.kind === "vm-list") {
          a.d.log(say("peer.listed-vms", { peer }));
          return reply({ vms: await a.vmsFor(m.from) });
        }
        const r = await a.stopVm(String(m.body.vm ?? ""), { machine: m.from, key, at: m.at });
        return reply(r.ok ? { said: r.said } : { refused: r.why });
      }
      // A paired Mac may have this one's Sparkle check for the newest release now, and install it.
      case "update": {
        if (!paired) return notPaired();
        a.d.log(say("peer.asked-update", { peer }));
        const r = a.d.update ? await a.d.update() : { ok: false, why: say("peer.no-self-update", { me }) };
        if (r.ok) a.notice(say("peer.update-notice", { peer }));
        return reply(r.ok ? r : { refused: String(r.why) });
      }
      case "announce": {
        if (m.body.what === "removed") a.apply({ type: "peer-removed", peer: m.from });
        // It quit: its last word, kept until it answers again. Older Macs read it again instead, and find it gone.
        else if (m.body.what === "stopped") {
          const st = m.body.status as StatusAnswer | undefined;
          const p = a.model.machines[m.from];
          if (p?.state === "ready" && st && typeof st === "object" && typeof st.name === "string" && Array.isArray(st.items))
            a.apply({ type: "peer-answered", peer: m.from, protocol: p.read?.protocol ?? PROTOCOL, status: { ...st, stopped: true } });
        } else void this.readPeer(m.from);
        return reply({});
      }
      case "tell": {
        // Something this Mac sent ended there: told once (P.told). A job's end missed while this Mac was away is told
        // from the first read once it's back (P.read).
        a.apply({ type: "peer-told", peer: m.from, id: String(m.body.id).slice(0, 64), text: reasonText(String(m.body.text).slice(0, 200), peer, peer) });
        return reply({});
      }
      case "pair-ask":
        return this.asked(m, key, from);
      case "pair-reveal": {
        const p = this.pending.get(m.from)!;
        const nonce = m.body.nonce;
        if (typeof nonce !== "string" || commit(ident(p.theirKey, p.theirPerson), nonce) !== p.theirCommit) return unsigned(say("pair.broken-promise"), "bad-request");
        const c = pairCode({ key: ident(p.theirKey, p.theirPerson), nonce }, { key: ident(a.d.key.key, a.myPerson()), nonce: p.myNonce! });
        const r = a.apply({ type: "pair-asked", peer: m.from, name: p.name, code: c, key: p.theirKey, ...(p.theirPerson ? { person: p.theirPerson } : {}) });
        if (r.refused) {
          this.pending.delete(m.from);
          return unsigned(r.refused.why, r.refused.code);
        }
        return (await this.signed(replyTo(this.me, m, a.now, {}), from)) ?? unsigned(say("peer.busy", { me }), "busy");
      }
      default:
        return reply(no(say("peer.not-taken", { kind: m.kind, me }), "unknown-request"));
    }
  }

  // An ask to this Mac under way, ended: its code and prompt go.
  private drop(peer: string): void {
    const p = this.pending.get(peer);
    this.pending.delete(peer);
    if (p && this.a.model.machines[peer]?.state === "requested" && this.a.model.machines[peer]?.askedKey === p.theirKey) this.a.local({ type: "cancel-pairing", peer });
  }

  // Another machine asks to pair: one ask per address at a time, and every refusal unsigned. Its id is its key's,
  // and the name it gives is only for display. Only the nonce that goes back is signed, within the address's bucket.
  private async asked(m: Message, key: string, from: string): Promise<Reply> {
    const me = this.myName;
    const a = this.a;
    if (typeof m.body.commit !== "string" || !/^[0-9a-f]{64}$/.test(m.body.commit)) return unsigned(say("pair.not-request"), "bad-request");
    const name = typeof m.body.name === "string" && m.body.name.trim() ? plain(m.body.name.trim().slice(0, 64)) : m.from;
    // An ask is taken only while the person here has Add a Mac open (or taskbox pair waiting), on either path: a name
    // is anyone's to give, so no prompt shows here unasked. (The listener never answers this machine's own addresses.)
    const direct = this.direct(from);
    if (!this.openForPairing) return unsigned(say("pair.not-open", { me }), "not-for-here");
    // The same machine asking again: its last pairing broke off half-way, say a network blip lost the reveal or its
    // answer. That one is dropped, code and all, so the retry goes ahead at once instead of waiting out its 5 min.
    // Only its own key can sign as it, so no one else's ask can drop it.
    if (this.pending.get(m.from)?.theirCommit) {
      this.pending.delete(m.from);
      if (a.model.machines[m.from]?.state === "requested") a.local({ type: "cancel-pairing", peer: m.from });
      a.d.log(say("pair.asked-again", { peer: name }));
    }
    if ([...this.pending.values()].some((p) => p.theirCommit && p.address === from)) return unsigned(say("pair.busy", { me }), "pairing-busy");
    if (this.pending.has(m.from) || (a.model.machines[m.from]?.state ?? "released") !== "released") return unsigned(say("pair.busy", { me }), "pairing-busy");
    const theirPerson = m.body.person;
    if (skKeyProblem(theirPerson)) return unsigned(say("pair.no-their-key", { peer: name }), "no-approval-key");
    const mine = a.myPerson();
    if (!mine) return unsigned(say("pair.no-my-key", { me }), "no-approval-key");
    // A stranger's ask costs a token of its address's, and on the direct path one of all strangers' together.
    if (!this.buckets.take(from, a.now) || (direct && !this.strangers.take("", a.now))) return unsigned(say("peer.busy", { me }), "busy");
    // On the direct path, the certificate this machine will dial it at: the one its device key (the key this ask is
    // signed by, which the code covers) says is its own.
    const cert = direct ? statedCert(m.body.tls) : undefined;
    if (direct && (!cert || boundKey(m.body.tls, name, cert) !== key)) return unsigned(say("pair.tls-unbound", { peer: name }), "bad-request");
    // Full: the oldest ask gives way, so a few addresses can't hold every slot for its 5 min; one whose code isn't
    // on screen yet before one the person may be reading. Its machine asks again.
    if (this.pending.size >= PENDING_MAX) {
      const shown = (peer: string) => (a.model.machines[peer]?.state === "requested" ? 1 : 0);
      const oldest = [...this.pending.entries()].filter(([, p]) => p.theirCommit).sort((x, y) => shown(x[0]) - shown(y[0]) || x[1].at - y[1].at)[0];
      if (!oldest) return unsigned(say("pair.busy", { me }), "pairing-busy");
      this.drop(oldest[0]);
    }
    const myNonce = randomBytes(16).toString("hex");
    const env = await this.cap.run(() => seal(a.d.key, { ...replyTo(this.me, m, a.now, { nonce: myNonce, person: mine }), key: a.d.key.key }), false);
    if (!env) return unsigned(say("peer.busy", { me }), "busy");
    this.pending.set(m.from, { theirKey: key, theirPerson: theirPerson as string, address: from, theirCommit: m.body.commit, myNonce, at: a.now, name, ...(cert ? { cert } : {}) });
    a.d.clock.after(CODE_MS, () => this.pending.get(m.from)?.myNonce === myNonce && this.pending.delete(m.from));
    return env;
  }

  // --- Pairing, from this side ----------------------------------------------------------------------------

  // Asks the machine at address to pair: commit, its nonce, reveal. Both then show the same six digits.
  async pair(address: string): Promise<{ ok: true; peer: string; name: string; code: string; grants: string } | { ok: false; why: string }> {
    const a = this.a;
    let hi: Record<string, unknown>;
    let cert: string | undefined; // on the direct path: the certificate it presented, unchecked until bound below
    let at = address; // and the address it was found at: kept, never a name that could later resolve elsewhere
    // This machine is pairing: on the direct path it takes the other's asks too while the window is open.
    this.openToPairing();
    try {
      hi = (await a.d.transport.hello(address, READ_TIMEOUT_MS, (c, ip) => ((cert = c), (at = ip)))) as Record<string, unknown>;
    } catch (x) {
      return { ok: false, why: unreachedWhy(address, x, a.d.transport.tls?.(host(address)) === true) };
    }
    const peer = hi?.id;
    const name = typeof hi?.name === "string" && hi.name ? plain(hi.name.slice(0, 64)) : address;
    if (hi?.taskbox !== 1) return { ok: false, why: say("pair.not-taskbox", { address }) };
    // A hello with no id is a taskbox too old to pair with this one.
    if (!isMachineId(peer)) return { ok: false, why: say("pair.old-peer", { peer: name }) };
    if (peer === this.me) return { ok: false, why: say("pair.this-mac") };
    // The device key that says this certificate is its own; the key that answers the ask must be that one, so a
    // machine relaying the real hello under its own certificate is refused, and one with its own key and
    // certificate shows another code.
    const bound = cert === undefined ? undefined : boundKey(hi.tls, name, cert);
    // Its hello names no device key while nobody there has Add a Mac open: it would refuse the ask anyway.
    if (cert !== undefined && hi.tls === undefined) return { ok: false, why: say("pair.not-open", { me: name }) };
    if (cert !== undefined && !bound) return { ok: false, why: say("pair.tls-unbound", { peer: name }) };
    if (cert !== undefined && !this.tls) return { ok: false, why: say("pair.no-tls", { me: this.myName }) };
    if (a.model.machines[peer]?.state === "requested") return { ok: false, why: say("pair.busy", { me: this.myName }) };
    const myPerson = a.myPerson();
    if (!myPerson) return { ok: false, why: say("pair.no-my-key", { me: this.myName }) };
    const mine = randomBytes(16).toString("hex");
    const ask = await seal(a.d.key, {
      kind: "pair-ask", from: this.me, to: peer, at: a.now, key: a.d.key.key,
      body: { commit: commit(ident(a.d.key.key, myPerson), mine), person: myPerson, name: this.myName, ...(cert !== undefined ? { tls: this.tls } : {}) },
    });
    const askId = (JSON.parse(ask.m) as Message).id;
    let raw: unknown;
    try {
      raw = await a.d.transport.post(at, ask, READ_TIMEOUT_MS, cert);
    } catch (x) {
      return { ok: false, why: unreachedWhy(name, x, cert !== undefined) };
    }
    const refusedAsk = unsignedOf(raw);
    if (refusedAsk) return { ok: false, why: refusedAsk.why };
    const o = open(raw, this.me, a.now, (m) => (typeof m.key === "string" && m.key === signedBy(raw as Envelope) ? m.key : undefined));
    if (!o.ok) return { ok: false, why: o.why };
    if (o.m.re !== askId || o.m.from !== peer) return { ok: false, why: say("peer.wrong-answer", { peer: name }) };
    const refused = refusal(o.m.body);
    if (refused) return refused;
    if (bound !== undefined && o.key !== bound) return { ok: false, why: say("pair.tls-unbound", { peer: name }) };
    const theirs = o.m.body.nonce;
    const theirPerson = o.m.body.person;
    if (typeof theirs !== "string" || !/^[0-9a-f]{32}$/.test(theirs)) return { ok: false, why: say("pair.no-reply", { peer: name }) };
    if (skKeyProblem(theirPerson)) return { ok: false, why: say("pair.old-peer", { peer: name }) };
    const reveal = await seal(a.d.key, { kind: "pair-reveal", from: this.me, to: peer, at: a.now, body: { nonce: mine } });
    try {
      const back = await a.d.transport.post(at, reveal, READ_TIMEOUT_MS, cert);
      const refusedReveal = unsignedOf(back);
      if (refusedReveal) return { ok: false, why: refusedReveal.why };
      const r = open(back, this.me, a.now, () => o.key);
      if (!r.ok) return { ok: false, why: r.why };
      const refused = refusal(r.m.body);
      if (refused) return refused;
    } catch (x) {
      return { ok: false, why: unreachedWhy(name, x, cert !== undefined) };
    }
    const tp = theirPerson as string;
    const c = pairCode({ key: ident(a.d.key.key, myPerson), nonce: mine }, { key: ident(o.key, tp), nonce: theirs });
    const started = a.local({ type: "pair", peer, name, code: c, key: o.key, person: tp });
    if (!started.ok) return { ok: false, why: started.why };
    this.pending.set(peer, { theirKey: o.key, theirPerson: tp, address: at, at: a.now, name, ...(cert !== undefined ? { cert } : {}) });
    a.d.clock.after(CODE_MS, () => this.pending.get(peer)?.theirKey === o.key && this.pending.delete(peer));
    return { ok: true, peer, name, code: c, grants: pairingGrant(a.model.settings.offers, name) };
  }

  // The person compared the code this machine showed with the other's, and said yes with Touch ID or the password
  // here; code is the one shown. Only then is the key the code was computed over pinned (the engine keeps it), and
  // the address it came from kept. A pairing whose nonce is gone (5 min passed, or taskbox restarted) has expired:
  // it ends here too, and the person starts again.
  confirm(peer: string, code: string, proof?: Proof): Answer {
    const a = this.a;
    const p = this.pending.get(peer);
    const name = this.nameOf(peer);
    if (!p) {
      if (a.model.machines[peer]?.state !== "requested") return { ok: false, why: say("pair.not-pairing", { me: this.myName, peer: name }) };
      a.local({ type: "cancel-pairing", peer });
      return { ok: false, why: say("pair.expired", { peer: name }) };
    }
    if (a.model.machines[peer]?.askedKey !== p.theirKey) return { ok: false, why: say("pair.changed", { me: this.myName, peer: name }) };
    const r = a.local({ type: "confirm-code", peer, code }, proof);
    if (r.ok || a.model.machines[peer]?.state !== "requested") this.pending.delete(peer);
    if (r.ok && a.model.machines[peer]?.state !== "ready") return { ok: false, why: say("pair.restarted-code", { peer: name }) };
    if (r.ok) {
      a.shell.addresses[peer] = p.address;
      const certs = (a.shell.certs ??= {});
      if (p.cert) certs[peer] = p.cert;
      else delete certs[peer];
      a.persist(a.model);
      this.onWindow?.();
      void this.readPeer(peer);
    }
    return r;
  }

  // Each pairing waiting for a person's yes here, with what it grants the other machine here; asked: the other
  // machine asked; from: the address it asked from.
  pairing(): { peer: string; name: string; code: string; since: number; grants: string; asked: boolean; from?: string }[] {
    return Object.values(this.a.model.machines)
      .filter((p) => p.state === "requested" && p.code)
      .map((p) => {
        const q = this.pending.get(p.id);
        const from = q && p.asked ? say("pair.direct-from", { address: host(q.address) }) : undefined;
        return { peer: p.id, name: p.name, code: p.code!, since: p.codeSince ?? 0, grants: pairingGrant(this.a.model.settings.offers, p.name), asked: !!p.asked, ...(from ? { from } : {}) };
      });
  }
}

// A reply to m, from me, saying body.
const replyTo = (me: string, m: Message, now: number, body: Record<string, unknown>): Omit<Message, "v" | "id"> => ({ kind: "reply", from: me, to: m.from, at: now, re: m.id, body });

// A refusal to send back: its words, and its code for the other Mac to act on.
const no = (why: string, code?: Code): Record<string, unknown> => ({ refused: why, ...(code ? { code } : {}) });

// A signed reply's refusal, if it is one: its words, and its code when the Mac sent one this Mac knows.
const refusal = (body: Record<string, unknown>): { ok: false; why: string; code?: Code } | undefined =>
  typeof body.refused === "string" ? { ok: false, why: body.refused, ...(isCode(body.code) ? { code: body.code } : {}) } : undefined;

// What pairing's commit and code are computed over: the device key and the person key.
export const ident = (key: string, person?: string): string => (person ? `${key}\n${person}` : key);

// "100.64.0.2:47821" or "[fd7a::1]:47821" to its host part.
export const portOf = (address: string): number => Number(/^[^:\]]*:(\d{1,5})$|^\[.*\]:(\d{1,5})$/.exec(address)?.slice(1).find(Boolean) ?? PEER_PORT);
export const host = (address: string): string => address.replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([^:]+):\d+$/, "$1");
