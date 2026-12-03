import { UPDATE_OR_BUG } from "../bug.ts";
import type { BoxCtx, CommandSpec, ErrorBody, Outcome } from "../command.ts";
import { cli, jobs } from "../copy/index.ts";

async function list(c: BoxCtx, json: boolean): Promise<{ v3?: Record<string, unknown>; exit: number }> {
  const { forKind, kindsOf, KIND_WORD, loadConfig, pathsForKind, readStateJson } = await import("../config.ts");
  const { readPull } = await import("../progress.ts");
  const { sharedPaths } = await import("../shared.ts");
  const { baseColumn, toolsStateOf } = await import("../tools/state.ts");
  const { stateNow } = await import("../ops.ts");
  const { footer } = await import("../state.ts");
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig(c.p.app, c.p.boxSettings);
  } catch {
    if (json) return { v3: { answers: 3, kind: "error", error: "unreadable" }, exit: 1 };
    c.say(jobs.imagesSettingsUnreadable(UPDATE_OR_BUG));
    return { exit: 1 };
  }
  const tools = toolsStateOf(readStateJson<{ tools?: unknown }>(c.p.loopState)?.tools);
  const rows = kindsOf(cfg).map((k) => {
    const image = forKind(cfg, k).image;
    const own = pathsForKind(c.own, k).pull;
    const pull = readPull(c.p === c.own ? own : pathsForKind(sharedPaths(c.own), k).pull);
    const mine = pull && (pull.ref === undefined || pull.ref === image);
    const state = mine ? pull!.state : jobs.imageNotHeld;
    return { kind: k, image: image.split("@")[0]!, digest: image.split("@")[1]!, state, ...(mine && pull!.totalGB ? { gb: pull!.totalGB } : {}), base: tools?.sources[k] && tools.sources[k] !== image ? tools.sources[k] : null, baseDisk: tools?.bases.find((b) => b.name === tools.sources[k])?.diskSha256 ?? null, baseLine: baseColumn(tools, k), word: KIND_WORD[k] };
  });
  if (json) return { v3: { answers: 3, kind: "images", images: rows.map(({ word: _w, baseLine: _b, ...r }) => r) }, exit: 0 };
  for (const r of rows) c.say(jobs.imageListRow(r.word.padEnd(6), r.image, r.digest.slice(0, 19), r.state, "gb" in r ? jobs.imageListGb(r.gb) : "", r.baseLine));
  for (const l of footer(await stateNow(c.ops), jobs.imagesListed(rows.length))) c.say(l);
  return { exit: 0 };
}

const err = (code: ErrorBody["code"], message: string, fix: string | null, who: ErrorBody["who"] = null): ErrorBody => ({ code, message, fix, who });

// image pull KIND: op cancel stops it; the bytes fetched so far stay for the next pull.
async function pull(c: BoxCtx): Promise<Outcome> {
  const say = (l: string) => (c.json ? c.err(l) : c.say(l));
  const refuse = (line: string, code: ErrorBody["code"], fix: string | null, who: ErrorBody["who"] = null): Outcome => {
    if (!c.json) c.say(line);
    return { exit: 1, error: err(code, line, fix, who) };
  };
  if (c.cu === undefined || c.uid !== c.cu) return refuse(jobs.imagePullNotYours, "denied", jobs.imagePullFix, "at-the-box");
  const { kindsOf, KIND_WORD, loadConfig } = await import("../config.ts");
  const kind = c.args[0]!;
  let kinds: string[] = [];
  try {
    kinds = kindsOf(loadConfig(c.own.app, c.own.boxSettings));
  } catch {}
  if (!kinds.includes(kind)) return refuse(jobs.imageNoKind(kind, kinds.join(", ") || jobs.imageKindsNone), "usage", null);
  const { loopState } = await import("../core/paths.ts");
  const { askLoop, watchAsk } = await import("../loopask.ts");
  const { duration } = await import("../command.ts");
  const sys = c.ops.sys;
  const f = { dir: loopState(c.own.state).ops, owner: c.cu };
  const got = askLoop(f, "image-pull", `image-${kind}`, { kind }, sys.now());
  if ("busy" in got) return refuse(got.busy, "busy", null);
  const id = got.op.id;
  const word = KIND_WORD[kind as keyof typeof KIND_WORD];
  say(jobs.imagePullAsked(got.attached ? jobs.imagePullWatching(word) : jobs.imagePullAskedLoop(word), id));
  const { loopRunning } = await import("../availability.ts");
  if (!(await loopRunning(sys, c.uid).catch(() => true))) say(jobs.imagePullLoopDown);
  if (c.flags.detach) return { exit: 0, result: { op: id }, did: jobs.imagePullDidAsked(id) };
  const limit = typeof c.flags.timeout === "string" ? (duration(c.flags.timeout) ?? 0) : 0;
  const w = await watchAsk({ say, sys }, f, id, "pull", limit);
  if (!w.op) return refuse(jobs.imagePullRecordUnreadable, "failed", null);
  if (w.exit === 3) return { exit: 3, result: { op: id, state: "running" } };
  const op = w.op;
  const text = op.state === "succeeded" ? jobs.imageHeld(word, String(op.result?.text ?? jobs.imageReady)) : jobs.imagePullEnded(op.state === "cancelled" ? jobs.imagePullCancelled : jobs.imagePullFailed(op.why ?? jobs.imagePullNoReason));
  say(text);
  return op.state === "succeeded" ? { exit: 0, result: { op: id, state: op.state }, did: jobs.imagePullDidPulled } : { exit: 1, result: { op: id, state: op.state }, error: err("failed", text.slice(0, 120), null) };
}

export const commands: CommandSpec[] = [
  {
    path: ["image", "list"],
    summary: cli.summaryImageList,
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
    path: ["image", "pull"],
    summary: cli.summaryImagePull,
    who: ["service"],
    flags: ["json", "timeout", "detach"],
    args: { name: "KIND", min: 1, max: 1, check: (v) => v === "linux" || v === "macos" },
    run: pull,
  },
];
