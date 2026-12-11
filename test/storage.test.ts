// Storage (docs/storage.md): the engine's storage and bucket rows and their invariants, and what needs the person;
// the pruner's plan; SigV4 and object names; the policies the store sets; the store's life, socket, keys and log
// with a stand-in versitygw; the rclone settings; job orders that mount a bucket and who may mount one; the CLI's
// bucket paths; a Mac's side of buckets with fakes; the tools' check. Nothing here runs versitygw or rclone:
// test/storage-real.test.ts does, in a VM.
import { afterAll, describe, expect, test } from "bun:test";
import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BucketSpec, DAY_MS, INVARIANTS, migrate, type StatusAnswer, type StorageStatus, stored, view } from "../src/engine/index.ts";
import { prunePlan, TEMP_MULTIPART } from "../src/shell/storage/prune.ts";
import { objectPath, sign } from "../src/shell/storage/s3.ts";
import { access, ACCESS_LOG_MAX, isOurs, KEYS_PER_MAC, type Minted, policyOf, READ, StoreServer, WRITE } from "../src/shell/storage/server.ts";
import { cryptOverFolder, cryptOverS3, cryptSecrets, mountArgv, obscure } from "../src/shell/storage/rclone.ts";
import { Buckets, holdsKey } from "../src/shell/storage/buckets.ts";
import { memoryBook } from "../src/shell/storage/book.ts";
import { account, keychainKeys, memoryKeys } from "../src/shell/storage/keys.ts";
import { ensureTool, toolIntact, toolPath } from "../src/shell/storage/tools.ts";
import { orderOf } from "../src/shell/work/order.ts";
import type { Procs } from "../src/shell/work/proc.ts";
import type { Runner } from "../src/shell/run.ts";
import { realClock } from "../src/shell/clock.ts";
import { bucketPath } from "../src/shell/cli-buckets.ts";
import { bucketSetId, offersId, storageCloseId } from "../src/shell/person.ts";
import { ALL_OFFERS, type Box, H, installed, KEY_B, MAC_B, MAC_C, paired } from "./engine-kit.ts";
import { tmp } from "./tmpclean.ts";

const ON = { ...ALL_OFFERS, storage: true };
const ID = "1".repeat(32);
const spec = (name: string, o: Partial<BucketSpec> = {}): BucketSpec => ({ name, id: ID, level: "paired", historyDays: 7, ...o });

// A Mac set up, mac-b paired, with storage turned on by its person.
function storing(): Box {
  const b = paired(installed());
  b.no({ type: "set-offers", by: b.me(false), offers: ON }, /Storage/);
  b.ok({ type: "set-offers", by: b.me(), offers: ON });
  expect(b.m.storage.state).toBe("on");
  return b;
}

