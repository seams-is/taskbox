// A Mac's side of buckets (docs/storage.md): making one (its key first, kept here), and everything a person or
// a job needs to read or write one: the key (from this Mac's Keychain, else from the bucket's owner over the
// signed channel) and an hour's credentials (from the Mac that holds it). Also the answers this Mac gives
// paired Macs: a key, as the owner; credentials, as the host.
import type { BucketSpec, Model, StorageStatus } from "../../engine/index.ts";
import type { Answer, CommandBody } from "../agent.ts";
import type { Proof } from "../person.ts";
import { BUCKET_NAME, type KeyStore, newBucketId, newKey } from "./keys.ts";
import { type Book, memoryBook, type OwnRec } from "./book.ts";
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
    return b ? { name: b.name, id: b.id, owner: b.owner, level: b.level, state: b.state, historyDays: b.historyDays, ...(b.readers ? { readers: b.readers } : {}), ...(b.writers ? { writers: b.writers } : {}) } : undefined;
  }
  return m.peers[host]?.read?.status.storage?.buckets.find((b) => b.name === name);
}

// May mac hold this bucket's key? Its owner, its writers, and its readers: every paired Mac for a paired bucket,
// the Macs listed for a private one (docs/storage.md §4); nobody else, ever. m is the asking Mac's own model.
export function holdsKey(m: Model, b: Pick<BucketRow, "owner" | "level" | "readers" | "writers">, mac: string): boolean {
  const paired = mac === m.self.name || m.peers[mac]?.pairing === "paired";
  if (!paired) return false;
  return mac === b.owner || (b.writers ?? []).includes(mac) || b.level === "paired" || (b.readers ?? []).includes(mac);
}
const recOf = (b: BucketSpec): OwnRec => ({ id: b.id, level: b.level, ...(b.readers?.length ? { readers: b.readers } : {}), ...(b.writers?.length ? { writers: b.writers } : {}) });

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
    private book: Book = memoryBook(),
    private log: (line: string) => void = () => undefined,
  ) {}

  private get me() {
    return this.a.model.self.name;
  }
  private send(host: string, body: CommandBody, proof?: Proof): Promise<Answer> | Answer {
    return host === this.me ? this.a.local(body, proof) : this.a.remote(host, body, proof);
  }

  // taskbox bucket mb: a new id, and the key kept here first, so a bucket never exists that nobody can read; this
  // Mac's record of who may hold the key is written with it.
  async make(host: string, asked: Omit<BucketSpec, "id"> & { id?: string }): Promise<Answer> {
    if (!BUCKET_NAME.test(asked.name) || asked.name.includes("--")) return { ok: false, why: say("bucket.bad-name", { name: String(asked.name) }) };
    const spec: BucketSpec = { ...asked, id: newBucketId() };
    const key = newKey();
    const was = this.book.own(host, spec.name);
    await this.keys.set(host, spec.name, spec.id, key);
    this.book.setOwn(host, spec.name, recOf(spec));
    const r = await this.send(host, { type: "bucket-create", bucket: spec } as CommandBody);
    if (!r.ok && !r.unsure) {
      await this.keys.drop(host, spec.name, spec.id);
      this.book.setOwn(host, spec.name, was);
    }
    return r;
  }

  // taskbox bucket set: this Mac's record follows what it asks for, at once (a narrower list holds from now); a
  // refusal puts the record back as it was.
  async set(host: string, spec: BucketSpec, proof?: Proof): Promise<Answer> {
    const was = this.book.own(host, spec.name);
    const b = bucketOn(this.a.model, host, spec.name);
    const id = was?.id ?? b?.id ?? spec.id;
    if (!id || (b && b.id !== id)) return { ok: false, why: say("bucket.other-id", { name: spec.name, mac: host }) };
    const next = { ...spec, id };
    this.book.setOwn(host, spec.name, recOf(next));
    const r = await this.send(host, { type: "bucket-set", bucket: next } as CommandBody, proof);
    if (!r.ok && !r.unsure) this.book.setOwn(host, spec.name, was);
    return r;
  }

  // taskbox bucket rb: the owner's key and record go once the host has taken the removal.
  async remove(host: string, name: string, proof?: Proof): Promise<Answer> {
    const r = await this.send(host, { type: "bucket-remove", name } as CommandBody, proof);
    if (r.ok) {
      const id = this.book.own(host, name)?.id ?? bucketOn(this.a.model, host, name)?.id;
      if (id) await this.keys.drop(host, name, id);
      this.book.setOwn(host, name, undefined);
    }
    return r;
  }

  // Each turn: a key this Mac keeps as a reader goes once its bucket is gone (its host no longer lists that id,
  // or isn't paired any more).
  async sweep(): Promise<void> {
    const m = this.a.model;
    for (const h of this.book.held()) {
      let gone: boolean;
      if (h.host === this.me) gone = m.storage.buckets[h.name]?.id !== h.id;
      else {
        const p = m.peers[h.host];
        if (!p || p.pairing !== "paired") gone = true;
        else if (!p.read) continue; // not read yet: nothing known
        else gone = !(p.read.status.storage?.buckets ?? []).some((b) => b.name === h.name && b.id === h.id);
      }
      if (!gone) continue;
      await this.keys.drop(h.host, h.name, h.id);
      this.book.hold(h, false);
      this.log(say("storage.key-gone", { name: h.name, mac: h.host }));
    }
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
    const kept = await this.keys.get(host, b.name, b.id);
    if (kept) return { key: kept };
    if (b.owner === this.me) return { why: say("storage.key-lost", { name: b.name, mac: host }) };
    if (!holdsKey(this.a.model, b, this.me)) return { why: say("storage.not-yours", { name: b.name, mac: host, who: this.me }) };
    const r = await this.a.remoteOp(b.owner, "bucket-key", { host, bucket: b.name, id: b.id });
    if (!r.ok) return { why: say("storage.key-unreached", { name: b.name, owner: b.owner, why: r.why }) };
    if (r.body.refused) return { why: String(r.body.refused) };
    const hex = r.body.key;
    if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) return { why: say("storage.odd-answer", { mac: b.owner }) };
    const key = Buffer.from(hex, "hex");
    await this.keys.set(host, b.name, b.id, key);
    this.book.hold({ host, name: b.name, id: b.id }, true);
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

  // As a bucket's owner: its key, to a Mac this Mac's own record of the bucket names. Never from what the host
  // or anyone else says the bucket's settings are: no record here, no key.
  async answerKey(from: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const m = this.a.model;
    const host = String(body.host ?? "");
    const name = String(body.bucket ?? "");
    const rec = this.book.own(host, name);
    if (!rec || (body.id !== undefined && body.id !== rec.id)) return { refused: say("storage.key-unknown", { name, mac: host }) };
    if (this.a.noSecrets(from)) return { refused: say("storage.no-secrets", { mac: from }) };
    if (!holdsKey(m, { ...rec, owner: this.me }, from)) return { refused: say("storage.not-yours", { name, mac: host, who: from }) };
    const key = await this.keys.get(host, name, rec.id).catch(() => undefined);
    if (!key) return { refused: say("storage.key-lost", { name, mac: host }) };
    return { key: key.toString("hex") };
  }
}

export { access };
