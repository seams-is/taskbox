// The minimal benchmark suite: sizes and counts that must not grow, and timings that must stay linear.
// Counts and bytes are exact and always checked. Timings are loose (ratios, or 5-10x today's), and checked only
// with TASKBOX_BENCH=1, as CI does in a run of this file alone: in the whole suite, and more so with
// --concurrent, a loaded machine misses them. Without it the timed work still runs and its results are checked.
// Today's numbers are in each comment. A budget that fails is a regression to fix, not a number to raise
// without saying why. CLI cold start and binary size are in .github/workflows/ci.yml (the compiled job).
// Every test here is serial, with room for a loaded machine (test/setup.ts).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type NetworkInterfaceInfo, tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_WAIT_MS, scan, status, step, stepScanningAll, stored } from "../src/engine/index.ts";
import { realHost } from "../src/shell/host.ts";
import { tailscaleNetwork } from "../src/shell/tailnet.ts";
import { directNetwork } from "../src/shell/direct.ts";
import { appPersonKey, PersonReader, personFailing } from "../src/shell/keys.ts";
import { CODESIGN } from "../src/shell/update/app.ts";
import type { Runner } from "../src/shell/run.ts";
import { freshShell, load, save } from "../src/shell/store.ts";
import { bigItems } from "./bench-kit.ts";
import { keyPair } from "./sshsig.ts";
import { ALL_OFFERS, installed, BOX_NAME } from "./engine-kit.ts";
import { localHandler } from "../src/shell/service.ts";
import { appendLog, closeLog, freshFolder } from "../src/shell/work/folder.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { FakeClock, installed as installShell, mac, settle } from "./shell-kit.ts";
import { rig, TART } from "./work-fake.ts";
import { e2e, twoMacs } from "./e2e-kit.ts";
import type { FakeMac } from "./work-fake.ts";
import { TURN_MS } from "../src/shell/agent.ts";
import { read as readStats } from "../src/shell/procstats.ts";
import { tmp } from "./tmpclean.ts";
import { quietJob } from "./quiet-job.ts";
import { type Io, main } from "../src/shell/main.ts";

const TIMED = process.env.TASKBOX_BENCH === "1";
// A timing budget, checked only with TASKBOX_BENCH=1.
const within = (ms: number, budget: number) => {
  if (TIMED) expect(ms).toBeLessThan(budget);
};
const LONG = 60_000;

const withItems = (n: number) => {
  const b = installed();
  // A new items object, never one changed in place: the engine keeps what it worked out per model object.
  b.m = { ...b.m, items: { ...b.m.items, ...bigItems(n) } };
  return b;
};
const best = (runs: number, f: () => void): number => {
  let t = Infinity;
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    f();
    t = Math.min(t, performance.now() - s);
  }
  return t;
};

// 1,000 finished items: status 75 KB (75 B an item), state 220 KB (220 B an item).
test.serial("bytes: a status reply and the state file grow no faster per finished item than today's, with room", () => {
  const b = withItems(1000);
  expect(JSON.stringify(status(b.m, b.now)).length / 1000).toBeLessThanOrEqual(150);
  expect(JSON.stringify(stored(b.m)).length / 1000).toBeLessThanOrEqual(300);
}, LONG);

// A status with a Mac's whole history: test/status-size.test.ts.

// Today step(tick) is linear in items: 200 -> 2,000 is about 8x, 2,000 items about 0.7 ms (1.6 ms before its rows
// walked only the items in their states, and 6 ms before a tick that moves nothing stopped copying the model).
// What is left is mostly the invariants.
test.serial("time: step(tick) scales no worse than linearly in items", () => {
  const small = withItems(200);
  const big = withItems(2000);
  const tick = (b: typeof small) => () => void step(b.m, { type: "tick" }, b.now);
  const t200 = best(5, tick(small));
  const t2000 = best(5, tick(big));
  console.log(`bench: step(tick) ${t200.toFixed(2)} ms at 200 items, ${t2000.toFixed(2)} ms at 2,000`);
  within(t2000 / Math.max(t200, 0.05), 25);
  within(t2000, 25);
}, LONG);