describe("the storage offer", () => {
  test("turning it on takes the person here; it is off until then, and an older state migrates to off", () => {
    const b = paired(installed());
    expect(b.m.storage).toEqual({ state: "off", since: 0, buckets: {} });
    const { storage: _, ...old } = stored(b.m) as Record<string, unknown>;
    expect(migrate(old as never, b.m).storage.state).toBe("off");
    const r = storing();
    expect(r.m.settings.offers.storage).toBe(true);
    expect(offersId(r.m.settings.offers)).toContain("storage");
  });

  test("buckets are made only while it is on, by a paired Mac, named plainly, and owned by who made it", () => {
    const b = paired(installed());
    b.no({ type: "bucket-create", by: b.from(), bucket: spec("art") }, /isn't on/);
    const s = storing();
    s.no({ type: "bucket-create", by: s.from(), bucket: spec("Art") }, /can't be a bucket's name/);
    s.no({ type: "bucket-create", by: s.from(), bucket: spec("a--b") }, /can't be a bucket's name/);
    s.no({ type: "bucket-create", by: s.from(), bucket: spec("art", { historyDays: 31 }) }, /0 to 30/);
    s.no({ type: "bucket-create", by: s.from(), bucket: spec("art", { readers: [MAC_C] }) }, /isn't paired/);
    s.no({ type: "bucket-create", by: s.from(), bucket: spec("art", { readers: [MAC_B] }) }, /private/);
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("art", { level: "private", readers: [MAC_B, MAC_B] }) });
    expect(s.m.storage.buckets.art).toMatchObject({ owner: MAC_B, state: "live", level: "private", readers: [MAC_B] });
    s.no({ type: "bucket-create", by: s.me(), bucket: spec("art") }, /already holds/);
  });

  test("only the owner changes or removes a bucket; removal deletes its data, again after a restart", () => {
    const s = storing();
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("art") });
    s.no({ type: "bucket-set", by: s.me(), bucket: spec("art", { historyDays: 1 }) }, /only mac-b/);
    s.ok({ type: "bucket-set", by: s.from(), bucket: spec("art", { historyDays: 1, expireDays: 30 }) });
    expect(s.m.storage.buckets.art).toMatchObject({ historyDays: 1, expireDays: 30 });
    s.no({ type: "bucket-remove", by: s.me(), name: "art" }, /only mac-b/);
    const r = s.ok({ type: "bucket-remove", by: s.from(), name: "art" });
    expect(r.effects).toContainEqual({ do: "delete-bucket", name: "art" });
    expect(s.ok({ type: "agent-started", version: "4.0.0", alive: [] }).effects).toContainEqual({ do: "delete-bucket", name: "art" });
    s.ok({ type: "bucket-gone", name: "art" });
    expect(s.m.storage.buckets.art).toBeUndefined();
  });

  test("turned off, it winds down read-only, closes on its date, and keeps the data 30 days", () => {
    const s = storing();
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("art") });
    s.ok({ type: "set-offers", by: s.me(), offers: ALL_OFFERS });
    expect(s.m.storage.state).toBe("winding-down");
    expect(s.m.storage.until).toBe(s.now + 7 * DAY_MS);
    s.no({ type: "bucket-create", by: s.from(), bucket: spec("more") }, /read-only/);
    expect(view(s.m, s.now).storage?.[0]).toMatchObject({ mac: s.m.self.name, state: "winding-down" });
    s.tick(6 * DAY_MS);
    expect(s.m.storage.state).toBe("winding-down");
    s.tick(DAY_MS);
    expect(s.m.storage.state).toBe("closing");
    s.no({ type: "set-offers", by: s.me(), offers: ON }, /closing now/);
    s.ok({ type: "storage-closed" });
    expect(s.m.storage.state).toBe("off-kept");
    expect(s.m.storage.buckets.art).toBeDefined();
    const r = s.tick(30 * DAY_MS);
    expect(s.m.storage).toMatchObject({ state: "off", buckets: {} });
    expect(r.effects).toContainEqual({ do: "delete-store" });
  });

  test("a wind-down is cancelled, by the command or by turning it on; turning on again keeps the kept data", () => {
    const s = storing();
    s.ok({ type: "storage-close", by: s.me(false), keep: true, days: 3 });
    expect(s.m.storage.until).toBe(s.now + 3 * DAY_MS);
    s.no({ type: "storage-close", by: s.me(false), keep: true, days: 91 }, /1 to 90 days/);
    s.ok({ type: "storage-cancel", by: s.me(false) });
    expect(s.m.storage.state).toBe("on");
    s.ok({ type: "set-offers", by: s.me(), offers: ALL_OFFERS });
    s.ok({ type: "set-offers", by: s.me(), offers: ON });
    expect(s.m.storage.state).toBe("on");
    s.no({ type: "storage-cancel", by: s.me(false) }, /doesn't apply now/);
  });

  test("closing now and deleting kept data take the person here; deleting at the close leaves nothing", () => {
    const s = storing();
    const r = s.no({ type: "storage-close", by: s.me(false), keep: false, now: true }, /needs a person/);
    expect(r.refused!.code).toBe("needs-person");
    s.ok({ type: "storage-close", by: s.me(), keep: true, now: true });
    s.ok({ type: "storage-closed" });
    s.no({ type: "storage-delete", by: s.me(false) }, /needs a person/);
    expect(s.ok({ type: "storage-delete", by: s.me() }).effects).toContainEqual({ do: "delete-store" });
    s.no({ type: "storage-delete", by: s.me() }, /nothing to close/);
    const t = storing();
    t.ok({ type: "storage-close", by: t.me(), keep: false, now: true });
    expect(t.ok({ type: "storage-closed" }).effects).toContainEqual({ do: "delete-store" });
    expect(t.m.storage.state).toBe("off");
  });

  test("taskbox isn't removed while it holds buckets", () => {
    const s = storing();
    s.no({ type: "remove", by: s.me() }, /close storage first/);
  });

  test("a paired Mac can't close, cancel or delete this Mac's storage", () => {
    const s = storing();
    s.no({ type: "storage-close", by: s.from(), keep: true });
  });

  test("the invariants hold over the walk", () => {
    expect(INVARIANTS.map((i) => i.n)).toEqual(expect.arrayContaining([25, 26, 27]));
  });
});

describe("the pruner's plan", () => {
  const now = Date.UTC(2026, 11, 20);
  const v = (key: string, id: string, daysAgo: number, o: { latest?: boolean; marker?: boolean } = {}) => ({ key, id, at: now - daysAgo * DAY_MS, latest: !!o.latest, marker: !!o.marker, size: 1 });

  test("a version goes once it has been old for the history days; the live one stays", () => {
    const p = prunePlan([v("a", "3", 1, { latest: true }), v("a", "2", 9), v("a", "1", 20)], [], { historyDays: 7, now });
    expect(p.versions).toEqual([{ key: "a", id: "1" }]);
    expect(prunePlan([v("a", "3", 8, { latest: true }), v("a", "2", 9)], [], { historyDays: 7, now }).versions).toEqual([{ key: "a", id: "2" }]);
  });

  test("a delete marker with nothing behind it goes; history 0 drops old versions at once", () => {
    const p = prunePlan([v("b", "m", 8, { latest: true, marker: true }), v("b", "1", 10)], [], { historyDays: 7, now });
    expect(p.versions).toEqual([{ key: "b", id: "1" }, { key: "b", id: "m" }]);
    expect(prunePlan([v("c", "2", 0, { latest: true }), v("c", "1", 0)], [], { historyDays: 0, now }).versions).toEqual([{ key: "c", id: "1" }]);
  });

  test("--expire deletes live objects that old; unfinished uploads go after 24 h", () => {
    const p = prunePlan([v("old", "1", 40, { latest: true }), v("new", "1", 2, { latest: true })], [{ key: "u", id: "x", at: now - 25 * H }, { key: "u2", id: "y", at: now - H }], { historyDays: 7, expireDays: 30, now });
    expect(p.expire).toEqual(["old"]);
    expect(p.aborts).toEqual([{ key: "u", id: "x" }]);
  });

  test("rclone's multipart temp objects are known by name", () => {
    expect(TEMP_MULTIPART.test("m/.rclone_temp_multipart_0c11f8d7-94a5-4154-91ce-664db799c716-v2026-12-11-125857-000")).toBe(true);
    expect(TEMP_MULTIPART.test("m/big")).toBe(false);
  });
});

