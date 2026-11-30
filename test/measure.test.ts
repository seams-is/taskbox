// What each job used and how long its phases took: the guest's probes (untrusted output), the box's
// own readers, the job line and its answers, and the settings taskbox job timings suggests.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ANSWERS, jobsAnswer, timingsAnswer } from "../src/answers.ts";
import { type Config, paths } from "../src/config.ts";
import { withHookFields } from "../src/core/hooks.ts";
import { type JobRecord, readJobs, validJob } from "../src/jobs.ts";
import { Log } from "../src/log.ts";
import { oneJob } from "../src/loop.ts";
import { gpuFile, readGpu, writeGpu } from "../src/measure.ts";
import { gpuPass, POWERMETRICS_ARGS } from "../src/passes/gpu.ts";
import { QueueReader } from "../src/queue.ts";
import { type RateLook, rateFile, readRate, recordRate } from "../src/sourcerate.ts";
import { GitHubActionsSource } from "../src/source.ts";
import { readCapped } from "../src/sys.ts";
import { kindTimings, spread, suggestions } from "../src/timings.ts";
import { labelUsage, linuxDisk, linuxNet, MACOS_USAGE, macDisk, macNet, parseLinuxUsage, parseMacUsage, peakOf, plausible, summarise, type UsageSample, validUsage } from "../src/usage.ts";
import { FakeSys } from "./fake.ts";
import { CFG, loopDeps, PEM, tempRoot, testBox } from "./helpers.ts";

const M = 60_000;
const T0 = 1_800_000_000_000;
const me = process.getuid!();

// Each made up, in the shape the real tools print.
const NETSTAT = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                          4000     0    4000000     4000     0    4000000     0
en0        1500  <Link#4>    aa:bb:cc:dd:ee:01   200000     0  524288000   100000     0  104857600     0
en0        1500  192.168.64    192.168.64.5      200000     -  524288000   100000     -  104857600     -
en1        1500  <Link#5>                          1000     0    1048576     1000     0    2097152     0
`;
const IOREG = `      "Statistics" = {"Operations (Write)"=10,"Bytes (Read)"=1073741824,"Errors (Write)"=0,"Bytes (Write)"=2147483648,"Operations (Read)"=20}
  |   "Statistics" = {"Operations (Write)"=0,"Bytes (Read)"=1048576,"Bytes (Write)"=0,"Operations (Read)"=1}
`;
const MAC = (extra = "") => `total 8589934592
ncpu 4
page 16384
Pages free:                               20000.
Pages wired down:                         50000.
Pages purgeable:                          10000.
File-backed pages:                        80000.
Anonymous pages:                         170000.
Pages occupied by compressor:             50000.
CPU usage: 30.00% user, 20.00% sys, 50.00% idle
${extra}`;
const MAC_FULL = MAC(`Swapins:                                  100.\nSwapouts:                                    64.\noom 0\nspike 5000\n-- netstat\n${NETSTAT}-- ioreg\n${IOREG}`);
const DISKSTATS = `   7       0 loop0 500 0 100000 10 0 0 0 0 0 10 10 0 0 0 0
 252       0 vda 9000 100 2097152 4000 3000 200 4194304 9000 0 5000 13000 0 0 0 0
 252       1 vda1 8000 100 2000000 3900 2900 200 4000000 8900 0 4900 12800 0 0 0 0
 259       0 nvme0n1 10 0 2048 1 0 0 0 0 0 1 1 0 0 0 0
 259       1 nvme0n1p1 10 0 2048 1 0 0 0 0 0 1 1 0 0 0 0
 253       0 dm-0 100 0 9999999 1 0 0 9999999 0 0 1 1 0 0 0 0
`;
const NETDEV = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999    100    0    0    0     0          0         0  9999999     100    0    0    0     0       0          0
  eth0: 104857600  5000    0    0    0     0          0         0 52428800    3000    0    0    0     0       0          0
`;
const LINUX = (o: { spike?: string; steal?: [number, number] } = {}) => `MemTotal:        8000000 kB
MemAvailable:    3000000 kB
ncpu 4
cpu  100 0 100 800 0 0 0 ${o.steal?.[0] ?? 0} 0 0
cpu  200 0 200 1000 0 0 0 ${o.steal?.[1] ?? 0} 0 0
oom 0
pswpin 256
pswpout 512
pagesz 4096
spike ${o.spike ?? ""}
-- netdev
${NETDEV}-- diskstats
${DISKSTATS}`;