// A tick that moves nothing checks the same guards whatever the history: each row on items walks only the items
// in its states, and W.files and B.prune wait for their due time. Before, every item row checked every item, and
// at 2,000 finished items that was 20,004 guards.
test.serial("count: an idle tick checks 3 guards at 0, 200 or 2,000 finished items", () => {
  const checked = (n: number, f = step) => {
    const b = withItems(n);
    step(b.m, { type: "tick" }, b.now);
    scan.checked = 0;
    const r = f(b.m, { type: "tick" }, b.now);
    expect(r.fired).toEqual([]);
    return scan.checked;
  };
  expect([checked(0), checked(200), checked(2000)]).toEqual([3, 3, 3]);
  expect(checked(2000, stepScanningAll)).toBe(16004);
}, LONG);

// Today 1,000 items save in about 2 ms.
test.serial("time: save() of 1,000 items takes at most 50 ms, and load() reads it back", () => {
  const b = withItems(1000);
  const path = join(tmp("bench-"), "state.json");
  within(best(3, () => save(path, b.m, freshShell())), 50);
  expect(Object.keys(load(path, b.m.self, "4.0.0", b.now)!.model.items)).toHaveLength(1000);
}, LONG);

// A Mac's interfaces: Wi-Fi on a LAN, loopback, Tailscale's tunnel and a VM bridge (direct.ts lanOf).
const nic = (address: string, internal = false) => [{ family: "IPv4", address, netmask: "255.255.255.0", internal, mac: "00:00:00:00:00:00", cidr: `${address}/24` }] as NetworkInterfaceInfo[];
const LAN = { lo0: nic("127.0.0.1", true), en0: nic("192.168.1.20"), utun4: nic("100.64.0.1"), bridge100: nic("192.168.64.1") };

