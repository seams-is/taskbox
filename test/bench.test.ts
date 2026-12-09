// The minimal benchmark suite: sizes and counts that must not grow, and timings that must stay linear.
// Counts and bytes are exact; timings are loose (ratios, or 5-10x today's) so CI noise doesn't fail them.
// Today's numbers are in each comment. A budget that fails is a regression to fix, not a number to raise
// without saying why. CLI cold start and binary size are in .github/workflows/ci.yml (the compiled job).
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { status, step, stored } from "../src/engine/index.ts";
import { realHost } from "../src/shell/host.ts";
import type { Runner } from "../src/shell/run.ts";
import { freshShell, load, save } from "../src/shell/store.ts";
import { BODY_MAX, seal } from "../src/shell/wire.ts";
import { bigItems } from "./bench-kit.ts";
import { ALL_OFFERS, installed } from "./engine-kit.ts";
import { testKey } from "./shell-kit.ts";
import { rig } from "./work-fake.ts";

// Switch on when plan PR 1 lands (status sends open and recent items only): set to true.
const STATUS_OPEN_ONLY = false;

const withItems = (n: number) => {
  const b = installed();
  Object.assign(b.m.items, bigItems(n));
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
const sealed = (b: ReturnType<typeof withItems>) => seal(testKey(), { kind: "reply", from: "mac-a", to: "mac-b", at: b.now, body: { status: status(b.m, b.now) } });

// 1,000 finished items: status 75 KB (75 B an item), state 220 KB (220 B an item).
test("bytes: a status reply and the state file grow no faster per finished item than today's, with room", () => {
  const b = withItems(1000);
  expect(JSON.stringify(status(b.m, b.now)).length / 1000).toBeLessThanOrEqual(150);
  expect(JSON.stringify(stored(b.m)).length / 1000).toBeLessThanOrEqual(300);
});

// With plan PR 1 a status lists open and recent items only, so a Mac's history can't make it unreadable.
test.skipIf(!STATUS_OPEN_ONLY)("bytes: status after 1,000 finished items is at most 20 KB, and 5,000 sealed fit BODY_MAX", async () => {
  expect(JSON.stringify(status(withItems(1000).m, 0)).length).toBeLessThanOrEqual(20 * 1024);
  expect((await sealed(withItems(5000))).m.length).toBeLessThan(BODY_MAX);
});

// Today (plan PR 1 not yet in) it fails at about 2,600; this holds the line until then.
test("bytes: a sealed status of 2,000 finished items still fits BODY_MAX", async () => {
  expect((await sealed(withItems(2000))).m.length).toBeLessThan(BODY_MAX);
});

// Today step(tick) is linear in items: 200 -> 2,000 is about 10x, 2,000 items about 6 ms.
test("time: step(tick) scales no worse than linearly in items", () => {
  const small = withItems(200);
  const big = withItems(2000);
  const tick = (b: typeof small) => () => void step(b.m, { type: "tick" }, b.now);
  const t200 = best(5, tick(small));
  const t2000 = best(5, tick(big));
  expect(t2000 / Math.max(t200, 0.05)).toBeLessThan(25);
  expect(t2000).toBeLessThan(60);
});

// Today 1,000 items save in about 2 ms.
test("time: save() of 1,000 items takes at most 50 ms, and load() reads it back", () => {
  const b = withItems(1000);
  const path = join(mkdtempSync(join(tmpdir(), "bench-")), "state.json");
  expect(best(3, () => save(path, b.m, freshShell()))).toBeLessThan(50);
  expect(Object.keys(load(path, b.m.self, "4.0.0", b.now)!.model.items)).toHaveLength(1000);
});

// A turn's process spawns: the host's facts and the work executors' observe, run twice so what is cached
// for minutes (sntp, fdesetup, the disk) is out of the second. Counted here, plus Tailscale's status where
// the app is (a CI Mac has none). Today 2 here: Tailscale's status and the one ps for running VMs; the rest
// (macOS version, RAM, sleep, pressure, tart list, vm_stat, plutil) is cached or read only when needed.
test("count: an idle turn spawns at most 3 processes", async () => {
  let spawns = 0;
  const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
  const run: Runner = async (argv) => {
    spawns++;
    if (argv[2] === "hw.memsize") return out(String(64 * 1024 ** 3));
    if (argv[0] === "/usr/bin/sw_vers") return out("26.1");
    if (argv[0] === "/usr/bin/pmset") return out(" sleep 0\n");
    if (argv[0] === "/usr/bin/osascript") return out(String(500e9));
    return out("1");
  };
  let now = 0;
  const host = realHost(run, tmpdir(), () => ALL_OFFERS, () => 1, () => now, () => true);
  const r = rig();
  const turn = async () => {
    await host.facts();
    await r.work.observe();
    now += 5000;
  };
  await turn();
  const before = spawns + r.mac.argvs.length;
  await turn();
  const per = spawns + r.mac.argvs.length - before;
  console.log(`bench: ${per} spawns in an idle turn`);
  expect(per).toBeGreaterThan(0);
  expect(per).toBeLessThanOrEqual(3);
});

// Today about 75 MB for 5,000 items and three peers.
test("memory: a 5,000-item model with three peers holds at most 250 MB", async () => {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "bench-rss.ts")], { stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH ?? "" } });
  const [mb, items] = (await new Response(p.stdout).text()).trim().split(" ").map(Number);
  await p.exited;
  expect(items).toBe(5000);
  expect(mb).toBeLessThanOrEqual(250);
});