describe("the guest's probes, parsed", () => {
  const cases: [string, unknown, unknown][] = [
    ["macOS: anonymous less purgeable, wired and compressed; file cache left out", parseMacUsage(MAC()), { memUsedMB: 4063, memTotalMB: 8192, cpuBusy: 2, cpus: 4 }],
    ["macOS with every extra", parseMacUsage(MAC_FULL), { memUsedMB: 4063, memTotalMB: 8192, cpuBusy: 2, cpus: 4, oom: 0, spikeMB: 5000, netInMB: 501, netOutMB: 102, diskReadMB: 1025, diskWrittenMB: 2048, swapInMB: 2, swapOutMB: 1 }],
    ["macOS network: the en interfaces' own rows", macNet(NETSTAT), { inMB: 501, outMB: 102 }],
    ["macOS disk: each driver", macDisk(IOREG), { readMB: 1025, writtenMB: 2048 }],
    ["Linux: MemTotal less MemAvailable, steal apart from busy", parseLinuxUsage(LINUX({ spike: "4900", steal: [0, 100] })), { memUsedMB: 4883, memTotalMB: 7813, cpuBusy: 2, cpus: 4, steal: 0.8, oom: 0, spikeMB: 4900, swapInMB: 1, swapOutMB: 2, netInMB: 100, netOutMB: 50, diskReadMB: 1025, diskWrittenMB: 2048 }],
    ["Linux disk: whole disks only", linuxDisk(DISKSTATS), { readMB: 1025, writtenMB: 2048 }],
    ["Linux network: loopback left out", linuxNet(NETDEV), { inMB: 100, outMB: 50 }],
    ["an extra out of shape is left out, never the sample", parseLinuxUsage(LINUX({ spike: "90000000" }))?.spikeMB, undefined],
    ["the oom count", parseLinuxUsage(LINUX())?.oom, 0],
  ];
  for (const [name, got, want] of cases) test(name, () => (typeof want === "object" ? expect(got as object).toMatchObject(want as object) : expect(got).toBe(want)));

  test("anything odd reads as no sample, and a backtracking CPU line reads at once", () => {
    for (const bad of ["", "total x", MAC().replace("Anonymous pages", "Other pages"), MAC().replace("total 8589934592", "total 1")]) expect(parseMacUsage(bad)).toBeUndefined();
    for (const bad of ["", LINUX().replace(/^cpu .*\n/m, ""), LINUX().replace("MemAvailable", "MemFree")]) expect(parseLinuxUsage(bad)).toBeUndefined();
    expect(macNet("Name Mtu\n")).toBeUndefined();
    const t0 = performance.now();
    expect(parseLinuxUsage(LINUX().replace(/^cpu .*$/m, `cpu ${"1".repeat(40)}x`))).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("a sample counts only when its totals match the VM the box made", () => {
    const u = { memUsedMB: 1000, memTotalMB: 8000, cpuBusy: 1, cpus: 4 };
    expect(plausible(u, 4, 8192)).toBe(true);
    expect(plausible({ ...u, cpus: 2000, cpuBusy: 1900 }, 4, 8192)).toBe(false);
    expect(plausible({ ...u, memTotalMB: 5_000_000 }, 4, 8192)).toBe(false);
  });

  test("a stream past its cap is cut and the child told to go; a guest past the cap gives no sample", async () => {
    let killed = 0;
    const big = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(10_000).fill(65)) });
    const r = await readCapped(big, 65_536, () => killed++);
    expect([r.text.length, r.over, killed]).toEqual([65_536, true, 1]);
    const { engineFor } = await import("../src/vm.ts");
    const sys = new FakeSys();
    let out = MAC_FULL;
    sys.responders.unshift((cmd, args) => (cmd.endsWith("/tart") && args[0] === "exec" ? { code: 0, stdout: out, stderr: "" } : undefined));
    const t = engineFor("tart", sys, paths(tempRoot(), testBox()));
    const probe = { cmd: MACOS_USAGE, parse: parseMacUsage };
    expect(await t.usage("job-x", probe, 10_000)).toMatchObject({ memUsedMB: 4063 });
    out += "x".repeat(70_000);
    expect(await t.usage("job-x", probe, 10_000)).toBeUndefined();
  });
});