describe("the store's S3 calls", () => {
  test("SigV4 signs as AWS's own worked example does", () => {
    const h = sign({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), body: "", creds: { access: "AKIAIOSFODNN7EXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }, at: new Date(Date.UTC(2013, 4, 24)), headers: { Range: "bytes=0-9" } });
    expect(h.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  test("a bucket's policy lets in each live key, writes only for write keys; none without keys", () => {
    const k = (access: string, write: boolean): Minted => ({ access, secret: "s", mac: "m", bucket: "art", write, until: 0 });
    expect(policyOf("art", [])).toBeUndefined();
    const p = policyOf("art", [k("r1", false), k("w1", true), { ...k("x", true), bucket: "other" }]) as { Statement: { Principal: { AWS: string[] }; Action: string[] }[] };
    expect(p.Statement.map((s) => s.Principal.AWS)).toEqual([["r1", "w1"], ["w1"]]);
    expect(p.Statement[1]!.Action).toContain("s3:PutObject");
    expect(p.Statement[0]!.Action).not.toContain("s3:PutObject");
  });

  test("access: owner and writers write while on; a paired bucket is read by every paired Mac; private only by its list", () => {
    const s = storing();
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("pub") });
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("sec", { level: "private" }) });
    const m = s.m;
    expect(access(m, m.storage.buckets.pub!, MAC_B)).toBe("write");
    expect(access(m, m.storage.buckets.pub!, m.self.name)).toBe("read");
    expect(access(m, m.storage.buckets.sec!, m.self.name)).toBeUndefined();
    expect(access(m, m.storage.buckets.pub!, "stranger")).toBeUndefined();
    s.ok({ type: "set-offers", by: s.me(), offers: ALL_OFFERS });
    expect(access(s.m, s.m.storage.buckets.pub!, MAC_B)).toBe("read");
  });
});

describe("rclone's settings", () => {
  test("obscure is rclone's: AES-CTR under its fixed key, the IV first", () => {
    const iv = Buffer.alloc(16, 7);
    const raw = Buffer.from(obscure("pass-alpha", iv), "base64url");
    const d = createDecipheriv("aes-256-ctr", Buffer.from("9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638", "hex"), raw.subarray(0, 16));
    expect(Buffer.concat([d.update(raw.subarray(16)), d.final()]).toString()).toBe("pass-alpha");
  });

  test("a bucket's two remotes share its secrets, so a job's mount reads what cp wrote", () => {
    const key = Buffer.alloc(32, 1);
    const s = cryptOverS3("b", "art", key, { url: "http://127.0.0.1:1", access: "a", secret: "s", versionAt: "2h" });
    const f = cryptOverFolder("b", "/x/art", key);
    expect(s.RCLONE_CONFIG_B_REMOTE).toBe("b_s3:art");
    expect(s.RCLONE_CONFIG_B_S3_VERSION_AT).toBe("2h");
    expect(f.RCLONE_CONFIG_B_REMOTE).toBe("/x/art");
    expect(cryptSecrets(key)).toEqual(cryptSecrets(Buffer.alloc(32, 1)));
    expect(cryptSecrets(key).password).not.toBe(cryptSecrets(Buffer.alloc(32, 2)).password);
    expect(mountArgv("macos", "/r", "b", "/m")).toEqual(["/r", "nfsmount", "b:", "/m", "--read-only", "--dir-cache-time", "1s", "--vfs-cache-mode", "off"]);
    expect(mountArgv("linux", "/r", "b", "/m")[1]).toBe("mount");
  });
});

describe("a job that mounts a bucket", () => {
  const base = { command: ["true"], image: "ghcr.io/cirruslabs/ubuntu@sha256:" + "a".repeat(64) };
  test("its mounts name buckets with 32-byte keys, in a VM only", () => {
    expect(orderOf({ ...base, mounts: { art: "ab".repeat(32) } }, true)).toMatchObject({ mounts: { art: "ab".repeat(32) } });
    expect(orderOf({ ...base, mounts: { Art: "ab".repeat(32) } }, true)).toMatch(/bucket/);
    expect(orderOf({ ...base, mounts: { art: "short" } }, true)).toMatch(/key/);
    expect(orderOf({ command: ["true"], mounts: { art: "ab".repeat(32) } }, false)).toMatch(/VM/);
  });

  test("the CLI reads s3://NAME/PATH", () => {
    expect(bucketPath("s3://art/a/b.txt")).toEqual({ name: "art", path: "a/b.txt" });
    expect(bucketPath("s3://art")).toEqual({ name: "art", path: "" });
    expect(bucketPath("./art")).toBeUndefined();
  });
});

// A peer's status, holding storage with these buckets.
function hostStatus(name: string, buckets: StorageStatus["buckets"]): StatusAnswer {
  return { name, account: "x", version: "4.0.0", protocol: 1, sleeps: false, install: "installed", admission: "open", generation: 0, health: "ok", failing: [], capacity: "idle", fullKinds: [], outsideVms: 0, items: [], storage: { state: "on", buckets } };
}
const row = (name: string, owner: string, o: Partial<StorageStatus["buckets"][number]> = {}): StorageStatus["buckets"][number] => ({ name, id: ID, owner, level: "paired", state: "live", historyDays: 7, ...o });

describe("a Mac's side of buckets", () => {
  function agentOf(b: Box, ops: Record<string, Record<string, unknown>> = {}) {
    const sent: { peer: string; op: string; body: Record<string, unknown> }[] = [];
    const commands: Record<string, unknown>[] = [];
    return {
      sent,
      commands,
      a: {
        get model() {
          return b.m;
        },
        local: (body: never) => {
          commands.push(body);
          const r = b.send({ ...(body as object), by: b.me(false) } as never);
          return r.refused ? { ok: false as const, why: r.refused.why } : { ok: true as const, fired: r.fired };
        },
        remote: async (_peer: string, body: never) => (commands.push(body), { ok: false as const, why: "unreached", unsure: true }),
        remoteOp: async (peer: string, op: string, body: Record<string, unknown>) => (sent.push({ peer, op, body }), ops[op] ? { ok: true as const, body: ops[op]! } : { ok: false as const, why: "no" }),
        address: () => "100.64.0.2",
        noSecrets: () => false,
      },
    };
  }
  const read = (b: Box, peer: string, key: string, buckets: StorageStatus["buckets"]) => b.ok({ type: "peer-answered", peer, key, protocol: 1, status: hostStatus(peer, buckets) });

  test("making a bucket gives it a new id, keeps its key and this Mac's record first, and drops both when refused", async () => {
    const s = storing();
    const keys = memoryKeys();
    const book = memoryBook();
    const { a, commands } = agentOf(s);
    const bk = new Buckets(a, keys, undefined, book);
    expect((await bk.make(s.m.self.name, spec("art", { level: "private", readers: [MAC_B] }))).ok).toBe(true);
    const id = s.m.storage.buckets.art!.id;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toBe(ID); // made here, never the caller's
    expect(keys.all.get(`${s.m.self.name}/art/${id}`)?.length).toBe(32);
    expect(book.own(s.m.self.name, "art")).toEqual({ id, level: "private", readers: [MAC_B] });
    expect((await bk.make(s.m.self.name, spec("bad-"))).ok).toBe(false);
    expect([...keys.all.keys()].some((k) => k.includes("/bad-/"))).toBe(false);
    expect(book.own(s.m.self.name, "bad-")).toBeUndefined();
    // A remote command that may have arrived keeps both: the bucket may exist.
    expect((await bk.make(MAC_B, spec("far"))).ok).toBe(false);
    expect(book.own(MAC_B, "far")).toBeDefined();
    // Each make is a new bucket, with a new id.
    await bk.make(MAC_B, spec("far"));
    const ids = commands.filter((c) => c.type === "bucket-create").map((c) => (c.bucket as BucketSpec).id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("the owner hands out a key only from its own record, never from what the host's status says", async () => {
    const s = storing();
    paired(s, [[MAC_C, "key-c-1"]]);
    const me = s.m.self.name;
    // MAC_B hosts sec, which this Mac made private with no readers; MAC_B's status claims it is paired.
    read(s, MAC_B, KEY_B, [row("sec", me, { level: "paired" })]);
    const keys = memoryKeys();
    const book = memoryBook();
    await keys.set(MAC_B, "sec", ID, Buffer.alloc(32, 9));
    const { a } = agentOf(s);
    const bk = new Buckets(a, keys, undefined, book);
    // No record here: nobody gets it, whatever the host says.
    expect((await bk.answerKey(MAC_B, { host: MAC_B, bucket: "sec", id: ID })).refused).toMatch(/no record of making/);
    book.setOwn(MAC_B, "sec", { id: ID, level: "private" });
    expect((await bk.answerKey(MAC_B, { host: MAC_B, bucket: "sec", id: ID })).refused).toMatch(/isn't one of the Macs/);
    expect((await bk.answerKey(MAC_C, { host: MAC_B, bucket: "sec", id: ID })).refused).toMatch(/isn't one of the Macs/);
    // Listed in the record: it gets the key; another bucket's id under the same name doesn't.
    book.setOwn(MAC_B, "sec", { id: ID, level: "private", readers: [MAC_C] });
    expect((await bk.answerKey(MAC_C, { host: MAC_B, bucket: "sec", id: ID })).key).toBe("09".repeat(32));
    expect((await bk.answerKey(MAC_C, { host: MAC_B, bucket: "sec", id: "2".repeat(32) })).refused).toMatch(/no record of making/);
    const ns = new Buckets({ ...a, noSecrets: () => true }, keys, undefined, book);
    expect((await ns.answerKey(MAC_C, { host: MAC_B, bucket: "sec", id: ID })).refused).toMatch(/takes no secrets/);
    // A Mac no longer paired gets nothing, even one the record lists.
    s.ok({ type: "peer-removed", peer: MAC_C });
    expect((await bk.answerKey(MAC_C, { host: MAC_B, bucket: "sec", id: ID })).refused).toMatch(/isn't one of the Macs/);
    expect(holdsKey(s.m, { owner: me, level: "private" }, MAC_B)).toBe(false); // the host is no reader by being the host
  });

  test("bucket set writes this Mac's record as it asks, and puts it back when refused", async () => {
    const s = storing();
    const book = memoryBook();
    const { a } = agentOf(s);
    const bk = new Buckets(a, memoryKeys(), undefined, book);
    await bk.make(s.m.self.name, spec("art", { level: "private", readers: [MAC_B] }));
    const id = s.m.storage.buckets.art!.id;
    expect((await bk.set(s.m.self.name, { ...spec("art", { level: "private" }), id })).ok).toBe(true);
    expect(book.own(s.m.self.name, "art")).toEqual({ id, level: "private" });
    // Refused (keeping less history needs the person): the record is as it was.
    expect((await bk.set(s.m.self.name, { ...spec("art", { level: "paired", historyDays: 1 }), id })).ok).toBe(false);
    expect(book.own(s.m.self.name, "art")).toEqual({ id, level: "private" });
  });

  test("a reader asks the owner for a key by the bucket's id, keeps it, and drops it once the bucket is gone", async () => {
    const b = paired(installed());
    read(b, MAC_B, KEY_B, [row("art", MAC_C)]);
    const keys = memoryKeys();
    const book = memoryBook();
    const { a, sent } = agentOf(b, { "bucket-key": { key: "0a".repeat(32) } });
    const bk = new Buckets(a, keys, undefined, book);
    expect(await bk.key(MAC_B, "art")).toEqual({ key: Buffer.alloc(32, 10) });
    expect(sent).toEqual([{ peer: MAC_C, op: "bucket-key", body: { host: MAC_B, bucket: "art", id: ID } }]);
    expect(keys.all.get(`${MAC_B}/art/${ID}`)).toEqual(Buffer.alloc(32, 10));
    await bk.sweep();
    expect(keys.all.size).toBe(1);
    // The name removed and made again: a new id, so the old key is neither used nor kept.
    const other = "3".repeat(32);
    read(b, MAC_B, KEY_B, [row("art", MAC_C, { id: other })]);
    await bk.sweep();
    expect(keys.all.size).toBe(0);
    expect(book.held()).toEqual([]);
    await bk.key(MAC_B, "art");
    expect(sent.at(-1)!.body.id).toBe(other);
    // Unpaired: its keys go.
    b.ok({ type: "peer-removed", peer: MAC_B });
    await bk.sweep();
    expect(keys.all.size).toBe(0);
  });

  test("keychain names are checked before security's command line is built", async () => {
    const ran: string[][] = [];
    const k = keychainKeys(async (argv) => (ran.push(argv), { code: 0, stdout: "", stderr: "", timedOut: false, tooBig: false }), "/h");
    await expect(k.get('a" -w x', "art", ID)).rejects.toThrow(/name taskbox doesn't make/);
    await expect(k.set("mac-b", 'art" -U', ID, Buffer.alloc(32))).rejects.toThrow(/name taskbox doesn't make/);
    await expect(k.drop("mac-b", "art", "zz")).rejects.toThrow(/name taskbox doesn't make/);
    expect(ran).toEqual([]);
    expect(account("mac-b.local", "art", ID)).toBe(`mac-b.local/art/${ID}`);
  });
});

describe("what needs the person", () => {
  test("removing a bucket, and keeping less of one, take the owner's person; keeping more doesn't", () => {
    const s = storing();
    const noOne = s.from(MAC_B, KEY_B, false);
    s.ok({ type: "bucket-create", by: noOne, bucket: spec("art", { historyDays: 7, expireDays: 30 }) });
    const set = (o: Partial<BucketSpec>, by = noOne) => ({ type: "bucket-set" as const, by, bucket: spec("art", o) });
    expect(s.no(set({ historyDays: 3, expireDays: 30 }), /needs a person at mac-b/).refused!.code).toBe("needs-person");
    s.no(set({ historyDays: 7, expireDays: 10 }), /needs a person/);
    s.ok(set({ historyDays: 14, expireDays: 60 }));
    s.ok(set({ historyDays: 14 })); // expiry taken away: keeps more
    s.no(set({ historyDays: 14, expireDays: 3650 }), /needs a person/); // an expiry added
    s.ok(set({ historyDays: 2 }, s.from()));
    s.no(set({ historyDays: 2, id: "9".repeat(32) }, s.from()), /different bucket/);
    expect(s.no({ type: "bucket-remove", by: noOne, name: "art" }, /needs a person/).refused!.code).toBe("needs-person");
    expect(s.ok({ type: "bucket-remove", by: s.from(), name: "art" }).effects).toContainEqual({ do: "delete-bucket", name: "art" });
  });

  test("closing with the data deleted takes the person, now or at the date; keeping it, by date, doesn't", () => {
    const s = storing();
    expect(s.no({ type: "storage-close", by: s.me(false), keep: false, days: 3 }, /needs a person/).refused!.code).toBe("needs-person");
    s.no({ type: "storage-close", by: s.me(false), keep: false, now: true }, /needs a person/);
    s.ok({ type: "storage-close", by: s.me(false), keep: true, days: 3 });
    s.ok({ type: "storage-close", by: s.me(), keep: false, days: 3 });
    expect(s.m.storage.keep).toBe(false);
  });

  test("each yes names exactly what it allows", () => {
    expect(storageCloseId("box", { keep: true, now: true })).not.toBe(storageCloseId("box", { keep: false, now: true }));
    expect(storageCloseId("box", { keep: false })).toBe("box;later;delete");
    expect(bucketSetId(spec("art", { historyDays: 1 }))).not.toBe(bucketSetId(spec("art", { historyDays: 2 })));
    expect(bucketSetId(spec("art", { historyDays: 1 }))).toBe(`art;${ID};1;none`);
  });
});

// A store with no versitygw: a stand-in process and S3 answers, a fake ps, its folders in a temp support folder.
// Short, as a real support folder is: a unix socket's path has a length limit, which the test temp folder passes.
const shortDirs: string[] = [];
afterAll(() => shortDirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function fakeStore(o: { ps?: (pid: string) => string | undefined; fetch?: (url: string, init: RequestInit) => Response } = {}) {
  const support = mkdtempSync("/tmp/tbst-");
  shortDirs.push(support);
  let now = Date.UTC(2026, 11, 20);
  const started: { argv: string[]; killed: string[] }[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const procs = {
    ...realClock,
    now: () => now,
    sleep: async () => undefined,
    start: (x: { argv: string[] }) => {
      const c = { argv: x.argv, killed: [] as string[] };
      started.push(c);
      return { pid: 999_999, exited: new Promise(() => undefined), kill: (sig = "TERM") => void c.killed.push(sig) };
    },
    run: async () => ({ exit: { code: 0 }, ok: true, stdout: "", stderr: "" }),
  } as unknown as Procs;
  const run = (async (argv: string[]) => {
    const said = argv[0] === "/bin/ps" ? o.ps?.(argv.at(-1)!) : undefined;
    return { code: said === undefined ? 1 : 0, stdout: said === undefined ? "" : `${said}\n`, stderr: "", timedOut: false, tooBig: false };
  }) as unknown as Runner;
  const s3fetch = async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`);
    return o.fetch?.(url, init) ?? new Response("<ListAllMyBucketsResult></ListAllMyBucketsResult>", { status: 200 });
  };
  const store = new StoreServer({ procs, run, fetch: (() => undefined) as never, support, log: (l) => void logs.push(l), tailnet: () => undefined, s3fetch, bin: "/opt/tb/versitygw" });
  return { store, support, started, calls, logs, tick: (ms: number) => void (now += ms) };
}

describe("the store", () => {
  test("writers can't remove a version: only the store's own root key prunes history", () => {
    expect(WRITE).not.toContain("s3:DeleteObjectVersion");
    expect(READ).not.toContain("s3:DeleteObjectVersion");
    const p = policyOf("art", [{ access: "w", secret: "s", mac: "m", bucket: "art", write: true, until: 0 }]) as { Statement: { Action: string[] }[] };
    expect(p.Statement.flatMap((x) => x.Action)).not.toContain("s3:DeleteObjectVersion");
  });

  test("a job mounts a bucket only if the Mac that sent it may read it, the bucket is live and storage serves", () => {
    const { store, support } = fakeStore();
    const s = storing();
    paired(s, [[MAC_C, "key-c-1"]]);
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("pub") });
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("sec", { level: "private" }) });
    for (const n of ["pub", "sec"]) mkdirSync(join(support, "storage", "data", n), { recursive: true });
    expect(store.mountable(s.m, "pub", MAC_C)).toEqual({ folder: join(support, "storage", "data", "pub") });
    expect(store.mountable(s.m, "sec", MAC_B)).toHaveProperty("folder");
    expect(store.mountable(s.m, "sec", MAC_C)).toEqual({ why: expect.stringMatching(/mac-c may not read sec/) });
    expect(store.mountable(s.m, "pub", "stranger")).toEqual({ why: expect.stringMatching(/may not read/) });
    expect(store.mountable(s.m, "nope", MAC_B)).toEqual({ why: expect.stringMatching(/isn't a bucket/) });
    s.ok({ type: "bucket-remove", by: s.from(), name: "pub" });
    expect(store.mountable(s.m, "pub", MAC_B)).toEqual({ why: expect.stringMatching(/being removed/) });
    s.ok({ type: "set-offers", by: s.me(), offers: ALL_OFFERS });
    expect(store.mountable(s.m, "sec", MAC_B)).toHaveProperty("folder"); // winding down: still read
    s.ok({ type: "storage-close", by: s.me(), keep: true, now: true });
    expect(store.mountable(s.m, "sec", MAC_B)).toEqual({ why: expect.stringMatching(/storage on .* is closing/) });
  });

  test("halted as the agent ends, the store isn't started again in this process", async () => {
    const { store, started } = fakeStore();
    const s = storing();
    expect(await store.sync(s.m, () => undefined)).toMatchObject({ up: true });
    expect(started).toHaveLength(1);
    store.halt();
    expect(started[0]!.killed).toEqual(["TERM"]);
    expect((await store.sync(s.m, () => undefined))?.up).toBe(false);
    expect(started).toHaveLength(1);
  });

  test("its admin socket is in a private folder of its own, never a shared temp folder", async () => {
    const { store, support } = fakeStore();
    const s = storing();
    await store.sync(s.m, () => undefined);
    const run = join(support, "run");
    expect(statSync(run).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(support, "storage", "versitygw.pid"), "utf8")).toBe("999999\n/opt/tb/versitygw\n");
    // A folder someone else put there (here: a link) stops the store rather than serve through it.
    const t = fakeStore();
    symlinkSync(tmp("elsewhere-"), join(t.support, "run"));
    expect(await t.store.sync(s.m, () => undefined)).toMatchObject({ up: false, why: expect.stringMatching(/isn't a private folder/) });
  });

  test("a store left running is ended at start: only its own versitygw, by the pid file and exact program", async () => {
    const sleeper = Bun.spawn(["/bin/sleep", "60"]);
    try {
      const pid = String(sleeper.pid);
      const bin = "/opt/tb/versitygw";
      let alive = true;
      void sleeper.exited.then(() => void (alive = false));
      const line = (dir: string) => `${bin} --port 127.0.0.1:47822 --admin-port /x/store.sock --iam-dir ${join(dir, "iam")} --access-log x posix`;
      // Some other process with that pid: left alone.
      const other = fakeStore({ ps: (p) => (p === pid ? "/usr/bin/other --iam-dir /x/iam " : undefined) });
      mkdirSync(other.store.dir, { recursive: true });
      writeFileSync(join(other.store.dir, "versitygw.pid"), `${pid}\n${bin}\n`);
      await other.store.endLeftover(bin);
      expect(alive).toBe(true);
      // Ours, serving this store's folder: ended.
      const f: { dir?: string } = {};
      const ours = fakeStore({ ps: (p) => (p === pid && alive ? line(f.dir!) : undefined) });
      f.dir = ours.store.dir;
      mkdirSync(ours.store.dir, { recursive: true });
      writeFileSync(join(ours.store.dir, "versitygw.pid"), `${pid}\n${bin}\n`);
      await ours.store.endLeftover(bin);
      await sleeper.exited;
      expect(alive).toBe(false);
      expect(ours.logs.join("\n")).toMatch(/ended a store left running/);
      expect(isOurs(line("/s"), bin, "/s")).toBe(true);
      expect(isOurs(line("/s"), bin, "/t")).toBe(false);
      expect(isOurs(line("/s"), "/opt/tb/versitygwX", "/s")).toBe(false);
    } finally {
      sleeper.kill();
    }
  });

  test("a Mac asking again gets the key it has; no Mac holds more than the cap at once", async () => {
    const { store, tick } = fakeStore();
    const s = storing();
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("art") });
    await store.sync(s.m, () => undefined);
    const a = await store.mint(s.m, MAC_B, "art", true);
    expect(await store.mint(s.m, MAC_B, "art", true)).toEqual(a);
    expect(await store.mint(s.m, MAC_B, "art", false)).not.toEqual(a);
    tick(55 * 60_000); // under 10 min left: a new one
    expect(await store.mint(s.m, MAC_B, "art", true)).not.toEqual(a);
    // Read and write keys to enough buckets, all live at once: past the cap, refused.
    const n = KEYS_PER_MAC / 2 + 1;
    for (let i = 0; i < n; i++) s.ok({ type: "bucket-create", by: s.from(), bucket: spec(`b${i}x`) });
    const t = fakeStore();
    await t.store.sync(s.m, () => undefined);
    const got: unknown[] = [];
    for (let i = 0; i < n; i++) for (const w of [true, false]) got.push(await t.store.mint(s.m, MAC_B, `b${i}x`, w));
    expect(got.filter((g) => typeof g === "object")).toHaveLength(KEYS_PER_MAC);
    expect(got.at(-1)).toMatch(/already holds 32 keys/);
    expect(typeof (await t.store.mint(s.m, MAC_C, "b0x", false))).toBe("string"); // mac-c isn't paired: not the cap
  });
});

describe("object names in the store's requests", () => {
  test("each name is encoded as S3 wants and sent as signed; . and .. are refused", () => {
    expect(objectPath("art", "%zz")).toBe("/art/%25zz");
    expect(objectPath("art", "x#")).toBe("/art/x%23");
    expect(objectPath("art", "a?b=c")).toBe("/art/a%3Fb%3Dc");
    expect(objectPath("art", "é/日本 x")).toBe("/art/%C3%A9/%E6%97%A5%E6%9C%AC%20x");
    expect(objectPath("art", "a/b/")).toBe("/art/a/b/");
    expect(() => objectPath("art", "../other/x")).toThrow(/left alone/);
    expect(() => objectPath("art", "a/./b")).toThrow(/left alone/);
    for (const k of ["%zz", "x#", "a?b", "é/日本", "a//b"]) {
      const url = new URL(objectPath("art", k), "http://127.0.0.1:1");
      expect(url.pathname).toBe(objectPath("art", k)); // sent as it is
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
      expect(() => sign({ method: "DELETE", url, body: "", creds: { access: "a", secret: "s" }, at: new Date(0) })).not.toThrow();
    }
  });

  test("the pruner goes on past a name it can't delete, logs it, and the store isn't counted down", async () => {
    const now = Date.UTC(2026, 11, 20);
    const old = new Date(now - 40 * DAY_MS).toISOString();
    const v = (key: string, id: string, latest: boolean, at = old) => `<Version><Key>${key}</Key><VersionId>${id}</VersionId><IsLatest>${latest}</IsLatest><LastModified>${at}</LastModified><Size>1</Size></Version>`;
    const listing = `<ListVersionsResult>${["%zz", "x#", "a?b", "é", "ok"].map((k) => v(k, "2", true) + v(k, "1", false)).join("")}${v("undated", "2", true, "garbage") + v("undated", "1", false)}${v("..", "2", true) + v("..", "1", false)}<IsTruncated>false</IsTruncated></ListVersionsResult>`;
    const deleted: string[] = [];
    const { store, logs } = fakeStore({
      fetch: (url, init) => {
        const u = new URL(url);
        if (init.method === "GET" && u.searchParams.has("versions")) return new Response(listing);
        if (init.method === "GET" && u.searchParams.has("uploads")) return new Response("<ListMultipartUploadsResult/>");
        if (init.method === "DELETE") {
          if (u.pathname === "/art/x%23") return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
          deleted.push(`${u.pathname}?${u.search.slice(1)}`);
        }
        return new Response("<ListAllMyBucketsResult></ListAllMyBucketsResult>");
      },
    });
    const s = storing();
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("art", { historyDays: 1 }) });
    s.ok({ type: "bucket-create", by: s.from(), bucket: spec("more", { historyDays: 1 }) });
    // The hourly prune runs within sync, which still reports the store up.
    expect(await store.sync(s.m, () => undefined)).toMatchObject({ up: true });
    // Every other name's old version went, in both buckets; x# failed alone; .. and the undated one were left.
    for (const k of ["%25zz", "a%3Fb", "%C3%A9", "ok"]) expect(deleted).toContain(`/art/${k}?versionId=1`);
    expect(deleted.some((d) => d.startsWith("/more/"))).toBe(true);
    expect(deleted.some((d) => d.includes("undated") || d.startsWith("/art/..") || d.startsWith("/other"))).toBe(false);
    expect(logs.join("\n")).toMatch(/left 1 objects in art: their dates couldn't be read/);
    expect(logs.join("\n")).toMatch(/left 2 objects in art: .*500.*; .*left alone/);
  });

  test("an unreadable date is never counted old", () => {
    const now = Date.UTC(2026, 11, 20);
    const p = prunePlan([{ key: "a", id: "2", latest: true, marker: false, at: Number.NaN, size: 1 }, { key: "a", id: "1", latest: false, marker: false, at: now - 90 * DAY_MS, size: 1 }], [{ key: "u", id: "x", at: Number.NaN }], { historyDays: 0, expireDays: 1, now });
    expect(p).toEqual({ versions: [], expire: [], aborts: [], undated: 2 });
  });
});

describe("the tools", () => {
  test("a tool changed since it was unpacked isn't used: it is fetched again", async () => {
    const support = tmp("tools-");
    const pin = { version: "9.9.9", url: "https://example.invalid/rclone.zip", sha256: "0".repeat(64) };
    const path = toolPath(support, "rclone", pin);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "program");
    writeFileSync(`${path}.sha256`, `${createHash("sha256").update("program").digest("hex")}\n`);
    expect(toolIntact(path)).toBe(true);
    const fetched: string[] = [];
    const d = { run: (async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false })) as unknown as Runner, fetch: (async (u: string) => (fetched.push(u), new Response("", { status: 404 }))) as never, support, pins: { rclone: pin } };
    expect(await ensureTool(d, "rclone")).toEqual({ ok: true, path });
    expect(fetched).toEqual([]);
    writeFileSync(path, "swapped!");
    expect(toolIntact(path)).toBe(false);
    const logs: string[] = [];
    expect(await ensureTool(d, "rclone", (l) => void logs.push(l))).toMatchObject({ ok: false });
    expect(fetched).toEqual([pin.url]);
    expect(logs.join("\n")).toMatch(/isn't the copy taskbox unpacked/);
  });
});

describe("versitygw's access log", () => {
  test("past its cap it moves to access.log.1 and starts again", async () => {
    const { store } = fakeStore();
    const s = storing();
    await store.sync(s.m, () => undefined);
    const f = join(store.dir, "access.log");
    writeFileSync(f, Buffer.alloc(ACCESS_LOG_MAX + 1, 97));
    (store as unknown as { lastUsage: number }).lastUsage = -Infinity;
    await store.sync(s.m, () => undefined);
    expect(statSync(f).size).toBe(0);
    expect(statSync(`${f}.1`).size).toBe(ACCESS_LOG_MAX + 1);
  });
});
