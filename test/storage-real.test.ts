// Opt-in, real storage I/O, run only inside a throwaway VM (never on a Mac someone uses): TASKBOX_REAL_STORAGE=1.
// On macOS: the pinned versitygw and rclone downloaded and checked; the store started; a bucket made, written and
// read through crypt with an hour's key; a read key refused a write; a file put back from an old version; the
// bucket's ciphertext folder read and NFS-mounted as a job's VM does; a write key that can't remove a version or
// reach another bucket; odd object names pruned one by one; the pruner; the bucket and store removed. Then the
// store's life: stopped as the agent ends (Quit, stop, restart), and a crashed agent's store ended at the next start.
// On Linux (TASKBOX_RCLONE names a linux rclone): a bucket's folder written through crypt and FUSE-mounted.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { create, DAY_MS, type Model } from "../src/engine/index.ts";
import { realClock } from "../src/shell/clock.ts";
import { realRun } from "../src/shell/run.ts";
import { realProcs } from "../src/shell/work/proc.ts";
import { cryptOverFolder, cryptOverS3, mountArgv, obscure, RCLONE_BASE } from "../src/shell/storage/rclone.ts";
import { StoreServer } from "../src/shell/storage/server.ts";
import { objectPath, S3, S3Error } from "../src/shell/storage/s3.ts";
import { ensureTool } from "../src/shell/storage/tools.ts";
import { tmp } from "./tmpclean.ts";

const ON = process.env.TASKBOX_REAL_STORAGE === "1";
const MAC = platform() === "darwin";
const KEY = Buffer.alloc(32, 42);