// An idle minute's launches on one Mac with both networks, Tailscale's and the direct path, as runAgent has them:
// twelve turns of the host's facts and the work executors' look at what runs. tailscale: its app there and up.
async function idleMinute(o: { tailscale: boolean; paired: string }) {
  const counts: Record<string, number> = {};
  const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
  const run: Runner = async (argv) => {
    const name = argv[0]!.split("/").at(-1)!;
    counts[name] = (counts[name] ?? 0) + 1;
    if (argv[2] === "hw.memsize") return out(String(64 * 1024 ** 3));
    if (argv[0] === "/usr/bin/sw_vers") return out("26.1");
    if (argv[0] === "/usr/bin/pmset") return out(" sleep 0\n");
    if (argv[0] === "/usr/bin/osascript") return out(String(500e9));
    if (argv[0]!.endsWith("/Tailscale")) return out(JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.64.0.1"] }, Peer: {} }));
    return out("1");
  };
  let now = 0;
  const network = tailscaleNetwork({ run, now: () => now, exists: () => o.tailscale });
  const direct = directNetwork({ interfaces: () => LAN });
  const host = realHost(run, tmpdir(), () => ALL_OFFERS, () => [{ address: o.paired, direct: !o.tailscale }], () => now, () => true, undefined, [network, direct]);
  const r = rig();
  let f = await host.facts();
  const turn = async () => {
    f = await host.facts();
    await r.work.observe();
    now += TURN_MS;
    await r.mac.advance(TURN_MS);
  };
  await turn();
  for (const k of Object.keys(counts)) delete counts[k];
  const launched = r.mac.argvs.length;
  for (let i = 0; i < 60_000 / TURN_MS; i++) await turn();
  const work = r.mac.argvs.slice(launched).map((a) => (a[0] === TART ? `tart ${a[1]}` : a[0]!.split("/").at(-1)!));
  return { counts, work, reads: network.reads(), facts: f };
}

// Today, a minute: Tailscale's status 4 (every 15 s; 12 when every turn read it), ps 0 (12: it runs only while a VM
// runs or starts), and once a minute each the disk (osascript), memory pressure (sysctl), sleep (pmset) and tart
// list. What can't change (macOS version, RAM) or changes slowly (sntp, fdesetup) is read at the first turn, before
// the minute. The direct path reads the interfaces in process: it launches nothing.
test.serial("count: an idle minute launches Tailscale 4 times and ps never", async () => {
  const { counts, work, reads, facts } = await idleMinute({ tailscale: true, paired: "100.64.0.2" });
  console.log(`bench: an idle minute launches ${JSON.stringify(counts)} and ${JSON.stringify(work)}`);
  expect(counts).toEqual({ Tailscale: 4, osascript: 1, sysctl: 1, pmset: 1 });
  expect(work).toEqual(["tart list"]);
  expect(reads).toBe(1 + 4);
  expect(facts.network?.selfOnline).toBe(true);
}, LONG);

// No Tailscale, paired directly: the same minute launches no Tailscale at all (its app isn't there, which is a
// file check), and nothing for the direct path.
test.serial("count: a direct-only Mac's idle minute launches no Tailscale, and ps never", async () => {
  const { counts, work, facts } = await idleMinute({ tailscale: false, paired: "192.168.1.30" });
  console.log(`bench: a direct-only idle minute launches ${JSON.stringify(counts)} and ${JSON.stringify(work)}`);
  expect(counts).toEqual({ osascript: 1, sysctl: 1, pmset: 1 });
  expect(work).toEqual(["tart list"]);
  expect([facts.network?.selfOnline, facts.failing]).toEqual([true, []]);
}, LONG);

// Two paired Macs, each the real background process (startShell), the box with the real work executors, left
// idle for a minute. Today each wakes 12 times, on its one timer (the turn every 5 s; peer reads, the export,
// the listener and the service's own jobs share its wakeups), where four 5 s timers and three more woke it 59
// times. Each signs 8 times: a status read of the other every 15 s (its request) and its answer to the other's
// read (its reply), the read that tells it the other is there; no ps runs. Over the direct path (TLS with pinned
// certificates, one connection kept per peer) the counts are the same.
async function idlePair(fm: FakeMac, tls: boolean) {
  let everys = 0;
  const every = fm.every;
  fm.every = (ms, f) => (everys++, every(ms, f));
  const { here, box } = await twoMacs(fm, undefined, undefined, { tls });
  // runAgent's own jobs (GitHub's probe, the restarter, the bundle watch), on the same timer as there.
  for (const ms of [TURN_MS, TURN_MS, 2 * TURN_MS]) box.agent.ticker.every(ms, () => {});
  const signs = { here: 0, box: 0 };
  for (const [k, m] of [["here", here], ["box", box]] as const) {
    const key = m.agent.d.key;
    const sign = key.sign.bind(key);
    key.sign = (t: string) => (signs[k]++, sign(t));
  }
  // A signed exchange takes real time (the TLS handshake, the sockets) that fake time doesn't, so a second advanced
  // over one in flight moved its signatures into the next second, or past the minute's end. Each exchange signs twice
  // (the request, then the reply) and is done when its fetch has answered, so after every fake second this waits,
  // by those counts and not by a wall-clock sleep, until every exchange that began has finished.
  let answered = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const exchange = String(url).endsWith("/v1") && init?.method === "POST";
    try {
      return await realFetch(url, init);
    } finally {
      if (exchange) answered++;
    }
  }) as typeof fetch;
  const second = async () => {
    await fm.advance(1_000);
    for (let spins = 0, calm = 0; calm < 2; spins++) {
      if (spins > 5_000) throw new Error(`an exchange never finished: ${signs.here + signs.box} signatures, ${answered} answered`);
      await Bun.sleep(1);
      calm = signs.here + signs.box === 2 * answered ? calm + 1 : 0;
    }
  };
  try {
    for (let s = 0; s < 30; s++) await second();
    const signed = { ...signs };
    const woke = { here: here.agent.ticker.wakeups, box: box.agent.ticker.wakeups };
    const launched = fm.argvs.length;
    for (let s = 0; s < 60; s++) await second();
    const wakeups = { here: here.agent.ticker.wakeups - woke.here, box: box.agent.ticker.wakeups - woke.box };
    const counted = { here: signs.here - signed.here, box: signs.box - signed.box };
    const ps = fm.argvs.slice(launched).filter((a) => a[0] === "/bin/ps").length;
    console.log(`bench: an idle minute: wakeups ${JSON.stringify(wakeups)}, ps ${ps}, signatures ${JSON.stringify(counted)}`);
    expect(wakeups).toEqual({ here: 12, box: 12 });
    expect(everys).toBe(0); // nothing periodic runs on a timer of its own
    expect(ps).toBe(0);
    expect(counted).toEqual({ here: 8, box: 8 });
  } finally {
    globalThis.fetch = realFetch;
  }
}