describe("over the job", () => {
  const s = (mem: number, extra: Partial<UsageSample> = {}): UsageSample => ({ memUsedMB: mem, memTotalMB: 8192, cpuBusy: 1, cpus: 4, ...extra });
  test("peak and 90th percentile; counters rise first to last; one that went back is left out", () => {
    expect(summarise(Array.from({ length: 10 }, (_, i) => s(1000 + i * 100, { cpuBusy: i * 0.4 })))).toEqual({ samples: 10, memPeakMB: 1900, memP90MB: 1800, memTotalMB: 8192, cpuPeak: 3.6, cpuP90: 3.2, cpus: 4 });
    expect(summarise([])).toBeUndefined();
    const u = summarise([s(1000, { spikeMB: 1200, diskReadMB: 100, netInMB: 10 }), s(2000, { spikeMB: 6000, diskReadMB: 300, netInMB: 510 })])!;
    expect(u).toMatchObject({ memSpikeMB: 6000, diskReadMB: 200, netInMB: 500 });
    expect(peakOf(u)).toBe(6000);
    expect(summarise([s(1000, { netInMB: 500 }), s(1000, { netInMB: 10 })])!.netInMB).toBeUndefined();
    expect(summarise([s(1000, { diskReadMB: 100 }), s(1000)])!.diskReadMB).toBeUndefined();
    const oom = parseLinuxUsage(LINUX().replace("oom 0", "oom 3"))!;
    expect(summarise([oom, { ...oom, oom: 4 }])?.oom).toBe(1);
    expect(summarise([oom])?.oom).toBeUndefined();
  });

  test("a usage record out of shape isn't valid, and a job line with one loses the field when read", () => {
    const base = { samples: 1, memPeakMB: 1, memP90MB: 1, memTotalMB: 8192, cpuPeak: 1, cpuP90: 1, cpus: 4 };
    expect(validUsage({ ...base, box: {} })).toBe(true);
    for (const bad of [{ box: { gpuBusy: 101 } }, { box: { extra: 1 } }, { box: [] }, { memSpikeMB: -1 }, { netInMB: 2e12 }, { other: 1 }, { oom: -1 }]) expect(validUsage({ ...base, ...bad })).toBe(false);
    const line: JobRecord = { v: 1, startedAt: 1, endedAt: 2, repo: "example-org/app", result: "passed", vmDeleted: true, guard: "ok", labels: ["taskbox-macos"], usage: base };
    expect(validJob(line)).toBe(true);
    for (const bad of [{ usage: { ...base, cpuPeak: -1 } }, { labels: ["a b"] }, { labels: [] }]) expect(validJob({ ...line, ...bad })).toBe(false);
    const p = paths(tempRoot(), testBox());
    mkdirSync(p.shared, { recursive: true });
    writeFileSync(p.jobsFile, [JSON.stringify({ ...line, usage: { samples: 1, memPeakMB: 9e9 } }), JSON.stringify({ ...line, labels: ["a b"] })].join("\n") + "\n");
    const jobs = readJobs(p, me)!;
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => [j.usage?.memPeakMB, j.labels?.[0]])).toEqual([[1, undefined], [undefined, "taskbox-macos"]]);
  });

});

describe("the box's readers", () => {
  test("the GPU pass runs powermetrics as the guard each minute into root's file; one not root's or out of shape reads as none", async () => {
    const sys = new FakeSys();
    let busy = 0;
    sys.responders.unshift((cmd) => (cmd === "/usr/bin/powermetrics" ? { code: 0, stdout: `GPU HW active residency:  ${(busy += 10)}.00% (389 MHz)\n`, stderr: "" } : undefined));
    const ctx = (writer: boolean) => {
      const p = paths(tempRoot(), testBox());
      mkdirSync(dirname(p.guardState), { recursive: true });
      return { sys, cfg: {} as never, p, log: { write: () => {} }, writer, rootUid: me };
    };
    const c = ctx(true);
    const pass = gpuPass.make(c)!;
    await pass.start!(1000)!();
    for (let i = 1; i < 30; i++) expect(pass.next(1000 + i * 2000, false)).toBeUndefined();
    await pass.next(61_000, false)!();
    expect(readGpu(c.p, me)).toEqual({ v: 1, samples: [{ at: 1000, busy: 10 }, { at: 61_000, busy: 20 }] });
    expect(statSync(gpuFile(c.p)).mode & 0o777).toBe(0o644);
    expect(sys.calls.filter((x) => x.cmd === "/usr/bin/powermetrics").map((x) => x.args)).toEqual([POWERMETRICS_ARGS, POWERMETRICS_ARGS]);
    expect(gpuPass.make(ctx(false))).toBeUndefined();
    expect(readGpu(c.p, me + 1)).toBeUndefined();
    writeGpu(c.p, { v: 1, samples: [{ at: 1, busy: 200 }] });
    expect(readGpu(c.p, me)).toBeUndefined();
  });

  test("a hook's fields go under box, never over the guest's fields or the result", () => {
    const guest = { samples: 4, memPeakMB: 6000, memP90MB: 5000, memTotalMB: 8192, cpuPeak: 3, cpuP90: 2, cpus: 4 };
    const line: Record<string, unknown> = withHookFields({ v: 1, usage: guest, result: "passed" }, { usage: { box: { gpuBusy: 3 }, memPeakMB: 1 }, result: "forged" });
    expect(line).toEqual({ v: 1, usage: { ...guest, box: { gpuBusy: 3 } }, result: "passed" });
  });
});