async function sh(argv: string[], env: Record<string, string> = {}, input?: string): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(argv, { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? "/tmp", ...env }, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

function model(): Model {
  const m = create({ name: "store-mac", uid: 501 }, "4.0.0");
  const b = (name: string, id: string) => ({ name, id: id.repeat(32), level: "paired" as const, historyDays: 7, state: "live" as const, owner: "store-mac", since: 0 });
  m.storage = { state: "on", since: 0, buckets: { art: b("art", "a"), other: b("other", "b") } };
  m.peers["reader-mac"] = { name: "reader-mac", pairing: "paired" } as Model["peers"][string];
  return m;
}

(ON && MAC ? test.serial : test.skip)(
  "macOS: the store end to end, encrypted, versioned, restored, mounted, pruned and removed",
  async () => {
    const support = tmp("store-real-");
    const procs = realProcs(realClock);
    const log: string[] = [];
    const deps = { run: realRun, fetch: (u: string, i: RequestInit) => fetch(u, i), support };
    // The test temp folder is too deep for a unix socket's 104 bytes: the socket goes in a short one.
    const sockDir = mkdtempSync("/tmp/tbs-");
    const store = new StoreServer({ procs, ...deps, sockDir, log: (l) => log.push(l), tailnet: () => undefined });
    const rc = await ensureTool(deps as never, "rclone");
    if (!rc.ok) throw new Error(rc.why);
    expect((await sh([rc.path, "reveal", obscure("pass-alpha")])).out.trim()).toBe("pass-alpha");
    const m = model();
    try {
      const f = await store.sync(m, () => {});
      expect({ up: f?.up, why: f?.why, log }).toMatchObject({ up: true });
      const w = await store.mint(m, "store-mac", "art", true);
      if (typeof w === "string") throw new Error(w);
      const env = (versionAt?: string) => ({ ...RCLONE_BASE, ...cryptOverS3("b", "art", KEY, { url: store.url(), access: w.access, secret: w.secret, ...(versionAt ? { versionAt } : {}) }) });
      const src = join(support, "h.txt");
      writeFileSync(src, "hello-alpha\n");
      expect((await sh([rc.path, "copyto", src, "b:d/h.txt"], env())).code).toBe(0);
      writeFileSync(join(support, "big"), Buffer.alloc(30_000_000, 7));
      expect((await sh([rc.path, "copyto", join(support, "big"), "b:d/big", "--s3-chunk-size", "5M", "--s3-upload-cutoff", "5M"], env())).code).toBe(0);
      expect((await sh([rc.path, "cat", "b:d/h.txt"], env())).out).toBe("hello-alpha\n");
      // Ciphertext on disk: the name and the bytes.
      const data = store.folderOf("art")!;
      expect((await sh(["/usr/bin/grep", "-rl", "hello-alpha", data])).out).toBe("");
      // A read key can't write.
      const r = await store.mint(m, "reader-mac", "art", false);
      if (typeof r === "string") throw new Error(r);
      const renv = { ...RCLONE_BASE, ...cryptOverS3("b", "art", KEY, { url: store.url(), access: r.access, secret: r.secret }) };
      expect((await sh([rc.path, "cat", "b:d/h.txt"], renv)).out).toBe("hello-alpha\n");
      expect((await sh([rc.path, "copyto", src, "b:d/no.txt"], renv)).code).not.toBe(0);
      expect(await store.mint(m, "reader-mac", "art", true)).toMatch(/read-only/);
      // Restore: overwrite, then put back the version from before.
      const before = new Date(Date.now() + 1500).toISOString().replace(/\.\d+Z$/, "Z");
      await Bun.sleep(3000);
      writeFileSync(src, "changed\n");
      expect((await sh([rc.path, "copyto", src, "b:d/h.txt"], env())).code).toBe(0);
      const both = { ...env(), ...cryptOverS3("old", "art", KEY, { url: store.url(), access: w.access, secret: w.secret, versionAt: before }) };
      expect((await sh([rc.path, "copyto", "old:d/h.txt", "b:d/h.txt"], both)).code).toBe(0);
      expect((await sh([rc.path, "cat", "b:d/h.txt"], env())).out).toBe("hello-alpha\n");
      // A job's view: crypt over the ciphertext folder, then an NFS mount of it, read-only.
      const fenv = { ...RCLONE_BASE, ...cryptOverFolder("f", data, KEY) };
      expect((await sh([rc.path, "cat", "f:d/h.txt"], fenv)).out).toBe("hello-alpha\n");
      const at = join(support, "mnt");
      mkdirSync(at);
      const mount = Bun.spawn(mountArgv("macos", rc.path, "f", at), { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...fenv }, stdout: "ignore", stderr: "ignore" });
      try {
        for (let i = 0; i < 30 && !existsSync(join(at, "d", "h.txt")); i++) await Bun.sleep(500);
        expect(readFileSync(join(at, "d", "h.txt"), "utf8")).toBe("hello-alpha\n");
        expect(() => writeFileSync(join(at, "d", "x"), "x")).toThrow();
      } finally {
        await sh(["/sbin/umount", at]);
        mount.kill();
      }
      // A write key removes nothing for good: deleting a version is refused (only a delete marker is allowed),
      // and it reaches no other bucket: no list, no read, no copy out of it.
      const root = store.s3();
      await root.call("PUT", objectPath("other", "secret"), {}, "other-bucket-data");
      const wk = new S3({ url: store.url(), creds: { access: w.access, secret: w.secret } });
      const firstId = (await (async () => { for await (const p of root.versions("art")) return p.find((v) => v.key.length > 0)!; })())!;
      const denied = async (f: () => Promise<unknown>) => f().then(() => "allowed", (e) => (e instanceof S3Error ? e.code : String(e)));
      expect(await denied(() => wk.dropVersion("art", firstId.key, firstId.id))).toBe("AccessDenied");
      expect(await denied(() => wk.call("GET", "/other", { "list-type": "2" }))).toBe("AccessDenied");
      expect(await denied(() => wk.call("GET", objectPath("other", "secret")))).toBe("AccessDenied");
      expect(await denied(() => wk.call("PUT", objectPath("art", "copied"), {}, "", { "x-amz-copy-source": "/other/secret" }))).toBe("AccessDenied");
      expect(await denied(() => wk.call("PUT", objectPath("other", "x"), {}, "w"))).toBe("AccessDenied");
      // Its own bucket still works for it.
      expect(await denied(() => wk.call("GET", "/art", { "list-type": "2" }))).toBe("allowed");
      // Odd names, put twice each with the store's root (as a raw S3 client could), are all pruned one by one.
      const odd = ["%zz", "x#", "a?b", "é/日本 語", "q+r=s&t", "sp ace"];
      for (const k of odd) for (const body of ["one", "two"]) await root.call("PUT", objectPath("art", k), {}, body);
      const listed = new Set<string>();
      for await (const p of root.versions("art")) for (const v of p) listed.add(v.key);
      expect(odd.filter((k) => !listed.has(k))).toEqual([]);
      // The pruner: with no history kept, the overwritten versions go.
      await store.readUsage(m); // sync reads it every 5 min
      const usage1 = (await store.sync({ ...m }, () => {}))!;
      expect(usage1.usage.art!.live).toBeGreaterThan(30_000_000);
      await store.prune({ ...m, storage: { ...m.storage, buckets: { art: { ...m.storage.buckets.art!, historyDays: 0 } } } }, Date.now() + DAY_MS);
      expect(log.some((l) => l.includes("pruned"))).toBe(true);
      expect(log.filter((l) => /left|couldn't finish/.test(l))).toEqual([]);
      const after = new Map<string, number>();
      for await (const p of root.versions("art")) for (const v of p) after.set(v.key, (after.get(v.key) ?? 0) + 1);
      expect(odd.map((k) => [k, after.get(k)])).toEqual(odd.map((k) => [k, 1]));
      // Closing: the bucket, then the store.
      await store.dropBucket("art");
      expect(store.folderOf("art")).toBeUndefined();
    } finally {
      await store.dropStore();
      rmSync(sockDir, { recursive: true, force: true });
    }
    expect(existsSync(join(support, "storage"))).toBe(false);
  },
  600_000,
);

(ON && !MAC ? test.serial : test.skip)(
  "Linux: a bucket's folder, written through crypt, FUSE-mounted read-only as a job's VM does",
  async () => {
    const bin = process.env.TASKBOX_RCLONE!;
    const dir = tmp("bucket-linux-");
    const data = join(dir, "data");
    mkdirSync(data);
    expect((await sh([bin, "reveal", obscure("pass-alpha")])).out.trim()).toBe("pass-alpha");
    const env = { ...RCLONE_BASE, ...cryptOverFolder("f", data, KEY) };
    writeFileSync(join(dir, "h.txt"), "hello-linux\n");
    expect((await sh([bin, "copyto", join(dir, "h.txt"), "f:d/h.txt"], env)).code).toBe(0);
    const at = join(dir, "mnt");
    mkdirSync(at);
    const mount = Bun.spawn(mountArgv("linux", bin, "f", at), { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...env }, stdout: "ignore", stderr: "ignore" });
    try {
      for (let i = 0; i < 30 && !existsSync(join(at, "d", "h.txt")); i++) await Bun.sleep(500);
      expect(readFileSync(join(at, "d", "h.txt"), "utf8")).toBe("hello-linux\n");
      expect(() => writeFileSync(join(at, "d", "x"), "x")).toThrow();
    } finally {
      await sh(["fusermount3", "-u", at]);
      mount.kill();
    }
  },
  300_000,
);

// The versitygw processes serving this store's folder, by ps.
async function serving(dir: string): Promise<string[]> {
  const r = await sh(["/bin/ps", "-axww", "-o", "pid=,args="]);
  return r.out.split("\n").filter((l) => l.includes("versitygw") && l.includes(join(dir, "iam")));
}

(ON && MAC ? test.serial : test.skip)(
  "macOS: the store stops as the agent ends (Quit, stop, restart), and a crashed agent's store is ended at the next start",
  async () => {
    const support = mkdtempSync("/tmp/tbl-");
    const deps = { run: realRun, fetch: (u: string, i: RequestInit) => fetch(u, i), support };
    const dir = join(support, "storage");
    const m = model();
    // An agent in its own process: the store started, then ended as the shell ends it (how), or killed (crash).
    const child = join(support, "agent.ts");
    writeFileSync(child, `
      import { create } from ${JSON.stringify(join(import.meta.dir, "../src/engine/index.ts"))};
      import { realClock } from ${JSON.stringify(join(import.meta.dir, "../src/shell/clock.ts"))};
      import { realRun } from ${JSON.stringify(join(import.meta.dir, "../src/shell/run.ts"))};
      import { realProcs } from ${JSON.stringify(join(import.meta.dir, "../src/shell/work/proc.ts"))};
      import { StoreServer } from ${JSON.stringify(join(import.meta.dir, "../src/shell/storage/server.ts"))};
      const m = ${JSON.stringify(m)};
      const store = new StoreServer({ procs: realProcs(realClock), run: realRun, fetch: (u, i) => fetch(u, i), support: ${JSON.stringify(support)}, log: () => {}, tailnet: () => undefined });
      const f = await store.sync(m, () => {});
      console.log(f?.up ? "UP" : "DOWN " + f?.why);
      const how = process.argv[2];
      if (how === "quit") { await store.stop(true); process.exit(0); }
      if (how === "stop") { store.halt(); process.exit(0); }
      await new Promise(() => {}); // crash: killed from outside
    `);
    const agent = async (how: string) => {
      const p = Bun.spawn([process.execPath, child, how], { stdout: "pipe", stderr: "pipe" });
      if (how !== "crash") {
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        expect({ how, out: out.trim(), err: err.trim().slice(-400) }).toMatchObject({ out: "UP" });
        return;
      }
      const reader = p.stdout.getReader();
      let said = "";
      while (!said.includes("\n")) said += new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
      expect(said.trim()).toBe("UP");
      process.kill(p.pid, "SIGKILL");
      await p.exited;
    };
    const gone = async () => {
      for (let i = 0; i < 20 && (await serving(dir)).length; i++) await Bun.sleep(250);
      return serving(dir);
    };
    try {
      expect((await ensureTool(deps as never, "versitygw")).ok).toBe(true);
      // Quit and stop (also restart's path): nothing left running.
      await agent("quit");
      expect(await gone()).toEqual([]);
      await agent("stop");
      expect(await gone()).toEqual([]);
      // A crash leaves it running, with every key it holds; the next agent's start ends it and serves.
      await agent("crash");
      expect((await serving(dir)).length).toBe(1);
      const left = (await serving(dir))[0]!.trim().split(/\s+/)[0];
      const logs: string[] = [];
      const next = new StoreServer({ procs: realProcs(realClock), ...deps, log: (l) => logs.push(l), tailnet: () => undefined });
      expect(await next.sync(m, () => {})).toMatchObject({ up: true });
      expect(logs.join("\n")).toContain(`pid ${left}`);
      const now = await serving(dir);
      expect(now.length).toBe(1);
      expect(now[0]!.trim().split(/\s+/)[0]).not.toBe(left);
      // Another process that only looks like it (same name, not ours) is never touched.
      const decoy = Bun.spawn(["/bin/sh", "-c", "exec -a versitygw /bin/sleep 30"]);
      writeFileSync(join(dir, "versitygw.pid"), `${decoy.pid}\n${join(support, "x", "versitygw")}\n`);
      await next.stop();
      await next.endLeftover(join(support, "x", "versitygw"));
      expect(decoy.killed || decoy.exitCode !== null).toBe(false);
      decoy.kill();
      await next.stop(true);
      expect(await gone()).toEqual([]);
    } finally {
      for (const l of await serving(dir)) process.kill(Number(l.trim().split(/\s+/)[0]), "SIGKILL");
      rmSync(support, { recursive: true, force: true });
    }
  },
  600_000,
);
