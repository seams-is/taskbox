// S7, bounds: nothing a paired Mac or a job sends can make this Mac store or hold without limit. Each limit is a
// named constant, and each is refused or cut with words that say the limit and what to do.
import { describe, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { QUEUED_MAX, VM_MEMORY_MIN_GB } from "../src/engine/index.ts";
import { DISK_FLOOR_GB, KEPT_OUTPUT_MAX, LOG_MAX, OUTPUTS_MAX, SOURCE_MAX, STAGED_BYTES_MAX, STAGED_FILES_MAX } from "../src/shell/limits.ts";
import { realRun } from "../src/shell/run.ts";
import { unpackInto } from "../src/shell/source.ts";
import { Incoming, stagingProblem } from "../src/shell/upload.ts";
import { appendLog, folderIn, NOTE } from "../src/shell/work/folder.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { DEFAULT_IMAGES, IMAGES, oldImage, serveFolderProblem } from "../src/shell/work/order.ts";
import { copyCapped, Kept } from "../src/shell/work/proc.ts";
import { Pulls } from "../src/shell/work/pull.ts";
import { serveOrderOf } from "../src/shell/work/serve.ts";
import { Tart } from "../src/shell/work/tart.ts";
import { VM_CPUS } from "../src/shell/work/vm.ts";
import { installed, MAC_B, paired } from "./engine-kit.ts";
import { FakeClock, mac } from "./shell-kit.ts";
import { FakeMac, item, of, rig, SOFTNET, TART } from "./work-fake.ts";
import { tmp } from "./tmpclean.ts";

const GB = 1e9;

describe("code sent ahead of its job", () => {
  test("a Mac's second archive past its share is refused, the same archive again is not, and space below the floor refuses any", () => {
    const dir = join(tmp("bounds-"), "uploads", "mac-b");
    mkdirSync(dir, { recursive: true });
    const staged = (n: number) => join(dir, `${String(n).padStart(64, "0")}.tar`);
    const plenty = 500 * GB;
    expect(stagingProblem(staged(1), SOURCE_MAX, { me: "the-box", peer: "mac-b", free: plenty })).toBeUndefined();
    writeFileSync(staged(1), "");
    truncateSync(staged(1), SOURCE_MAX);
    // A second archive while the first is still waiting: over STAGED_BYTES_MAX, so refused with the limit and what to do.
    expect(stagingProblem(staged(2), 1, { me: "the-box", peer: "mac-b", free: plenty })).toBe(
      `place the jobs mac-b already sent, or wait up to an hour for the code to be dropped, then send this one again: mac-b already has 2 GB of code on the-box for jobs it hasn't placed yet, and the-box holds at most ${STAGED_FILES_MAX} archives or 2 GB from one Mac`,
    );
    // The same archive again (a retry) replaces itself, so it doesn't count against itself.
    expect(stagingProblem(staged(1), SOURCE_MAX, { me: "the-box", peer: "mac-b", free: plenty })).toBeUndefined();
    // This Mac's own code (the CLI here) has no share, only the floor.
    expect(stagingProblem(staged(2), 1, { me: "the-box", free: plenty })).toBeUndefined();
    expect(stagingProblem(staged(2), 2 * GB, { me: "the-box", free: 11 * GB })).toMatch(/^the-box has 10\.2 GB free, and taking 1\.9 GB of code would leave less than the 10 GB taskbox keeps free: free some space on the-box, then send it again$/);
    expect(STAGED_BYTES_MAX).toBe(SOURCE_MAX);
    expect(DISK_FLOOR_GB).toBe(10);
  });

  test("archives still coming count, by number too, and stop counting once they land or are dropped", () => {
    const dir = join(tmp("bounds-"), "uploads", "mac-c");
    const file = (n: number) => join(dir, `${String(n).padStart(64, "0")}.tar`);
    const plenty = { me: "the-box", peer: "mac-c", free: 500 * GB };
    const coming = Array.from({ length: STAGED_FILES_MAX }, (_, i) => new Incoming(file(i), 10, "0".repeat(64)));
    expect(stagingProblem(file(99), 10, plenty)).toMatch(/at most 10 archives/);
    for (const c of coming) c.abort();
    expect(stagingProblem(file(99), 10, plenty)).toBeUndefined();
    const big = new Incoming(file(1), SOURCE_MAX, "0".repeat(64));
    expect(stagingProblem(file(2), 1, plenty)).toMatch(/mac-c already has 2 GB of code on the-box/);
    big.abort();
    expect(stagingProblem(file(2), 1, plenty)).toBeUndefined();
  });

  test("through the agent: a paired Mac's second 2 GB archive is refused while its first is still coming; this Mac's own isn't", async () => {
    const a = mac("the-box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const first = a.agent.incoming("mac-b", SOURCE_MAX, "a".repeat(64));
    expect(typeof first).toBe("object");
    expect(a.agent.incoming("mac-b", SOURCE_MAX, "b".repeat(64))).toMatch(/mac-b already has 2 GB of code on the-box/);
    const own = a.agent.incoming("the-box", SOURCE_MAX, "c".repeat(64));
    expect(typeof own).toBe("object");
    for (const i of [first, own]) if (typeof i === "object") i.abort();
  });
});

describe("the engine's queue", () => {
  test(`a paired Mac's ${QUEUED_MAX + 1}st waiting job is refused with the limit; this Mac's own are not counted`, () => {
    const b = paired(installed());
    b.ok({ type: "pause", by: b.me() }); // so every job waits
    for (let i = 0; i < QUEUED_MAX; i++) b.submit({ id: `q${i}`, kind: "host", memoryGB: 0 }, b.from(MAC_B));
    b.no({ type: "submit", by: b.from(MAC_B), item: { id: "one-more", kind: "host", shape: "job", memoryGB: 0 } }, `mac-b already has ${QUEUED_MAX} jobs waiting on the-box, the most taskbox queues from one Mac: wait for some to start, or cancel some (taskbox job list the-box), then place it again`);
    b.submit({ id: "mine", kind: "host", memoryGB: 0 });
    b.ok({ type: "cancel", by: b.from(MAC_B), id: "q0" });
    b.submit({ id: "one-more", kind: "host", memoryGB: 0 }, b.from(MAC_B));
  });

  test("a VM with less than 1 GB of memory is refused (memoryGB 0 skipped the guard); host jobs names none", () => {
    const b = paired(installed());
    for (const memoryGB of [0, 0.5]) b.no({ type: "submit", by: b.from(MAC_B), item: { id: "v", kind: "linux", shape: "job", memoryGB } }, `a VM needs at least ${VM_MEMORY_MIN_GB} GB of memory: use --memory 1 or more`);
    b.submit({ id: "v", kind: "linux", memoryGB: 1 }, b.from(MAC_B));
    b.submit({ id: "h", kind: "host", memoryGB: 0 }, b.from(MAC_B));
  });
});

describe("what a job prints and leaves", () => {
  test("10 MB of output keeps the last 1 MB", () => {
    const k = new Kept();
    const line = "x".repeat(1023);
    for (let i = 0; i < 10 * 1024; i++) k.push(`${i} ${line}`);
    const text = k.text();
    expect(text.length).toBeLessThanOrEqual(KEPT_OUTPUT_MAX);
    expect(text.length).toBeGreaterThan(KEPT_OUTPUT_MAX - 2048);
    expect(text.endsWith(`${10 * 1024 - 1} ${line}`)).toBe(true);
  });

  test("a copy to a file stops at its max and says it passed", async () => {
    const dir = tmp("bounds-");
    const f = join(dir, "out.tar");
    const stream = (n: number) => new Blob([Buffer.alloc(n, 1)]).stream();
    let fd = openSync(f, "w");
    let over = 0;
    expect(await copyCapped(stream(5000), fd, 4096, () => over++)).toBe(true);
    closeSync(fd);
    expect([over, statSync(f).size <= 4096]).toEqual([1, true]);
    fd = openSync(f, "w");
    expect(await copyCapped(stream(4096), fd, 4096, () => over++)).toBe(false);
    closeSync(fd);
    expect([over, statSync(f).size]).toEqual([1, 4096]);
  });

  test("a VM job's outputs past the limit don't come back, and its log says why", async () => {
    const r = rig();
    r.items.set("j1", item("j1", { kind: "linux", memoryGB: 4 }));
    r.orders.set("j1", { image: DEFAULT_IMAGES.linux, command: ["make"], outputs: ["out"] });
    r.mac.outputsBytes = OUTPUTS_MAX + 1;
    r.mac.commands.set("make", (_a, c) => {
      c.line(STARTED);
      c.exit({ code: 0 });
    });
    const started = r.work.handle({ do: "start-item", id: "j1", vm: "tb-j1" });
    await r.mac.advance(10_000);
    await started;
    await r.work.handle({ do: "clean-up", id: "j1" });
    expect(of(r, "item-finished")).toHaveLength(1);
    expect(r.work.outputs("j1")).toBeUndefined();
    expect(readFileSync(r.work.logOf("j1"), "utf8")).toContain("taskbox: the outputs passed 2 GB, taskbox's limit, so none came back: leave less in out/, or compress it there first");
  });

  test("a host job's outputs past the limit are dropped, with the same words", async () => {
    const r = rig();
    r.items.set("h1", item("h1", { memoryGB: 1 }));
    r.orders.set("h1", { command: ["make"], outputs: ["out"] });
    r.mac.outputsBytes = OUTPUTS_MAX + 1;
    const started = r.work.handle({ do: "start-item", id: "h1" });
    await r.mac.advance(1_000);
    await started;
    await r.work.handle({ do: "clean-up", id: "h1" });
    expect(r.work.outputs("h1")).toBeUndefined();
    expect(readFileSync(r.work.logOf("h1"), "utf8")).toContain("taskbox: the outputs passed 2 GB, taskbox's limit, so none came back: leave less in out/, or compress it there first");
  });

  test("an item's log stops at its limit with one note saying so", () => {
    const f = folderIn(tmp("bounds-"));
    const line = "y".repeat(64 * 1024 - 1);
    for (let i = 0; i < LOG_MAX / (64 * 1024) + 20; i++) appendLog(f, line);
    const text = readFileSync(f.log, "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LOG_MAX);
    expect(text.endsWith(`${NOTE}taskbox: the log reached 10 MB, taskbox's limit for one job, so the rest of its output is left out: print less, or write it to a file in out/\n`)).toBe(true);
    expect(text.split(NOTE).length).toBe(2);
  });
});

describe("images", () => {
  // A pull that names its size: the disk's bytes come only after it.
  function pullOf(mac: FakeMac, gb: number) {
    mac.pullDoes = (a, c) => {
      c.line(`pulling disk (${gb} GB compressed)...`);
      queueMicrotask(() => {
        if (c.done) return;
        c.line("100%");
        mac.images.add(a[1]!);
        c.exit();
      });
    };
  }

  test("an image that wouldn't leave the floor free unpacked is never downloaded, with the numbers", async () => {
    const mac = new FakeMac();
    const tart = new Tart(mac, { bin: TART, home: "/Users/builder", softnet: SOFTNET });
    let free = 50 * GB;
    const pulls = new Pulls(tart, mac, () => free);
    pullOf(mac, 30);
    const big = await pulls.get("ghcr.io/someone/huge:1").done;
    expect(big).toEqual({ full: "ghcr.io/someone/huge:1 is 30 GB to download, up to 60 GB once unpacked, and this Mac has 46.6 GB free: taskbox keeps 10 GB free, so it didn't download it. Free some space on this Mac, or use a smaller image" });
    expect(mac.images.has("ghcr.io/someone/huge:1")).toBe(false);
    free = 200 * GB;
    expect(await pulls.get("ghcr.io/someone/huge:1").done).toBeUndefined();
    expect(mac.images.has("ghcr.io/someone/huge:1")).toBe(true);
  });

  test("the VM job's reason is those words, as they are", async () => {
    const r = rig();
    r.disk.free = 20 * GB;
    pullOf(r.mac, 10);
    r.items.set("j1", item("j1", { kind: "linux", memoryGB: 4 }));
    r.orders.set("j1", { image: "ghcr.io/someone/big:1", command: ["x"] });
    await r.work.handle({ do: "start-item", id: "j1", vm: "tb-j1" });
    expect(r.events.find((e) => e.type === "item-start-failed")).toMatchObject({ reason: "vm", why: expect.stringMatching(/^ghcr\.io\/someone\/big:1 is 10 GB to download, up to 20 GB once unpacked, and this Mac has 18\.6 GB free/) });
  });

  test("old copies of taskbox's own images go on the daily tidy; pinned ones and a person's own stay", async () => {
    const r = rig();
    const old = ["ghcr.io/cirruslabs/ubuntu:latest", "ghcr.io/cirruslabs/macos-tahoe-base:latest", `ghcr.io/cirruslabs/ubuntu@sha256:${"1".repeat(64)}`];
    const keep = [IMAGES.linux.image, IMAGES.macos.image, IMAGES.macosXcode.image, "ghcr.io/someone/own:latest"];
    for (const i of [...old, ...keep]) r.mac.images.add(i);
    for (const i of old) expect([i, oldImage(i)]).toEqual([i, true]);
    for (const i of keep) expect([i, oldImage(i)]).toEqual([i, false]);
    await r.work.observe();
    expect([...r.mac.images].sort()).toEqual([...keep].sort());
    expect(r.logs).toContain(`deleting ${old[0]}: an older copy of one of taskbox's own images, which no job here needs`);
    // Not again for a day, unless the disk runs low.
    r.mac.images.add(old[0]!);
    await r.mac.advance(2 * 60_000);
    await r.work.observe();
    expect(r.mac.images.has(old[0]!)).toBe(true);
    r.disk.free = 30 * GB;
    await r.mac.advance(2 * 60_000);
    await r.work.observe();
    expect(r.mac.images.has(old[0]!)).toBe(false);
  });

  test("a VM is always sized: memory, and CPUs as asked or 4, never past the Mac's cores less two", async () => {
    const run = async (cpus: number | undefined, cores?: number) => {
      const r = rig();
      if (cores) r.disk.cores = cores;
      r.items.set("j1", item("j1", { kind: "linux", memoryGB: 1 }));
      r.orders.set("j1", { image: DEFAULT_IMAGES.linux, command: ["x"], ...(cpus ? { cpus } : {}) });
      const s = r.work.handle({ do: "start-item", id: "j1", vm: "tb-j1" });
      await r.mac.advance(10_000);
      await s;
      return r.mac.tartArgvs("set")[0]!.slice(2);
    };
    expect(await run(undefined)).toEqual(["tb-j1", "--memory", "1024", "--cpu", String(VM_CPUS)]);
    expect(await run(16, 10)).toEqual(["tb-j1", "--memory", "1024", "--cpu", "8"]);
    expect(await run(undefined, 4)).toEqual(["tb-j1", "--memory", "1024", "--cpu", "2"]);
  });
});

describe("the CLI's own side (S10 leftovers)", () => {
  async function outputsTar(): Promise<string> {
    const d = tmp("bounds-");
    mkdirSync(join(d, "out", "sub"), { recursive: true });
    writeFileSync(join(d, "out", "a.txt"), "new");
    writeFileSync(join(d, "out", "sub", "b.txt"), "new");
    const tar = join(d, "outputs.tar");
    expect((await realRun(["/usr/bin/tar", "-cf", tar, "-C", d, "out"], { limitMs: 30_000, maxBytes: 64_000 })).code).toBe(0);
    return tar;
  }

  test("--out never overwrites a file already there: it stops before writing anything and names it; --force overwrites", async () => {
    const tar = await outputsTar();
    const into = tmp("bounds-");
    mkdirSync(join(into, "sub"));
    writeFileSync(join(into, "sub", "b.txt"), "mine");
    expect(await unpackInto(realRun, tar, into)).toBe(`${join(into, "sub", "b.txt")} is already there, and taskbox doesn't overwrite files: move it, choose another folder, or add --force to overwrite it`);
    expect(existsSync(join(into, "a.txt"))).toBe(false);
    expect(readFileSync(join(into, "sub", "b.txt"), "utf8")).toBe("mine");
    expect(await unpackInto(realRun, tar, into, true)).toBeUndefined();
    expect(readFileSync(join(into, "sub", "b.txt"), "utf8")).toBe("new");
    // Folders already there are fine: only files are never written over.
    const fresh = join(tmp("bounds-"), "new");
    expect(await unpackInto(realRun, tar, fresh)).toBeUndefined();
    expect(readFileSync(join(fresh, "a.txt"), "utf8")).toBe("new");
  });

  test("serve refuses the disk, the home folder and the folders above it, at the CLI and at the agent", () => {
    const home = homedir();
    for (const d of ["/", home, `${home}/`, "/Users"]) expect([d, serveFolderProblem(d, home)]).toEqual([d, expect.stringMatching(/^taskbox won't serve .*: everything in it would be on the internet\. Serve a folder that holds only the site's files$/)]);
    expect(serveFolderProblem(join(home, "site"), home)).toBeUndefined();
    expect(serveOrderOf({ image: DEFAULT_IMAGES.linux, source: { dir: home } })).toMatch(/^taskbox won't serve/);
    expect(serveOrderOf({ image: DEFAULT_IMAGES.linux, source: { dir: join(home, "site") } })).toMatchObject({ source: { dir: join(home, "site") } });
  });

  test("serve leaves out dotfiles at any depth: '.?*' and never the folder itself", async () => {
    const d = tmp("bounds-");
    for (const p of ["sub/.hid", ".git"]) mkdirSync(join(d, "site", p), { recursive: true });
    for (const p of ["index.html", ".env", "sub/page.html", "sub/.secret", "sub/.hid/x", ".git/config"]) writeFileSync(join(d, "site", p), "x");
    const tar = join(d, "code.tar");
    // The very argv serve.ts packs with.
    expect((await realRun(["/usr/bin/tar", "-cf", tar, "--exclude", ".?*", "-C", join(d, "site"), "."], { limitMs: 30_000, maxBytes: 64_000 })).code).toBe(0);
    const list = (await realRun(["/usr/bin/tar", "-tf", tar], { limitMs: 30_000, maxBytes: 64_000 })).stdout.trim().split("\n").sort();
    expect(list).toEqual(["./", "./index.html", "./sub/", "./sub/page.html"]);
    expect(readFileSync(join(import.meta.dir, "..", "src", "shell", "work", "serve.ts"), "utf8")).toContain('"--exclude", ".?*", "-C", src.dir, "."');
  });
});