describe("during a job, through the loop", () => {
  async function run(stdout: string) {
    const sys = new FakeSys();
    sys.responders.unshift((cmd, args) => (cmd.endsWith("/tart") && args[0] === "exec" && String(args.at(-1)).includes("hw.memsize") ? { code: 0, stdout, stderr: "" } : undefined));
    sys.onSpawn = (pr) => {
      if (pr.args[0] === "exec") queueMicrotask(() => pr.opts.onLine?.("Running job: integration"));
    };
    let n = 0;
    const real = sys.sleep.bind(sys);
    sys.sleep = async (ms: number) => {
      if (++n === 40) for (const pr of sys.spawned.filter((x) => x.args[0] === "exec")) pr.exit(0);
      return real(ms);
    };
    const d = loopDeps(sys, tempRoot());
    mkdirSync(d.paths.projectState, { recursive: true });
    mkdirSync(d.paths.shared, { recursive: true });
    const outcome = await oneJob(d, () => "c0ffee0", "c0ffee0");
    return { d, outcome, line: JSON.parse(readFileSync(d.paths.jobsFile, "utf8").trim().split("\n").at(-1)!) };
  }

  test("the job line has the guest's usage and the labels; a guest reporting more than its VM has, or nothing, leaves no usage and the job not failed", async () => {
    const { d, line } = await run(MAC());
    expect(line.usage).toMatchObject({ memPeakMB: 4063, memTotalMB: 8192, cpuPeak: 2, cpus: 4 });
    expect(line.labels).toEqual([d.cfg.label, "taskbox-1-macos"]);
    for (const out of [MAC().replace("total 8589934592", "total 5497558138880").replace("ncpu 4", "ncpu 2000"), ""]) {
      const { outcome, line } = await run(out);
      expect(outcome).toBe("done");
      expect(line.usage?.memPeakMB).toBeUndefined();
    }
  });
});

describe("the answers", () => {
  test("timings --json and jobs --json: answers version, numbers only, odd values read null", () => {
    const u = { samples: 3, memPeakMB: 5000, memP90MB: 4000, memTotalMB: 8192, cpuPeak: 3.5, cpuP90: 2.25, cpus: 4 };
    const all = labelUsage([{ labels: ["taskbox-macos"], usage: u }, { labels: ["taskbox-macos"], className: "merge", usage: { ...u, cpuPeak: 3.25 } }]);
    const a = timingsAnswer([], [], [], all);
    expect(a.answers).toBe(ANSWERS);
    expect(a.usage[1]).toEqual({ label: "taskbox-macos (merge)", jobs: 1, memPeakMB: { median: 5000, p90: 5000 }, cpuPeak: { median: 3.3, p90: 3.3 }, memTotalMB: 8192, cpus: 4 });
    expect(timingsAnswer([], [], [], [{ ...all[0]!, label: "x‮y", memTotalMB: -1, cpus: Infinity }]).usage[0]).toMatchObject({ label: "x y", memTotalMB: null, cpus: null });
    const base = { startedAt: 1, endedAt: 2, job: "build", result: "succeeded", vmDeleted: true, phases: { runnerStarted: 1 } } as unknown as JobRecord;
    const j = jobsAnswer([{ ...base, labels: ["taskbox-macos"], usage: u }, { ...base, labels: ["bad label"] as never, usage: { ...u, extra: 1 } as never, phases: { runnerStarted: -5 } as never }]);
    expect(j.answers).toBe(ANSWERS);
    expect(j.jobs[0]).toMatchObject({ labels: ["taskbox-macos"], usage: { cpuP90: 2.3 }, phases: { runnerStarted: 1 } });
    expect(j.jobs[1]).toMatchObject({ labels: null, usage: null, phases: null });
  });
});

