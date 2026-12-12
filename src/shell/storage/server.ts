// The store on the Mac that offers storage (docs/storage.md): versitygw over a folder of the user's own, run by
// the agent while storage is on, winding down or closing. It holds only ciphertext: every bucket is encrypted on
// the Mac that writes it. Each turn it is brought in line with the engine's buckets (made, versioned, their
// policies), its usage is read, and every hour the pruner does what versitygw's missing lifecycle rules would.
// Other Macs get a key for an hour at a time (mint), each a versitygw account of role user, allowed in by the
// bucket's policy and deleted when its hour is up.
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Bucket, Fact, Model, StoreFacts } from "../../engine/index.ts";
import type { Fetch } from "../fetch.ts";
import type { Runner } from "../run.ts";
import { type Child, Kept, type Procs } from "../work/proc.ts";
import { type Fetcher, S3, type S3Creds, type Version } from "./s3.ts";
import { prunePlan } from "./prune.ts";
import { ensureTool } from "./tools.ts";
import { toolsDir } from "../setup/tart.ts";
import { say } from "../../copy/copy.ts";

export const STORE_PORT = 47_822;
export const CREDS_MS = 60 * 60_000; // a minted key's life
const PRUNE_EVERY_MS = 60 * 60_000;
const USAGE_EVERY_MS = 5 * 60_000;
const START_WAIT_MS = 20_000;
export const KEYS_PER_MAC = 32; // live keys one Mac may hold here at once
const REUSE_MS = 10 * 60_000; // a live key with this long left is given again rather than a new one made
export const ACCESS_LOG_MAX = 16_000_000; // bytes; the log before is kept as access.log.1
const SOCK_MAX = 103; // a unix socket's path, in bytes (macOS)

export const storeDir = (support: string) => join(support, "storage");

export interface ServerDeps {
  procs: Procs;
  run: Runner;
  fetch: Fetch;
  support: string;
  log(line: string): void;
  tailnet(): string | undefined; // this Mac's tailnet address: other Macs reach the store there
  s3fetch?: Fetcher; // tests
  bin?: string; // tests: versitygw already here
  sockDir?: string; // tests: a short folder for the admin socket when the temp folder is deep
}

export interface Minted extends S3Creds {
  mac: string;
  bucket: string;
  write: boolean;
  until: number;
}

// Who may use a bucket, and how (docs/storage.md §4): the owner and its writers write; a paired bucket is read by
// every paired Mac and this one, a private one only by the Macs it lists. Nothing is written while winding down.
export function access(m: Model, b: Bucket, mac: string): "write" | "read" | undefined {
  const paired = mac === m.self.name || m.peers[mac]?.pairing === "paired";
  if (!paired) return undefined;
  const writes = mac === b.owner || (b.writers ?? []).includes(mac);
  if (writes && m.storage.state === "on") return "write";
  if (writes || b.level === "paired" || (b.readers ?? []).includes(mac)) return "read";
  return undefined;
}

