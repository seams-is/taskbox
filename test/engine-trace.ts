// Records what the engine's tests ask of the TypeScript engine, for the Go port to answer the same (go/internal/
// engine/equal_test.go). A preload, on only when TASKBOX_ENGINE_TRACE names the file to write:
//   TASKBOX_ENGINE_TRACE=trace.jsonl bun test --preload ./test/engine-trace.ts test/engine-*.test.ts
// Each line is one call the tests made, {fn, args, out}, with models given once as {model, id, json} and named
// by {$model: id}, and the benchmarks' models go beside it in <file>.bench.json. After each step, the view, status and loaded-state check of the model it gave are recorded too.
import { afterAll, mock } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COPY, type Id, say, slotsOf } from "../src/copy/copy.ts";
import { BUG } from "../src/engine/report.ts";
import * as engine from "../src/engine/index.ts";
import * as observed from "../src/engine/observed.ts";
import * as views from "../src/engine/view.ts";
import { bigItems } from "./bench-kit.ts";
import { installed } from "./engine-kit.ts";

const file = process.env.TASKBOX_ENGINE_TRACE;
if (file) trace(file);

function trace(file: string): void {
  writeFileSync(file, "");
  const dir = join(import.meta.dir, "..", "src", "engine");
  const orig = { ...engine, ...observed, ...views } as unknown as Record<string, (...a: unknown[]) => unknown>;
  const rows = engine.ROWS.map((r) => [r, r.to, r.guard, r.run] as const);
  const rowsAsGiven = () => engine.ROWS.length === rows.length && rows.every(([r, to, guard, run], i) => engine.ROWS[i] === r && r.to === to && r.guard === guard && r.run === run);

  let buf: string[] = [];
  const flush = () => {
    if (buf.length) appendFileSync(file, buf.join(""));
    buf = [];
  };
  const seen = new Set<string>();
  const models = new Map<string, number>();
  let odd = false;
  const json = (v: unknown) =>
    JSON.stringify(v, (_, x) => {
      if (typeof x === "number" && !Number.isFinite(x)) odd = true;
      return x;
    });
  const ref = (m: engine.Model) => {
    const s = json(m);
    let id = models.get(s);
    if (id === undefined) {
      models.set(s, (id = models.size));
      buf.push(`{"model":${id},"json":${s}}\n`);
    }
    return { $model: id };
  };
  const put = (fn: string, args: unknown[], out: unknown) => {
    odd = false;
    const line = json({ fn, args, out });
    if (odd || seen.has(line)) return;
    seen.add(line);
    buf.push(line + "\n");
    if (buf.length > 2000) flush();
  };

  // Which arguments are models, and whether the answer is or holds one.
  const MODEL_ARGS: Record<string, number[]> = { step: [0], stored: [0], migrate: [1], status: [0], view: [0], waitingFor: [0], history: [0], offerRows: [0], capacity: [0], health: [0], checkInvariants: [0], checkLoaded: [0], quitEnds: [0], place: [0], warmUnwanted: [0] };
  const MODEL_OUT: Record<string, "self" | "model"> = { step: "model", create: "self", migrate: "self" };
  const FNS = [...Object.keys(MODEL_ARGS), "create", "headline", "peerHeadline", "peerOffers", "progressText", "reach", "checkTables", "pairingGrant", "spaced", "unpairEnds", "machineId", "personId", "exportProblem", "stuckText", "progressProblem", "reasonText", "computedTransition"];

  let depth = 0;
  const record = (fn: string, args: unknown[], out: unknown) => {
    if (!rowsAsGiven()) return;
    const a = args.map((x, i) => (MODEL_ARGS[fn]?.includes(i) && x ? ref(x as engine.Model) : x));
    if (fn === "checkInvariants") {
      const c = args[1] as { prev: engine.Model };
      a[1] = { ...c, prev: ref(c.prev) };
    }
    if (fn === "migrate") a[0] = JSON.parse(JSON.stringify(args[0]));
    const o = MODEL_OUT[fn] === "self" ? ref(out as engine.Model) : MODEL_OUT[fn] === "model" ? { ...(out as engine.Result), model: ref((out as engine.Result).model) } : out;
    put(fn, a, o);
    if (fn === "step") {
      const { model } = out as engine.Result;
      const now = args[2] as number;
      for (const [f, v] of [["view", orig.view!(model, now)], ["status", orig.status!(model, now)], ["checkLoaded", orig.checkLoaded!(model, now)]] as const) put(f, [ref(model), now], v);
    }
  };
  const wrap = (fn: string) => {
    const f = orig[fn]!;
    return (...args: unknown[]) => {
      if (depth > 0) return f(...args);
      depth++;
      try {
        const out = f(...args);
        depth++;
        try {
          record(fn, args, out);
        } finally {
          depth--;
        }
        return out;
      } finally {
        depth--;
      }
    };
  };
  const wrapped = (ns: Record<string, unknown>) => Object.fromEntries(Object.entries(ns).map(([k, v]) => [k, FNS.includes(k) && typeof v === "function" ? wrap(k) : v]));
  mock.module(join(dir, "index.ts"), () => wrapped(engine));
  mock.module(join(dir, "observed.ts"), () => wrapped(observed));
  mock.module(join(dir, "view.ts"), () => wrapped(views));

  afterAll(() => {
    // The tables, and every entry of the words with each slot filled, also as a bug's words inside a bug's words.
    const rows = engine.ROWS.map((r) => ({ id: r.id, dim: r.dim, on: r.on, from: r.from, to: typeof r.to === "string" ? r.to : null, reaches: r.reaches ?? null }));
    const inv = engine.INVARIANTS.map((i) => ({ n: i.n, name: i.name, timed: !!i.timed }));
    put("tables", [], { rows, reach: engine.REACH_TRANSITIONS, capacity: engine.CAPACITY_TRANSITIONS, health: engine.HEALTH_TRANSITIONS, invariants: inv, codes: engine.CODES });
    for (const id of Object.keys(COPY) as Id[]) {
      const slots = slotsOf(COPY[id].text).filter((s) => s !== "BUG");
      const fill = (bug: boolean) => Object.fromEntries(slots.map((s, i) => [s, s === "type" ? "pair-asked" : i === 0 && bug ? `see ${BUG}` : i % 2 ? i * 1.5 : `<${s}>`]));
      for (const bug of [false, true]) {
        const args = fill(bug);
        put("say", [id, args], (say as (id: Id, a: unknown) => string)(id, args));
      }
    }
    flush();
    // The benchmarks' models, as test/bench.test.ts makes them, for go/internal/engine/bench_test.go.
    const withItems = (n: number) => {
      const b = installed();
      return { now: b.now, model: { ...b.m, items: { ...b.m.items, ...bigItems(n) } } };
    };
    const models = { empty: withItems(0), small: withItems(200), big: withItems(2000) };
    // Bun's own times on them, with the engine as it is (not the recording one), for the Go test to print beside its own.
    const best = (f: () => void) => {
      let t = Infinity;
      for (let i = 0; i < 5; i++) {
        const s = performance.now();
        f();
        t = Math.min(t, performance.now() - s);
      }
      return t;
    };
    const { small, big } = models;
    depth++; // nothing the engine calls inside is recorded while it is timed
    const tick = { type: "tick" } as const;
    const bun = {
      tick200: best(() => orig.step!(small.model, tick, small.now)),
      tick2000: best(() => orig.step!(big.model, tick, big.now)),
      status2000: best(() => JSON.stringify(orig.status!(big.model, big.now))),
      view2000: best(() => orig.view!(big.model, big.now)),
      stored2000: best(() => JSON.stringify(orig.stored!(big.model))),
    };
    depth--;
    writeFileSync(`${file}.bench.json`, JSON.stringify({ ...models, bun }));
  });
}
