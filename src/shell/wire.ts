// What Macs send each other: one JSON message, signed by the sender's device key, as the body of a plain
// HTTP POST, only over the tailnet (net.ts). A message names its sender and receiver, carries its time and a
// fresh id, and works once: a copy replayed, sent to another Mac, or older than 5 min is refused.
import { createHash, randomBytes } from "node:crypto";
import { signatureKey, SK } from "./sshsig.ts";
import { type Code, SKEW_MS } from "../engine/index.ts";
import { say } from "../copy/copy.ts";
import { type DeviceKey, verify } from "./keys.ts";

export const PEER_PORT = 47_821;
export const BODY_MAX = 256 * 1024;
export const MAC_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
const NAME = MAC_NAME;
const ID = /^[0-9a-f]{32}$/;
// upload: a job's code streams beside it (net.ts /v1/upload); outputs: its outputs come back beside the reply.
// about, vm-list, vm-stop, update, restart: diagnostics and updates; outputs-got: a private job's outputs arrived, so they
// go; items: its older jobs, a page at a time (agent.ts OPS). A Mac older than them refuses them as unknown.
const KINDS = ["status", "command", "announce", "tell", "pair-ask", "pair-reveal", "reply", "read-log", "upload", "outputs", "about", "vm-list", "vm-stop", "update", "restart", "outputs-got", "items", "bucket-creds", "bucket-key"] as const;
export type Kind = (typeof KINDS)[number];

export interface Message {
  v: 1;
  kind: Kind;
  from: string;
  to: string;
  at: number;
  id: string;
  re?: string; // a reply's request id
  key?: string; // pair-ask and its reply only: the sender's device key, checked against the signature
  body: Record<string, unknown>;
}

export interface Envelope {
  m: string; // the message's JSON text, exactly as signed
  s: string; // its armoured SSH signature
}

export const newId = () => randomBytes(16).toString("hex");
export const isName = (v: unknown): v is string => typeof v === "string" && NAME.test(v);

export async function seal(k: DeviceKey, m: Omit<Message, "v" | "id"> & { id?: string }): Promise<Envelope> {
  const text = JSON.stringify({ v: 1, ...m, id: m.id ?? newId() });
  return { m: text, s: await k.sign(text) };
}

export type Opened = { ok: true; m: Message; key: string } | { ok: false; why: string; code: Code };

// Reads an envelope sent to `me`: well formed, in time, and signed by the key keyOf names for its sender
// (the pinned key), or for a pair-ask by the key it carries. keyOf gets the message so a reply can be
// checked against the key that answered, which P5 then compares with the pinned one.
export function open(raw: unknown, me: string, now: number, keyOf: (m: Message) => string | undefined): Opened {
  if (!raw || typeof raw !== "object" || typeof (raw as Envelope).m !== "string" || typeof (raw as Envelope).s !== "string") return { ok: false, why: say("wire.not-taskbox"), code: "not-taskbox" };
  const e = raw as Envelope;
  if (e.m.length > BODY_MAX || e.s.length > 4000) return { ok: false, why: say("wire.too-big"), code: "too-big" };
  let m: Message;
  try {
    m = JSON.parse(e.m) as Message;
  } catch {
    return { ok: false, why: say("wire.not-taskbox"), code: "not-taskbox" };
  }
  if (m?.v !== 1 || !KINDS.includes(m.kind) || !isName(m.from) || m.to !== me || !Number.isFinite(m.at) || !ID.test(m.id) || typeof m.body !== "object" || m.body === null) return { ok: false, why: say("wire.not-for-here"), code: "not-for-here" };
  if (Math.abs(now - m.at) > SKEW_MS) return { ok: false, why: say("check.clock"), code: "clock" };
  const key = keyOf(m);
  if (!key) return { ok: false, why: say("peer.not-paired", { peer: m.from, me }), code: "not-paired" };
  if (!verify(key, e.m, e.s)) return { ok: false, why: say("wire.bad-signature", { peer: m.from }), code: "untrusted-key" };
  return { ok: true, m, key };
}

// The key in an envelope's signature, before it is trusted: only to tell a changed key (P5) from a forgery.
export function signedBy(e: Envelope): string | undefined {
  const b64 = signatureKey(e.s);
  return b64 ? `${SK} ${b64}` : undefined;
}

// Ids seen in the last SKEW_MS * 2, so a message works once. Kept in memory: after a restart the clock check
// still bounds a replay to the same 5 min, and every changing request the engine takes is idempotent by id
// or guarded by its state (submit by item id, resume by generation). Only ids signed by keys this Mac knows are
// kept (peer.ts), the oldest dropped as they age, and never more than max: when full, a message is refused
// rather than taken unrecorded.
export const SEEN_MAX = 50_000;
export class Seen {
  private ids = new Map<string, number>(); // in the order seen
  constructor(private max = SEEN_MAX) {}
  fresh(id: string, now: number): "fresh" | "used" | "full" {
    for (const [k, t] of this.ids) {
      if (now - t <= 2 * SKEW_MS) break;
      this.ids.delete(k);
    }
    if (this.ids.has(id)) return "used";
    if (this.ids.size >= this.max) return "full";
    this.ids.set(id, now);
    return "fresh";
  }
  get size(): number {
    return this.ids.size;
  }
}

// Pairing's six digits. The asker commits to its nonce before it sees the other's, so a Mac in the middle
// can't choose keys or nonces until both screens agree: it has one chance in a million.
export const commit = (key: string, nonce: string) => createHash("sha256").update(`taskbox-pair-commit\n${key}\n${nonce}`).digest("hex");
export function code(a: { key: string; nonce: string }, b: { key: string; nonce: string }): string {
  const [x, y] = [a, b].sort((p, q) => (p.key < q.key ? -1 : p.key > q.key ? 1 : 0));
  const h = createHash("sha256").update(`taskbox-pair-code\n${x!.key}\n${x!.nonce}\n${y!.key}\n${y!.nonce}`).digest();
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}
