// The memory-flat soak: a Mac's agent with a fake host and clock, three paired Macs, 5,000 kept items, five
// watchers on the real socket and a job every turn, in a child process (test/soak-rss.ts) that prints its own
// memory. After warm-up its footprint must stay flat: the heap's slope (after a full collection) at most
// HEAP_SLOPE a turn, and, in the long soak, resident memory's second half at most RSS_RISE above its first. A second run
// leaks on purpose and must fail the same check. A job's start must also come in the turn it was submitted.
// Without TASKBOX_SOAK=1 a short soak runs; CI's soak job runs it long (.github/workflows/ci.yml), with the
// start's time budget too. The app's side of the watch is test/feed-memory-swift.test.ts.
import { expect, test } from "bun:test";
import { join } from "node:path";

const LONG = process.env.TASKBOX_SOAK === "1";
// The heap grows for about the first 35 turns (warm-up), then holds: samples after WARM count.
const TURNS = LONG ? 1000 : 60;
const WARM = LONG ? 200 : 40;
const SAMPLE = LONG ? 10 : 1;
// The heap is a sawtooth, rising 10-20 KB a turn for tens of turns before a drop, so the short soak's 20 turns
// hold it only to a loose slope and catch a big leak (100 items kept a watch line); the long soak holds it to
// 2 KB a turn and catches three items a watch line. Today, short: the slope 4-9 KB a turn, the leak 170-275 KB.
// Long (1,000 turns): the heap 9 MB, its slope 110-120 B a turn, the leak's 7.3-7.7 KB; resident 55-90 MB from
// sample to sample, its halves' medians 3 MB down to 5 MB up (the short soak's within 3.4 MB when quiet), the leak's 9-17 MB.
const HEAP_SLOPE = LONG ? 2_000 : 50_000;
const LEAK = LONG ? 3 : 100;
// Resident memory is checked only in the long soak. In the short one, with its 20 samples, CI's runner (all test files
// at once, memory compressed and paged) showed it up 10.7 and 11.6 MB with the heap flat (slope -23 KB a turn): that
// is the machine, not the agent, and the heap's slope already fails a leak (170-275 KB a turn against 50 KB).
const RSS_RISE = LONG ? 10e6 : Infinity;
// Today a job's start-item comes about 60 ms after its submit in CI (median; 300-500 ms at most), in the same turn:
// the engine's steps over the 5,000-item model and the saves, with no structuredClone since #214 (67 ms with it).
// Checked only with TASKBOX_SOAK=1.
const START_MS = 100;

interface Sample {
  turn: number;
  rss: number;
  heap: number;
}

async function soak(leak: boolean) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "", SOAK_TURNS: String(TURNS), SOAK_SAMPLE: String(SAMPLE), ...(leak ? { SOAK_LEAK: String(LEAK) } : {}) };
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "soak-rss.ts")], { stdout: "pipe", stderr: "inherit", env });
  const out = (await new Response(p.stdout).text()).trim().split("\n").map((l) => JSON.parse(l));
  expect(await p.exited).toBe(0);
  const last = out.pop() as { started: number; maxTurns: number; ms: number[] };
  return { samples: out as Sample[], ...last };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
// The heap's growth a turn, from its medians in the second half and the first of the samples (and the turns they
// sit at): the heap also climbs about 1.3 MB over three or four samples and drops again, at a different turn on each
// run, and a few samples caught in that move neither median, where they moved every pair's slope (Theil-Sen).
const slope = (s: Sample[]) => {
  const half = s.length >> 1;
  const [a, b] = [s.slice(0, half), s.slice(half)];
  return (median(b.map((x) => x.heap)) - median(a.map((x) => x.heap))) / (median(b.map((x) => x.turn)) - median(a.map((x) => x.turn)));
};

// After warm-up: the heap's slope in bytes a turn, and how far resident memory rose from the first half to the second.
function flat(all: Sample[]) {
  const samples = all.filter((s) => s.turn > WARM);
  const half = samples.length >> 1;
  const heapSlope = slope(samples);
  const rssRise = median(samples.slice(half).map((s) => s.rss)) - median(samples.slice(0, half).map((s) => s.rss));
  return { heapSlope, rssRise, ok: heapSlope <= HEAP_SLOPE && rssRise <= RSS_RISE };
}

const MB = (n: number) => (n / 1e6).toFixed(1);

test.serial("soak: the agent and five watchers stay flat in memory, and a leak is caught", async () => {
  const [clean, leaky] = await Promise.all([soak(false), soak(true)]);
  for (const [name, r] of [["clean", clean], ["leak", leaky]] as const) {
    const f = flat(r.samples);
    console.log(`soak (${name}, ${TURNS} turns): heap ${MB(r.samples.at(-1)!.heap)} MB, slope ${f.heapSlope.toFixed(0)} B a turn; resident ${MB(r.samples.at(-1)!.rss)} MB, rose ${MB(f.rssRise)} MB`);
  }
  expect(clean.samples).toHaveLength(TURNS / SAMPLE);
  expect(leaky.samples).toHaveLength(TURNS / SAMPLE);
  const f = flat(clean.samples);
  expect(f.heapSlope).toBeLessThanOrEqual(HEAP_SLOPE);
  expect(f.rssRise).toBeLessThanOrEqual(RSS_RISE);
  // The same check on a run that keeps what it reads: it must fail, or the check catches nothing.
  expect(flat(leaky.samples).ok).toBe(false);
  // Every job's start-item came in the turn it was submitted.
  expect(clean.started).toBe(TURNS);
  expect(clean.maxTurns).toBe(0);
  const ms = median(clean.ms);
  console.log(`soak: a job's start ${ms.toFixed(0)} ms after its submit (median), ${Math.max(...clean.ms).toFixed(0)} ms at most`);
  if (LONG) expect(ms).toBeLessThan(START_MS);
}, LONG ? 900_000 : 120_000);