e2e("count: an idle minute wakes each Mac 12 times, launches no ps, and signs 8 times", (fm) => idlePair(fm, false), 120_000, { serial: true });
e2e("count: the same idle minute over the direct path's TLS", (fm) => idlePair(fm, true), 120_000, { serial: true });

// The recorder's part of a turn (telemetry.ts): taskbox's own memory and CPU read in process (procstats.ts), the
// warnings and the snapshot worked out from the model. With a fake host and executor, a turn starts no process.
test.serial("count: the recorder adds no spawns to an idle turn", async () => {
  let spawns = 0;
  const b = Bun as unknown as Record<"spawn" | "spawnSync", (...a: unknown[]) => unknown>;
  const [spawn, spawnSync] = [b.spawn, b.spawnSync];
  b.spawn = (...a) => (spawns++, spawn(...a));
  b.spawnSync = (...a) => (spawns++, spawnSync(...a));
  try {
    const a = mac(BOX_NAME, { clock: new FakeClock(), stats: () => readStats() });
    await a.agent.start({ loop: false });
    installShell(a.agent);
    await a.agent.turn();
    await a.agent.turn();
    expect((await a.agent.about()).telemetry!.process.memory).toBeGreaterThan(0);
  } finally {
    [b.spawn, b.spawnSync] = [spawn, spawnSync];
  }
  expect(spawns).toBe(0);
}, LONG);

// The person key's part of a turn (service.ts host.facts): while the key is changed and not accepted, or its
// handover is due and dismissed, each read runs codesign and the app. Today: one read a minute, so over ten
// minutes of 5 s turns 20 spawns, not 240.
test("count: a changed person key or a handover due runs the app at most once a minute", async () => {
  const PERSON = keyPair({ app: "ssh:taskbox-person" }).key;
  let spawns = 0;
  const run: Runner = async (argv) => {
    spawns++;
    return { code: 0, stdout: argv[0] === CODESIGN ? "" : `changed ${PERSON}\nhandover-due\n`, stderr: "", timedOut: false, tooBig: false };
  };
  let now = 0;
  const reader = new PersonReader(() => appPersonKey(run, "/Applications/Taskbox.app", tmpdir(), { trust: "release" }), () => now);
  await reader.again(true);
  const before = spawns;
  for (let t = 0; t < 120; t++) {
    expect(personFailing(reader, true)).toEqual(["person-key", "person-handover"]);
    await Promise.resolve();
    now += 5000;
  }
  const per = spawns - before;
  console.log(`bench: ${per} spawns for the person key in ten minutes of turns`);
  expect(per).toBeLessThanOrEqual(2 * 10);
});

// Today about 75 MB for 5,000 items and three peers.
test.serial("memory: a 5,000-item model with three peers holds at most 250 MB", async () => {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "bench-rss.ts")], { stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH ?? "" } });
  const [mb, items] = (await new Response(p.stdout).text()).trim().split(" ").map(Number);
  await p.exited;
  expect(items).toBe(5000);
  expect(mb).toBeLessThanOrEqual(250);
}, LONG);

// A Mac's agent with 2,000 kept items, read by five watching menus (the app, CLIs): what a tick and a turn's
// facts cost it, the step, the save check and every watch line together. Today about 3 ms a tick and 7 ms for
// facts (14 ms each before the step copied only once a row fired, the save check stopped copying and
// serialising, and the watchers shared one view). A tick that moves nothing copies nothing.
test.serial("time: an agent's tick and facts with 2,000 items and five watchers", async () => {
  const a = mac(BOX_NAME, { clock: new FakeClock() });
  await a.agent.start({ loop: false });
  installShell(a.agent);
  const items = bigItems(2000);
  for (const i of Object.values(items)) i.since = a.agent.now;
  a.agent.model = { ...a.agent.model, items: { ...a.agent.model.items, ...items } };
  const handle = localHandler(a.agent, {} as never, fileBinding(join(a.dir, "binding.json"), join(a.dir, "none")), "4.0.0");
  let lines = 0;
  for (let i = 0; i < 5; i++) await handle({ op: "watch" }, () => void lines++, () => {}, () => {});
  const tick = best(10, () => void a.agent.apply({ type: "tick" }));
  const facts = best(10, () => void a.agent.apply({ type: "facts", facts: { ramGB: 64 } }));
  console.log(`bench: agent tick ${tick.toFixed(2)} ms, facts ${facts.toFixed(2)} ms, ${lines} watch lines`);
  within(tick, 10);
  within(facts, 20);
  expect(lines).toBeGreaterThan(0);
  const before = a.agent.model;
  expect(a.agent.apply({ type: "tick" }).model).toBe(before);
}, LONG);