export const READ = ["s3:GetObject", "s3:GetObjectVersion", "s3:ListBucket", "s3:ListBucketVersions", "s3:GetBucketLocation", "s3:GetBucketVersioning"];
// Writers delete only by leaving a delete marker: no key a Mac holds removes a version. History goes only by the
// store's own pruner and a bucket's removal, which use the store's root key.
export const WRITE = ["s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts", "s3:ListBucketMultipartUploads"];
// A bucket's policy: each live minted key, allowed what its Mac may do. No key: no policy (only the store's own).
export function policyOf(bucket: string, keys: Minted[]): object | undefined {
  const mine = keys.filter((k) => k.bucket === bucket);
  if (!mine.length) return undefined;
  const res = [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`];
  const st = (ks: Minted[], actions: string[]) => (ks.length ? [{ Effect: "Allow", Principal: { AWS: ks.map((k) => k.access) }, Action: actions, Resource: res }] : []);
  return { Version: "2012-10-17", Statement: [...st(mine, READ), ...st(mine.filter((k) => k.write), WRITE)] };
}

// ps's line for a process is this store's versitygw: the exact program, serving this store's own folders.
export function isOurs(args: string, bin: string, dir: string): boolean {
  return args.startsWith(`${bin} `) && args.includes(` --iam-dir ${join(dir, "iam")} `); // not copy: ps's line
}

export class StoreServer {
  private child?: Child;
  private address?: string;
  private lines = new Kept(8_000);
  private minted: Minted[] = [];
  private lastPrune = 0;
  private lastUsage = 0;
  private usage: StoreFacts["usage"] = {};
  private why?: string;
  private closedTold = false;
  private policies = new Map<string, string>(); // what each bucket's policy was last set to
  private ended = false; // the agent is ending: the store isn't started again

  constructor(private d: ServerDeps) {}

  get dir() {
    return storeDir(this.d.support);
  }
  // The admin API's socket, in a folder of this user's own (0700) beside the store's: never a shared or
  // predictable temp folder another user could make first.
  private get sockDir() {
    return this.d.sockDir ?? join(this.d.support, "run");
  }
  private get sock() {
    return join(this.sockDir, "store.sock");
  }
  // The socket's folder made private (or found so), or why not.
  private sockReady(): string | undefined {
    const dir = this.sockDir;
    if (Buffer.byteLength(this.sock) > SOCK_MAX) return say("storage.sock-long", { path: this.sock });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) return say("storage.sock-dir", { path: dir });
    chmodSync(dir, 0o700);
    return undefined;
  }
  private get pidFile() {
    return join(this.dir, "versitygw.pid");
  }
  url(address = "127.0.0.1") {
    return `http://${address}:${STORE_PORT}`;
  }

  // The store's own key: made once, kept in a 0600 file in the store, never sent anywhere.
  private root(): S3Creds {
    const f = join(this.dir, "root.json");
    if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")) as S3Creds;
    const c = { access: `tb${randomBytes(9).toString("hex")}`, secret: randomBytes(30).toString("base64url") };
    writeFileSync(f, JSON.stringify(c), { mode: 0o600 });
    return c;
  }
  s3(): S3 {
    return new S3({ url: this.url(), creds: this.root() }, this.d.s3fetch);
  }
  private admin(): S3 {
    return new S3({ url: "http://localhost", unix: this.sock, creds: this.root() }, this.d.s3fetch);
  }

  // Each turn: the store as the engine has it. What it reports for the engine's facts, or undefined when off.
  async sync(m: Model, report: (f: Fact) => void): Promise<StoreFacts | undefined> {
    const s = m.storage;
    const now = this.d.procs.now();
    if (s.state === "off" || s.state === "off-kept") {
      this.closedTold = false;
      await this.stop();
      return undefined;
    }
    if (s.state === "closing") {
      await this.stop();
      if (!this.closedTold) (this.closedTold = true), report({ type: "storage-closed" });
      return { up: false, usage: this.usage, at: now };
    }
    this.closedTold = false;
    const up = await this.ensureUp();
    if (!up.ok) return { up: false, why: up.why, usage: this.usage, at: now };
    try {
      await this.reconcile(m);
      if (now - this.lastPrune >= PRUNE_EVERY_MS) await this.prune(m, now), (this.lastPrune = now);
      if (now - this.lastUsage >= USAGE_EVERY_MS) await this.readUsage(m), this.trimLog(), (this.lastUsage = now);
      this.why = undefined;
    } catch (e) {
      this.why = (e as Error).message;
    }
    return { up: !this.why, ...(this.why ? { why: this.why } : {}), usage: this.usage, at: now };
  }

  private async ensureUp(): Promise<{ ok: true } | { ok: false; why: string }> {
    const address = this.d.tailnet();
    if (this.child && address === this.address) return { ok: true };
    await this.stop();
    if (this.ended) return { ok: false, why: say("storage.down", { mac: say("words.this-mac") }) };
    for (const sub of ["data", "versions", "iam"]) mkdirSync(join(this.dir, sub), { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const bin = this.d.bin ?? (await ensureTool(this.d, "versitygw", this.d.log));
    if (typeof bin !== "string" && !bin.ok) return { ok: false, why: bin.why };
    const path = typeof bin === "string" ? bin : bin.path;
    const sockWhy = this.sockReady();
    if (sockWhy) return { ok: false, why: sockWhy };
    await this.endLeftover(path);
    const root = this.root();
    rmSync(this.sock, { force: true });
    const argv = [
      path, "--port", `127.0.0.1:${STORE_PORT}`, ...(address ? ["--port", `${address}:${STORE_PORT}`] : []),
      "--admin-port", this.sock, "--iam-dir", join(this.dir, "iam"), "--access-log", join(this.dir, "access.log"),
      // Every write reaches the disk before it is answered (F_FULLFSYNC), and every version is kept.
      "posix", "--fsync", "--versioning-dir", join(this.dir, "versions"), join(this.dir, "data"),
    ];
    this.lines = new Kept(8_000);
    const child = this.d.procs.start({ argv, env: { ROOT_ACCESS_KEY_ID: root.access, ROOT_SECRET_ACCESS_KEY: root.secret, HOME: this.dir }, onLine: (l) => this.lines.push(l), group: true });
    this.child = child;
    this.address = address;
    // Which process is ours, so a store left running by an agent that crashed is ended at the next start.
    writeFileSync(this.pidFile, `${child.pid}\n${path}\n`, { mode: 0o600 });
    if (this.ended) return this.halt(), { ok: false, why: say("storage.down", { mac: say("words.this-mac") }) };
    void child.exited.then(() => {
      if (this.child === child) this.child = undefined;
    });
    // Up once it answers; its old keys from before a restart are gone with their hour.
    let last = "";
    for (let waited = 0; waited < START_WAIT_MS; waited += 500) {
      if (this.child !== child) break;
      const ok = await this.s3().buckets().then(() => true, (e: Error) => ((last = e.message), false));
      if (ok) {
        await this.forgetOldKeys();
        return { ok: true };
      }
      await this.d.procs.sleep(500);
    }
    const said = [last, ...this.lines.text().split("\n").slice(-2)].filter(Boolean).join(" / ");
    await this.stop();
    return { ok: false, why: say("storage.wont-start", { said: said || say("words.said-nothing") }) };
  }

  // ending: the agent is ending, so the store never starts again in this process.
  async stop(ending = false): Promise<void> {
    if (ending) this.ended = true;
    const c = this.child;
    this.child = undefined;
    this.address = undefined;
    this.policies.clear();
    this.minted = [];
    if (!c) return;
    c.kill("TERM");
    const done = await Promise.race([c.exited.then(() => true), this.d.procs.sleep(10_000).then(() => false)]);
    if (!done) c.kill("KILL");
    rmSync(this.sock, { force: true });
    rmSync(this.pidFile, { force: true });
  }

  // The agent is ending (taskbox's stop, restart or Quit): the store is asked to stop at once, with no waiting.
  // One that doesn't is ended at the next start (endLeftover).
  halt(): void {
    this.ended = true;
    const c = this.child;
    this.child = undefined;
    this.minted = [];
    c?.kill("TERM");
  }

  // A versitygw this store started before, still running because the agent that started it ended without
  // stopping it (a crash, a kill): ended, so its keys go with it. Only ours: the pid in this store's pid file, and
  // only while that process is the program the file names (this one, or an older pinned one of taskbox's own)
  // serving this store's folder.
  async endLeftover(current: string): Promise<void> {
    if (!existsSync(this.pidFile)) return;
    const [p, named] = readFileSync(this.pidFile, "utf8").split("\n");
    rmSync(this.pidFile, { force: true });
    const pid = Number(p);
    const bin = named ?? "";
    if (!Number.isInteger(pid) || pid <= 1) return;
    if (bin !== current && !(bin.startsWith(`${toolsDir(this.d.support)}/versitygw-`) && bin.endsWith("/versitygw"))) return;
    const ours = async () => {
      const r = await this.d.run(["/bin/ps", "-ww", "-o", "args=", "-p", String(pid)], { limitMs: 10_000, maxBytes: 64_000 });
      return r.code === 0 && isOurs(r.stdout.trim(), bin, this.dir);
    };
    if (!(await ours())) return;
    const signal = (s: NodeJS.Signals) => {
      try {
        process.kill(pid, s);
      } catch {
        // gone already
      }
    };
    signal("SIGTERM");
    for (let i = 0; i < 20 && (await ours()); i++) await this.d.procs.sleep(500);
    if (await ours()) signal("SIGKILL");
    this.d.log(say("storage.left-over", { pid }));
  }

  private async forgetOldKeys(): Promise<void> {
    this.minted = [];
    const users = await this.admin().users().catch(() => [] as string[]);
    for (const u of users) await this.admin().deleteUser(u).catch(() => undefined);
  }

  private async reconcile(m: Model): Promise<void> {
    const s3 = this.s3();
    const have = new Set(await s3.buckets());
    const now = this.d.procs.now();
    const gone = this.minted.filter((k) => k.until <= now || m.storage.buckets[k.bucket]?.state !== "live" || access(m, m.storage.buckets[k.bucket]!, k.mac) === undefined);
    for (const k of gone) await this.admin().deleteUser(k.access).catch(() => undefined);
    // A write key from before winding down reads only, from now on.
    this.minted = this.minted.filter((k) => !gone.includes(k)).map((k) => (k.write && access(m, m.storage.buckets[k.bucket]!, k.mac) !== "write" ? { ...k, write: false } : k));
    for (const b of Object.values(m.storage.buckets)) {
      if (b.state !== "live") continue;
      if (!have.has(b.name)) {
        await s3.makeBucket(b.name);
        await s3.versioning(b.name);
      }
      const p = policyOf(b.name, this.minted);
      const text = JSON.stringify(p ?? null);
      if (this.policies.get(b.name) !== text) await s3.policy(b.name, p), this.policies.set(b.name, text);
    }
  }

  // A key for one Mac and one bucket, for an hour, or why not.
  async mint(m: Model, mac: string, bucket: string, write: boolean): Promise<Minted | string> {
    const b = m.storage.buckets[bucket];
    if (!b || b.state !== "live") return say("storage.no-bucket", { name: bucket, mac: m.self.name });
    const may = access(m, b, mac);
    if (!may) return say("storage.not-yours", { name: bucket, mac: m.self.name, who: mac });
    if (write && may !== "write") return say(m.storage.state === "on" ? "storage.read-only-bucket" : "storage.read-only", { name: bucket, mac: m.self.name, date: m.storage.until ? new Date(m.storage.until).toISOString().slice(0, 10) : "" });
    if (!this.child) return say("storage.down", { mac: m.self.name });
    // The same Mac asking again for the same bucket and use gets the key it has while it lasts a while yet, and
    // no Mac holds more than KEYS_PER_MAC at once: each new key is an account and a policy rewritten here.
    const now = this.d.procs.now();
    const live = this.minted.filter((k) => k.mac === mac && k.until > now);
    const same = live.find((k) => k.bucket === bucket && k.write === write && k.until - now >= REUSE_MS);
    if (same) return same;
    if (live.length >= KEYS_PER_MAC) return say("storage.too-many-keys", { mac, max: KEYS_PER_MAC });
    const k: Minted = { access: `tk${randomBytes(9).toString("hex")}`, secret: randomBytes(30).toString("base64url"), mac, bucket, write, until: this.d.procs.now() + CREDS_MS };
    await this.admin().createUser(k);
    this.minted.push(k);
    await this.reconcile(m);
    this.d.log(say("storage.minted", { mac, name: bucket, how: write ? "write" : "read" }));
    return k;
  }

  // Every bucket, each on its own: one that can't be listed, or an object that can't be deleted, is logged and
  // left for the next hour, and never stops the rest or counts the store as down.
  async prune(m: Model, now: number): Promise<void> {
    const s3 = this.s3();
    for (const b of Object.values(m.storage.buckets)) {
      if (b.state !== "live") continue;
      try {
        const all: Version[] = [];
        for await (const page of s3.versions(b.name)) all.push(...page);
        const plan = prunePlan(all, await s3.uploads(b.name), { historyDays: b.historyDays, ...(b.expireDays !== undefined ? { expireDays: b.expireDays } : {}), now });
        let n = 0;
        const failed: string[] = [];
        const each = async (what: () => Promise<void>) => {
          try {
            await what();
            n++;
          } catch (e) {
            failed.push((e as Error).message);
          }
        };
        for (const v of plan.versions) await each(() => s3.dropVersion(b.name, v.key, v.id));
        for (const k of plan.expire) await each(() => s3.drop(b.name, k));
        for (const u of plan.aborts) await each(() => s3.abort(b.name, u.key, u.id));
        if (n) this.d.log(say("storage.pruned", { name: b.name, n }));
        if (plan.undated) this.d.log(say("storage.prune-skipped", { name: b.name, n: plan.undated, why: say("storage.no-date") }));
        if (failed.length) this.d.log(say("storage.prune-skipped", { name: b.name, n: failed.length, why: failed.slice(0, 3).join("; ") }));
      } catch (e) {
        this.d.log(say("storage.prune-failed", { name: b.name, why: (e as Error).message }));
      }
    }
  }

  // versitygw's access log, kept to ACCESS_LOG_MAX: the part before goes to access.log.1, replacing the last.
  // versitygw appends, so the file is copied and emptied in place rather than moved.
  private trimLog(): void {
    const f = join(this.dir, "access.log");
    try {
      if (statSync(f).size <= ACCESS_LOG_MAX) return;
      copyFileSync(f, `${f}.1`);
      chmodSync(`${f}.1`, 0o600);
      truncateSync(f, 0);
    } catch {
      // not there yet
    }
  }

  // Bytes on disk per bucket: its live objects, the history versitygw keeps beside them, and uploads staged.
  async readUsage(m: Model): Promise<void> {
    const du = async (p: string) => {
      if (!existsSync(p)) return 0;
      const r = await this.d.run(["/usr/bin/du", "-sk", p], { limitMs: 120_000, maxBytes: 4_000 });
      return r.code === 0 ? Number(r.stdout.split(/\s/)[0] ?? 0) * 1024 : 0;
    };
    const out: StoreFacts["usage"] = {};
    for (const name of Object.keys(m.storage.buckets)) {
      const data = join(this.dir, "data", name);
      const staged = await du(join(data, ".sgwtmp"));
      out[name] = { live: Math.max(0, (await du(data)) - staged), history: await du(join(this.dir, "versions", name)), staged };
    }
    this.usage = out;
  }

  // The owner removed a bucket: every version of it goes, then the bucket.
  async dropBucket(name: string): Promise<void> {
    if (!this.child) {
      // Not running (storage closing): its folders go directly.
      for (const sub of ["data", "versions"]) rmSync(join(this.dir, sub, name), { recursive: true, force: true });
      return;
    }
    const s3 = this.s3();
    for (const u of await s3.uploads(name).catch(() => [])) await s3.abort(name, u.key, u.id);
    for await (const page of s3.versions(name)) for (const v of page) await s3.dropVersion(name, v.key, v.id);
    await s3.policy(name, undefined);
    await s3.dropBucket(name);
    rmSync(join(this.dir, "versions", name), { recursive: true, force: true });
    this.policies.delete(name);
    this.minted = this.minted.filter((k) => k.bucket !== name);
  }

  async dropStore(): Promise<void> {
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  // The bucket's ciphertext folder for a job from mac to mount (shared read-only into its VM), or why not: only
  // a Mac that may read the bucket, only while it is live, and only while storage serves.
  mountable(m: Model, name: string, from: string): { folder: string } | { why: string } {
    const s = m.storage;
    const me = m.self.name;
    if (s.state !== "on" && s.state !== "winding-down") return { why: say("vm.bucket-storage-off", { mac: me, state: s.state }) };
    const b = s.buckets[name];
    if (!b) return { why: say("vm.no-bucket", { name, mac: me }) };
    if (b.state !== "live") return { why: say("vm.bucket-not-live", { name, mac: me }) };
    if (access(m, b, from) === undefined) return { why: say("vm.bucket-not-yours", { name, mac: me, from }) };
    const f = this.folderOf(name);
    return f ? { folder: f } : { why: say("vm.no-bucket", { name, mac: me }) };
  }

  // The bucket's ciphertext folder, as versitygw keeps it.
  folderOf(name: string): string | undefined {
    const f = join(this.dir, "data", name);
    return existsSync(f) && readdirSync(join(this.dir, "data")).includes(name) ? f : undefined;
  }
}
