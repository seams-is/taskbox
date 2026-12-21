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
const TURNS = LONG ? 1000 : 100;
const WARM = LONG ? 200 : 40;
const SAMPLE = LONG ? 10 : 1;
// The heap's growth a turn: the median over every pair of samples LAG turns apart. LAG spans the agent's timers
// (its 15 s peer read and 20 s observe; in the long soak its 60 s heartbeat too), so a leak that grows only on one
// of them still moves every pair. After warm-up the heap (after a full collection) is flat but for steps of up to
// 1.6 MB, up or down, at a random turn, and now and then a climb of about 300 KB a turn for eight turns before a
// drop. Those move only the pairs across them; the medians of each half, the check before, moved by up to 150 KB a
// turn in the short soak and 3.7 KB in the long one, failing clean runs. The short soak's 60 samples (20 before)
// keep a climb to a minority of pairs.
// Measured on taskbox's own test VMs, under full CPU load: short (100 turns, 60 runs), clean 0.5-4.5 KB a turn,
// the leak (100 items kept a watch line) 239-240 KB; long (17 runs), clean 0-250 B a turn, one item kept a watch
// line 3.1-3.2 KB, three 7.5-7.8 KB. In CI's long soak resident memory's halves' medians moved 5.6 MB down to
// 4.2 MB up, clean or leaking.
const LAG = LONG ? 20 : 4;
const HEAP_SLOPE = LONG ? 1_000 : 50_000;
const LEAK = LONG ? 1 : 100;
// Resident memory is checked only in the long soak. In the short one CI's runner (all test files at once, memory
// compressed and paged) showed it up 10.7 and 11.6 MB with the heap flat: that is the machine, not the agent.
const RSS_RISE = LONG ? 10e6 : Infinity;
// A job's start-item comes in the turn it was submitted (maxTurns 0, always checked), and costs the agent about
// 40 ms of its own CPU time (median): the engine's steps over the 5,000-item model and the saves. The long soak
// bounds that CPU time, not the wall-clock wait: on CI's shared runners the wait's median ran 51-292 ms (61-154
// over the last nine runs) from machine noise alone, while on taskbox's test VM wall-clock and CPU both came to
// 39-42 ms in six runs; on CI's first run of this check 61 ms of CPU for 62 of wall-clock, and 76 for 98 in the loaded short soak (CPU runs at or under the wait). The limit, 150 ms, is
// above every CPU median seen on CI and 3.5 times the VM's. A blocked loop or a start that got slower costs CPU and is caught; a busy neighbour
// is not. The wall-clock wait is still printed. Checked only with TASKBOX_SOAK=1.
const START_MS = 150;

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
  const last = out.pop() as { started: number; maxTurns: number; ms: number[]; cpu: number[] };
  return { samples: out as Sample[], ...last };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const slope = (s: Sample[]) => {
  const k = LAG / SAMPLE;
  return median(s.slice(k).map((b, i) => (b.heap - s[i]!.heap) / (b.turn - s[i]!.turn)));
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
  const cpu = median(clean.cpu);
  console.log(`soak: a job's start ${ms.toFixed(0)} ms after its submit (median), ${Math.max(...clean.ms).toFixed(0)} ms at most; ${cpu.toFixed(0)} ms of the agent's CPU (median)`);
  if (LONG) expect(cpu).toBeLessThan(START_MS);
}, LONG ? 900_000 : 120_000);
