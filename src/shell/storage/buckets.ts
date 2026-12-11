// A Mac's side of buckets (docs/storage.md): making one (its key first, kept here), and everything a person or
// a job needs to read or write one: the key (from this Mac's Keychain, else from the bucket's owner over the
// signed channel) and an hour's credentials (from the Mac that holds it). Also the answers this Mac gives
// paired Macs: a key, as the owner; credentials, as the host.
import type { BucketSpec, Model, StorageStatus } from "../../engine/index.ts";
import type { Answer, CommandBody } from "../agent.ts";
import type { Proof } from "../person.ts";
import { type KeyStore, newKey } from "./keys.ts";
import { access, type Minted, STORE_PORT, type StoreServer } from "./server.ts";
import { say } from "../../copy/copy.ts";

type Op = "bucket-creds" | "bucket-key";
type OpAnswer = { ok: true; body: Record<string, unknown> } | { ok: false; why: string };

// What buckets needs of the agent: a seam, so tests drive it with fakes.
export interface BucketsAgent {
  model: Model;
  local(body: CommandBody, proof?: Proof): Answer;
  remote(peer: string, body: CommandBody, proof?: Proof): Promise<Answer>;
  remoteOp(peer: string, op: Op, body: Record<string, unknown>): Promise<OpAnswer>;
  address(peer: string): string | undefined; // a paired Mac's tailnet address
  noSecrets(mac: string): boolean;
}

export type BucketRow = StorageStatus["buckets"][number];

// A bucket as this Mac last read it: on this Mac from the engine, on a paired Mac from its status.
export function bucketOn(m: Model, host: string, name: string): BucketRow | undefined {
  if (host === m.self.name) {
    const b = m.storage.buckets[name];
    return b ? { name: b.name, owner: b.owner, level: b.level, state: b.state, historyDays: b.historyDays, ...(b.readers ? { readers: b.readers } : {}), ...(b.writers ? { writers: b.writers } : {}) } : undefined;
  }
  return m.peers[host]?.read?.status.storage?.buckets.find((b) => b.name === name);
}

// May mac hold this bucket's key? Its readers do (docs/storage.md §4); nobody else, ever.
export function holdsKey(m: Model, b: BucketRow, mac: string, host: string): boolean {
  const paired = mac === m.self.name || m.peers[mac]?.pairing === "paired" || mac === host;
  if (!paired) return false;
  return mac === b.owner || (b.writers ?? []).includes(mac) || b.level === "paired" || (b.readers ?? []).includes(mac);
}

export interface Access {
  key: Buffer;
  url: string;
  creds: Minted | { access: string; secret: string; until: number };
}

export class Buckets {
  constructor(
    private a: BucketsAgent,
    private keys: KeyStore,
    private store?: StoreServer,
  ) {}

  private get me() {
    return this.a.model.self.name;
  }

  // taskbox bucket mb: the key is made and kept here first, so a bucket never exists that nobody can read.
  async make(host: string, spec: BucketSpec): Promise<Answer> {
    const key = newKey();
    await this.keys.set(host, spec.name, key);
    const body = { type: "bucket-create", bucket: spec } as CommandBody;
    const r = host === this.me ? this.a.local(body) : await this.a.remote(host, body);
    if (!r.ok && !r.unsure) await this.keys.drop(host, spec.name);
    return r;
  }

  // taskbox bucket rb: the owner's key goes once the host has taken the removal.
  async remove(host: string, name: string, proof?: Proof): Promise<Answer> {
    const body = { type: "bucket-remove", name } as CommandBody;
    const r = host === this.me ? this.a.local(body, proof) : await this.a.remote(host, body, proof);
    if (r.ok) await this.keys.drop(host, name);
    return r;
  }

  // Everything rclone needs for one bucket, or why not.
  async open(host: string, name: string, write: boolean): Promise<Access | { why: string }> {
    const m = this.a.model;
    const b = bucketOn(m, host, name);
    if (!b) return { why: say("storage.no-bucket", { name, mac: host }) };
    const key = await this.keyFor(host, b);
    if ("why" in key) return key;
    if (host === this.me) {
      if (!this.store) return { why: say("storage.down", { mac: host }) };
      const c = await this.store.mint(m, this.me, name, write);
      return typeof c === "string" ? { why: c } : { key: key.key, url: this.store.url(), creds: c };
    }
    const r = await this.a.remoteOp(host, "bucket-creds", { bucket: name, write });
    if (!r.ok) return { why: r.why };
    if (r.body.refused) return { why: String(r.body.refused) };
    const address = this.a.address(host);
    const { access: ak, secret, until } = r.body as { access?: unknown; secret?: unknown; until?: unknown };
    if (!address || typeof ak !== "string" || typeof secret !== "string" || typeof until !== "number") return { why: say("storage.odd-answer", { mac: host }) };
    return { key: key.key, url: `http://${address}:${STORE_PORT}`, creds: { access: ak, secret, until } };
  }

  // A bucket's key, for a job that mounts it on the Mac that holds it.
  async key(host: string, name: string): Promise<{ key: Buffer } | { why: string }> {
    const b = bucketOn(this.a.model, host, name);
    return b ? this.keyFor(host, b) : { why: say("storage.no-bucket", { name, mac: host }) };
  }

  private async keyFor(host: string, b: BucketRow): Promise<{ key: Buffer } | { why: string }> {
    const kept = await this.keys.get(host, b.name);
    if (kept) return { key: kept };
    if (b.owner === this.me) return { why: say("storage.key-lost", { name: b.name, mac: host }) };
    if (!holdsKey(this.a.model, b, this.me, host)) return { why: say("storage.not-yours", { name: b.name, mac: host, who: this.me }) };
    const r = await this.a.remoteOp(b.owner, "bucket-key", { host, bucket: b.name });
    if (!r.ok) return { why: say("storage.key-unreached", { name: b.name, owner: b.owner, why: r.why }) };
    if (r.body.refused) return { why: String(r.body.refused) };
    const hex = r.body.key;
    if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) return { why: say("storage.odd-answer", { mac: b.owner }) };
    const key = Buffer.from(hex, "hex");
    await this.keys.set(host, b.name, key);
    return { key };
  }

  // --- Answers to paired Macs --------------------------------------------------------------------------------

  // As the host: an hour's credentials for a bucket here, as far as the asking Mac may use it.
  async answerCreds(from: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const m = this.a.model;
    if (!this.store || m.storage.state === "off") return { refused: say("storage.not-on", { mac: this.me }) };
    if (this.a.noSecrets(from)) return { refused: say("storage.no-secrets", { mac: from }) };
    const c = await this.store.mint(m, from, String(body.bucket ?? ""), body.write === true);
    return typeof c === "string" ? { refused: c } : { access: c.access, secret: c.secret, until: c.until };
  }

  // As a bucket's owner: its key, to a Mac the bucket's level names.
  async answerKey(from: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const m = this.a.model;
    const host = String(body.host ?? "");
    const name = String(body.bucket ?? "");
    const b = bucketOn(m, host, name);
    if (!b || b.owner !== this.me) return { refused: say("storage.no-bucket", { name, mac: host }) };
    if (this.a.noSecrets(from)) return { refused: say("storage.no-secrets", { mac: from }) };
    if (!holdsKey(m, b, from, host)) return { refused: say("storage.not-yours", { name, mac: host, who: from }) };
    const key = await this.keys.get(host, name);
    if (!key) return { refused: say("storage.key-lost", { name, mac: host }) };
    return { key: key.toString("hex") };
  }
}

export { access };