const C2: Config = { ...CFG, vmsAtOnce: 2, linux: { label: "taskbox-linux", image: CFG.image.replace("tahoe", "x"), vmCpus: 4, vmMemoryMB: 8192 } };
const job = (o: { at: number; commit?: string; event?: string; vk?: "macos" | "linux"; queued?: number; run?: number; boot?: number }): JobRecord => ({
  v: 1,
  startedAt: T0 + o.at - M,
  jobAt: T0 + o.at,
  endedAt: T0 + o.at + (o.run ?? 2 * M),
  repo: "example-org/app",
  vmKind: o.vk ?? "linux",
  result: "passed",
  vmDeleted: true,
  guard: "ok",
  ...(o.commit ? { commit: o.commit } : {}),
  ...(o.event ? { event: o.event } : {}),
  phases: { ...(o.queued !== undefined ? { queued: o.queued } : {}), runnerStarted: o.boot ?? 50_000, jobStarted: (o.boot ?? 50_000) + 10_000, jobDone: (o.boot ?? 50_000) + 10_000 + (o.run ?? 2 * M), deleted: (o.boot ?? 50_000) + 19_000 + (o.run ?? 2 * M) },
});
const byName = (cfg: Config, jobs: JobRecord[], rate: RateLook[] = []) => Object.fromEntries(suggestions(cfg, [kindTimings(jobs, "macos"), kindTimings(jobs, "linux")], { jobs, rate }).map((s) => [s.setting, s]));

describe("the timings taskbox job timings suggests", () => {
  test("each kind's phases, and give-way from a macOS boot and a Linux run; too few jobs, no suggestion", () => {
    expect(spread([5, 1, 3, 2, 4])).toEqual({ n: 5, median: 3, p90: 5 });
    expect(spread([])).toBeUndefined();
    const jobs = [...Array.from({ length: 12 }, (_, i) => job({ at: i * M, vk: "macos", boot: 150_000, run: 8 * M })), ...Array.from({ length: 12 }, (_, i) => job({ at: i * M, boot: 60_000, run: 90_000 }))];
    const k = kindTimings(jobs, "linux");
    expect([k.jobs, k.boot?.median, k.ready?.median, k.run?.median, k.cleanup?.median]).toEqual([12, 60_000, 10_000, 90_000, 9_000]);
    expect(byName(C2, jobs).giveWayMinutes?.suggests).toBe(4);
    expect(byName(C2, jobs).busyWithinSeconds?.suggests).toBe(30);
    expect(byName(C2, jobs.slice(0, 3)).giveWayMinutes?.suggests).toBeUndefined();
  });

  test("the queue reader counts each look's GETs that cost, 304s free; each look is kept at most once a minute in a 644 file", async () => {
    const sys = new FakeSys();
    sys.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/installation")) return Response.json({ id: 77 });
      if (u.pathname.endsWith("/access_tokens")) return Response.json({ token: "ghs_" + "Q".repeat(36) });
      const h = { "x-ratelimit-limit": "15000", ETag: `"e${u.search}"` };
      if ((init?.headers as Record<string, string>)["If-None-Match"]) return new Response(null, { status: 304, headers: h });
      return Response.json({ workflow_runs: [] }, { headers: h });
    };
    const r = new QueueReader(sys, 999, PEM, "example-org/app", new Log());
    await r.items();
    expect(r.lastLook).toEqual({ counted: 2, limit: 15000 });
    await r.items();
    expect(r.lastLook).toEqual({ counted: 0, limit: 15000 });
    const p = paths(tempRoot(), testBox());
    mkdirSync(p.shared, { recursive: true });
    const reader = { lastLook: undefined as { counted: number; limit?: number } | undefined, items: async () => ((reader.lastLook = { counted: 3, limit: 5000 }), []) };
    const src = recordRate(new GitHubActionsSource(reader, 15_000), reader, p, me);
    await src.read(T0);
    await src.read(T0 + 15_000);
    expect(readRate(p, me)).toEqual([{ at: T0, counted: 3, limit: 5000 }]);
    expect(statSync(rateFile(p)).mode & 0o777).toBe(0o644);
    expect(readRate(p, me + 1)).toEqual([]);
  });
});
