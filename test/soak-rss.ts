// Child of test/soak.test.ts: a Mac's agent as it runs for hours, in its own process. A fake host and clock, three
// paired Macs, a model at its kept-items cap, five watchers on the real local socket (the menu app's watch, app:
// true, as app/Sources/Feed.swift asks) reading every line, and a job submitted over the socket and finishing every
// turn. Every SAMPLE turns it prints its own memory as a JSON line: resident, and the heap after a full collection.
// Last, a line with how long each job took from submit to its start-item effect, in wall-clock and in this process's CPU time. It reads only itself.
// SOAK_TURNS, SOAK_SAMPLE: how long and how often. SOAK_LEAK=n: each watcher keeps n items of every line, a leak
// on purpose, so the test sees its check fail.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KEPT_MAX } from "../src/engine/index.ts";
import { TURN_MS } from "../src/shell/agent.ts";
import type { ExecutorCtx, WorkEffect } from "../src/shell/effects.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { ask, listen, request } from "../src/shell/socket.ts";
import { bigItems } from "./bench-kit.ts";
import { confirm, FakeClock, FakeExecutor, installed, mac, Net, settle, type Mac } from "./shell-kit.ts";

const TURNS = Number(process.env.SOAK_TURNS ?? 300);
const SAMPLE = Number(process.env.SOAK_SAMPLE ?? 10);
const LEAK = Number(process.env.SOAK_LEAK ?? 0);
const WATCHERS = 5;
const PEER_ITEMS = 500;

// Each job's wait from submit to its start-item effect, in turns and ms. Kept in fixed arrays, so the soak's own
// records don't grow.
const waitTurns = new Int32Array(TURNS).fill(-1);
const waitMs = new Float64Array(TURNS);
const waitCpu = new Float64Array(TURNS);
let sentTurn = 0;
let sentAt = 0;
let sentCpu = 0;
// This process's own CPU time (user + system), in ms: what the start cost, whatever else the machine was doing.
const cpuNow = () => {
  const c = process.cpuUsage();
  return (c.user + c.system) / 1000;
};
class Timed extends FakeExecutor {
  turn = 0;
  override async handle(e: WorkEffect, ctx: ExecutorCtx) {
    if (e.do === "start-item" && e.id === `soak-${sentTurn}`) (waitTurns[sentTurn - 1] = this.turn - sentTurn), (waitMs[sentTurn - 1] = performance.now() - sentAt), (waitCpu[sentTurn - 1] = cpuNow() - sentCpu);
    return super.handle(e, ctx);
  }
}

const clock = new FakeClock();
const net = new Net();
const exec = new Timed();
const box = mac("box", { clock, net, exec });
const peers = ["mac-b", "mac-c", "mac-d"].map((n) => mac(n, { clock, net }));
for (const m of [box, ...peers]) await m.agent.start(), installed(m.agent);
const pair = async (a: Mac, b: Mac) => {
  b.agent.peers.openToPairing();
  const r = await a.agent.pair(b.agent.model.self.name);
  if (!r.ok) throw new Error(r.why);
  await confirm(a, b.agent.model.self.name, r.code);
  await confirm(b, a.agent.model.self.name, r.code);
  await settle();
};
for (const p of peers) await pair(box, p);
// The box at its cap of kept items, so each job that ends makes room by dropping the oldest: the steady state
// of a Mac that has run for a while. Each paired Mac with items of its own, which the box reads every 15 s.
const seeded = (m: Mac, n: number) => {
  const items = bigItems(n);
  for (const i of Object.values(items)) Object.assign(i, { since: clock.now(), from: m.agent.model.self.name });
  Object.assign(m.agent.model.items, items);
};
seeded(box, KEPT_MAX);
for (const p of peers) seeded(p, PEER_ITEMS);
await box.agent.readPeers();

const dir = mkdtempSync("/tmp/tb-soak-"); // short: the socket's path has a length limit
process.on("exit", () => rmSync(dir, { recursive: true, force: true })); // also when a turn throws
const sock = join(dir, "a.sock");
const handle = localHandler(box.agent, {} as never, fileBinding(join(box.dir, "binding.json"), join(box.dir, "none")), "4.0.0");
// Every line the agent writes to a watcher, counted as it is queued: drained() waits for the watchers to have read that many.
let sent = 0;
const server = listen(sock, process.getuid!(), (req, write, end, take, peer) => handle(req, req.op === "watch" ? (v) => (sent++, write(v)) : write, end, take, peer), () => {});
let lines = 0;
let stopped = false;
const kept: unknown[] = [];
const watchers = Array.from({ length: WATCHERS }, () =>
  request(sock, { op: "watch", app: true }, (v) => {
    lines++;
    if (LEAK) kept.push((v.items as unknown[]).slice(-LEAK));
    return !stopped;
  }).catch(() => undefined),
);

// Real socket traffic settles on the event loop, not in microtasks: wait until the watchers have read every line
// the agent wrote, by count, not for a quiet spell (which a busy runner can outlast, sampling with lines unread).
const drained = async () => {
  for (const end = performance.now() + 60_000; lines < sent; ) {
    if (performance.now() > end) throw new Error(`the watchers read ${lines} of ${sent} lines in 60 s`);
    await new Promise((r) => setTimeout(r, 1));
  }
};

const running: string[] = [];
for (let t = 1; t <= TURNS; t++) {
  exec.turn = t;
  // A job submitted the way `taskbox run` does, and the one before it finishing.
  for (const id of running.splice(0)) exec.ctx!.report({ type: "item-finished", id, result: "exit 0" });
  const id = `soak-${t}`;
  sentTurn = t;
  sentAt = performance.now();
  sentCpu = cpuNow();
  const r = await ask(sock, { op: "command", event: { type: "submit", item: { id, kind: "linux", shape: "job", memoryGB: 4 } }, payload: { command: ["true"] } });
  if (!r.ok) throw new Error(`turn ${t}: the submit was refused: ${String(r.why)}`);
  running.push(id);
  await clock.advance(TURN_MS);
  await drained();
  // The test kit's records of what was sent, said and done grow by design: emptied, so only the agent's memory counts.
  net.sent.length = 0;
  for (const m of [box, ...peers]) (m.logs.length = 0), (m.notices.length = 0), (m.exec.seen.length = 0);
  if (t % SAMPLE === 0) {
    Bun.gc(true);
    const m = process.memoryUsage();
    console.log(JSON.stringify({ turn: t, rss: m.rss, heap: m.heapUsed, lines, items: Object.keys(box.agent.model.items).length }));
  }
}

console.log(JSON.stringify({ started: waitTurns.filter((n) => n >= 0).length, maxTurns: Math.max(...waitTurns), ms: [...waitMs], cpu: [...waitCpu] }));

stopped = true;
server.stop(true);
for (const m of [box, ...peers]) m.agent.stop();
await Promise.race([Promise.all(watchers), new Promise((r) => setTimeout(r, 1000))]);
process.exit(0);