// A chatty job's log: 10,000 lines. Today about 30 ms on one open descriptor (about 370 ms when each line
// opened, appended and closed the file).
test.serial("time: 10,000 log lines take at most 120 ms", () => {
  const f = freshFolder(join(tmp("bench-log-"), "j"));
  const s = performance.now();
  for (let i = 0; i < 10_000; i++) appendLog(f, `line ${i} of what a chatty job prints`);
  const t = performance.now() - s;
  closeLog(f);
  console.log(`bench: 10,000 log lines in ${t.toFixed(0)} ms`);
  within(t, 120);
  expect(readFileSync(f.log, "utf8").split("\n")).toHaveLength(10_001);
}, LONG);

// A step that fires copies the model once, with the engine's own copy (engine.ts copy, about 5x structuredClone's
// speed), and a save serialises it without copying. At 5,000 items: a job's start 45 ms in the soak (67 ms when
// both used structuredClone), save 2.5 ms (7 ms), step(facts) 10 ms (13 ms).
test.serial("count: a step and a save use no structuredClone of the model", () => {
  const b = withItems(1000);
  const real = globalThis.structuredClone;
  let n = 0;
  globalThis.structuredClone = ((v: unknown, o?: StructuredSerializeOptions) => (n++, real(v, o))) as typeof structuredClone;
  try {
    const r = step(b.m, { type: "facts", facts: { ramGB: 63 } }, b.now);
    expect(r.fired.length).toBeGreaterThan(0);
    save(join(tmp("bench-"), "state.json"), r.model, freshShell());
  } finally {
    globalThis.structuredClone = real;
  }
  expect(n).toBe(0);
}, LONG);

// taskbox job logs, following a job that prints nothing for a minute: how often it asks, and what each Mac signs.
// Today at most 9 reads a minute, each held by the agent until there is something to show (LOG_WAIT_MS); 60
// before, one a second, each a signed exchange on both Macs when the job is on a paired Mac.
describe("count: taskbox job logs, a quiet minute", () => {
  for (const where of ["here", "on a paired Mac"] as const) {
    test.serial(`${where}: about one read each LOG_WAIT_MS`, async () => {
      const { clock, a, b, signs } = await quietJob();
      const at = where === "here" ? b : a;
      const dir = tmp("cli-");
      const handle = localHandler(at.agent, {} as never, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
      let calls = 0;
      const io: Io = {
        call: (req) =>
          new Promise((resolve) => {
            calls++;
            let got: Record<string, unknown> = {};
            void handle(structuredClone(req), (v) => void (got = v as Record<string, unknown>), () => resolve(got), () => {});
          }),
        stream: async () => {},
        out: () => {},
        tty: false,
        prompt: async () => "",
        sleep: (ms) => clock.sleep(ms),
      };
      let ended = false;
      void main(["job", "logs", "j", ...(where === "here" ? [] : ["the-box"])], io, () => clock.now()).then(() => (ended = true));
      await settle();
      // Counted from here: the first read brings the log so far.
      calls = 0;
      signs.a = signs.b = 0;
      for (let s = 0; s < 60; s++) await clock.advance(1000);
      expect(ended).toBe(false);
      const most = Math.ceil(60_000 / LOG_WAIT_MS) + 1;
      expect(calls).toBeLessThanOrEqual(most);
      expect(calls).toBeGreaterThan(0);
      // Each read of the paired Mac: this Mac signs its request and the other its reply. Nothing else here
      // signs: the agents' own loops don't run.
      expect(signs.a).toBeLessThanOrEqual(where === "here" ? 0 : most);
      expect(signs.b).toBeLessThanOrEqual(where === "here" ? 0 : most);
      b.exec.ctx!.report({ type: "item-finished", id: "j", result: "exit 0" });
      for (let s = 0; s < 100 && !ended; s++) await clock.advance(1000), await Bun.sleep(5);
      expect(ended).toBe(true);
    }, LONG);
  }
});
