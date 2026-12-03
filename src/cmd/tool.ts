import type { BoxCtx, CommandSpec, ErrorBody } from "../command.ts";
import { cli, jobs } from "../copy/index.ts";

async function list(c: BoxCtx, json: boolean): Promise<{ v3?: Record<string, unknown>; exit: number }> {
  const { readStateJson } = await import("../config.ts");
  const { toolsScreen, toolsStateOf } = await import("../tools/state.ts");
  const { stateNow } = await import("../ops.ts");
  const { footer } = await import("../state.ts");
  const t = toolsStateOf(readStateJson<{ tools?: unknown }>(c.p.loopState)?.tools);
  if (json) return { v3: { answers: 3, kind: "tools", ...(t ?? { enabled: null }) } as unknown as Record<string, unknown>, exit: 0 };
  for (const l of toolsScreen(t)) c.say(l);
  for (const l of footer(await stateNow(c.ops), t ? jobs.toolsListed(t.pins.length) : jobs.toolsNothing)) c.say(l);
  return { exit: 0 };
}

const err = (code: ErrorBody["code"], message: string, fix: string | null, who: ErrorBody["who"] = null): ErrorBody => ({ code, message, fix, who });

async function refresh(c: BoxCtx): Promise<{ exit: number; result?: Record<string, unknown>; error?: ErrorBody }> {
  if (c.cu === undefined || c.uid !== c.cu) {
    const line = jobs.toolRefreshNotYours;
    if (!c.json) c.say(line);
    return { exit: 1, error: err("denied", line, jobs.toolRefreshFix, "at-the-box") };
  }
  const { loopState } = await import("../core/paths.ts");
  const { readOp } = await import("../core/ops.ts");
  const { askRefresh } = await import("../tools/refresh.ts");
  const { storeFor } = await import("../tools/inloop.ts");
  const { ensureStore } = await import("../tools/store.ts");
  const { duration } = await import("../command.ts");
  const f = { dir: loopState(c.own.state).ops, owner: c.cu };
  const store = storeFor({ paths: c.own });
  ensureStore(store);
  const sys = c.ops.sys;
  const got = askRefresh(f, store, sys.now());
  if ("busy" in got) {
    if (!c.json) c.say(got.busy);
    return { exit: 1, error: err("busy", got.busy, null) };
  }
  const id = got.op.id;
  const say = (l: string) => (c.json ? c.err(l) : c.say(l));
  say(jobs.toolRefreshAsked(got.attached ? jobs.toolRefreshWatching : jobs.toolRefreshAskedLoop, id));
  const { loopRunning } = await import("../availability.ts");
  if (!(await loopRunning(sys, c.uid).catch(() => true))) say(jobs.toolRefreshLoopDown);
  if (c.flags.detach) return { exit: 0, result: { op: id } };
  const limit = typeof c.flags.timeout === "string" ? (duration(c.flags.timeout) ?? 0) : 0;
  const until = limit ? sys.now() + limit : Infinity;
  let shown = "";
  for (;;) {
    const r = readOp(f, id);
    if (r.kind !== "ok") return { exit: 1, error: err("failed", jobs.toolRefreshRecordUnreadable, null) };
    const op = r.value;
    const line = jobs.toolRefreshPhase(op.phase, op.progress?.text ? jobs.toolRefreshProgress(op.progress.text) : "");
    if (line !== shown && op.state === "running") say((shown = line));
    if (op.state !== "running") {
      const text = op.state === "succeeded" ? jobs.toolRefreshSucceeded(String(op.result?.text ?? jobs.toolRefreshDone)) : jobs.toolRefreshEnded(op.state, op.why ? jobs.toolRefreshWhy(op.why) : ".");
      say(text);
      return op.state === "succeeded" ? { exit: 0, result: { op: id, state: op.state } } : { exit: 1, result: { op: id, state: op.state }, error: err("failed", text, null) };
    }
    if (sys.now() >= until) {
      say(jobs.toolRefreshStoppedWatching(String(c.flags.timeout), id));
      return { exit: 3, result: { op: id, state: "running" } };
    }
    await sys.sleep(2_000);
  }
}

export const commands: CommandSpec[] = [
  {
    path: ["tool", "list"],
    summary: cli.summaryToolList,
    who: ["anyone"],
    flags: ["json"],
    shell: true,
    sharedReads: true,
    run: async (c) => (await list(c, false)).exit,
    answer: async (c) => {
      const r = await list(c, true);
      return { v3: r.v3!, exit: r.exit };
    },
  },
  {
    path: ["tool", "refresh"],
    summary: cli.summaryToolRefresh,
    who: ["service"],
    flags: ["json", "timeout", "detach"],
    run: async (c) => {
      const r = await refresh(c);
      return { exit: r.exit, ...(r.result ? { result: r.result } : {}), ...(r.error ? { error: r.error } : {}) };
    },
  },
];
