import type { BoxCtx, CommandSpec, ErrorBody, Outcome } from "../command.ts";
import { cli, jobs } from "../copy/index.ts";

const VERSION = (v: string) => /^v?\d{1,4}\.\d{1,4}\.\d{1,4}(-rc\.[1-9]\d{0,3})?$/.test(v);
const err = (code: ErrorBody["code"], message: string, fix: string | null, who: ErrorBody["who"] = null): ErrorBody => ({ code, message, fix, who });

export const SELFTEST_EVENTS = ["passed", "failed", "not-run"] as const;

async function runIt(c: BoxCtx): Promise<Outcome> {
  const say = (l: string) => (c.json ? c.err(l) : c.say(l));
  const refuse = (line: string, code: ErrorBody["code"], fix: string | null, who: ErrorBody["who"] = null): Outcome => {
    if (!c.json) c.say(line);
    return { exit: 1, error: err(code, line, fix, who) };
  };
  if (c.cu === undefined || c.uid !== c.cu) return refuse(jobs.selftestNotYours, "denied", jobs.selftestFix, "at-the-box");
  if (typeof c.opts.release === "string") return trial(c, c.opts.release.replace(/^v/, ""), say, refuse);
  const { kindsOf, loadConfig } = await import("../config.ts");
  let kinds: string[] = [];
  try {
    kinds = kindsOf(loadConfig(c.own.app, c.own.boxSettings));
  } catch {}
  if (!kinds.includes("linux")) return refuse(jobs.selftestNoLinux, "failed", null);
  const { loopState } = await import("../core/paths.ts");
  const { askLoop, watchAsk } = await import("../loopask.ts");
  const { duration } = await import("../command.ts");
  const sys = c.ops.sys;
  const f = { dir: loopState(c.own.state).ops, owner: c.cu };
  const got = askLoop(f, "selftest-run", "selftest", {}, sys.now());
  if ("busy" in got) return refuse(got.busy, "busy", null);
  const id = got.op.id;
  say(jobs.selftestAsked(got.attached ? jobs.selftestWatching : jobs.selftestAskedLoop, id));
  const { loopRunning } = await import("../availability.ts");
  if (!(await loopRunning(sys, c.uid).catch(() => true))) say(jobs.selftestLoopDown);
  if (c.flags.detach) return { exit: 0, result: { op: id }, did: jobs.selftestDidAsked(id) };
  const limit = typeof c.flags.timeout === "string" ? (duration(c.flags.timeout) ?? 0) : 0;
  const w = await watchAsk({ say, sys }, f, id, "selftest", limit);
  const op = w.op;
  if (!op) return refuse(jobs.selftestRecordUnreadable, "failed", null);
  if (w.exit === 3) return { exit: 3, result: { op: id, state: "running" } };
  const detail = typeof op.result?.detail === "string" ? op.result.detail : op.why ?? "";
  const text = op.state === "succeeded" ? jobs.selftestPassed(detail) : jobs.selftestEnded(op.state === "cancelled" ? jobs.selftestCancelled : jobs.selftestFailed, detail ? jobs.selftestDetail(detail) : ".");
  say(text);
  return op.state === "succeeded" ? { exit: 0, result: { op: id, state: op.state, detail }, did: jobs.selftestDidRan } : { exit: 1, result: { op: id, state: op.state, detail }, error: err("failed", text.slice(0, 120), jobs.selftestCheckFix, "waits") };
}

// --release: the loop tries that signed release's whole install (install.sh --guest-test) in a macOS VM of taskbox's own (trial.ts).
async function trial(c: BoxCtx, version: string, say: (l: string) => void, refuse: (line: string, code: ErrorBody["code"], fix: string | null) => Outcome): Promise<Outcome> {
  const { loopState } = await import("../core/paths.ts");
  const { askLoop, watchAsk } = await import("../loopask.ts");
  const { duration } = await import("../command.ts");
  const sys = c.ops.sys;
  const f = { dir: loopState(c.own.state).ops, owner: c.cu! };
  const got = askLoop(f, "selftest-run", "release", { release: version }, sys.now());
  if ("busy" in got) return refuse(got.busy, "busy", null);
  const id = got.op.id;
  say(jobs.trialAsked(got.attached ? jobs.trialWatching : jobs.trialAskedLoop(version), id));
  if (c.flags.detach) return { exit: 0, result: { op: id, release: version }, did: jobs.trialDidAsked(version, id) };
  const limit = typeof c.flags.timeout === "string" ? (duration(c.flags.timeout) ?? 0) : 0;
  const w = await watchAsk({ say, sys }, f, id, "trial", limit);
  const op = w.op;
  if (!op) return refuse(jobs.trialRecordUnreadable, "failed", null);
  if (w.exit === 3) return { exit: 3, result: { op: id, state: "running", release: version } };
  const detail = typeof op.result?.detail === "string" ? op.result.detail : op.why ?? "";
  const text = op.state === "succeeded" ? jobs.trialPassed(detail) : jobs.trialEnded(op.state === "cancelled" ? jobs.selftestCancelled : jobs.selftestFailed, detail ? jobs.selftestDetail(detail) : ".");
  say(text);
  return op.state === "succeeded" ? { exit: 0, result: { op: id, state: op.state, release: version, detail }, did: jobs.trialDidTried(version) } : { exit: 1, result: { op: id, state: op.state, release: version, detail }, error: err("failed", text.slice(0, 120), jobs.selftestListFix, "waits") };
}

async function list(c: BoxCtx): Promise<Outcome> {
  const { readEvents } = await import("../core/events.ts");
  const { loopState } = await import("../core/paths.ts");
  const n = typeof c.flags.tail === "string" ? Number(c.flags.tail) : 20;
  const r = readEvents([{ dir: loopState(c.own.state).events, owner: c.cu ?? -1, writer: "loop" }], { type: "selftest" });
  const runs = r.events
    .filter((e) => (SELFTEST_EVENTS as readonly string[]).includes(e.type.split(".")[1]!))
    .slice(-n)
    .map((e) => {
      const d = (e.data ?? {}) as Record<string, unknown>;
      return { at: e.at, result: e.type.split(".")[1]!, why: typeof d.why === "string" ? d.why : jobs.selftestScheduled, ms: typeof d.ms === "number" ? d.ms : null, detail: e.text, ...(e.op ? { op: e.op } : {}) };
    });
  for (const x of runs) c.say(jobs.selftestListRow(x.at.slice(0, 16).replace("T", " "), x.result.padEnd(7), x.why.padEnd(9), x.ms === null ? "      " : jobs.selftestListSeconds(String(Math.round(x.ms / 1000)).padStart(4)), x.detail));
  if (!runs.length) {
    const { readProof } = await import("../proof.ts");
    const p = readProof(c.p.projectState);
    c.say(p ? jobs.selftestListOld(new Date(p.at).toISOString().slice(0, 16).replace("T", " "), p.ok ? jobs.selftestWordPassed : jobs.selftestWordFailed, p.detail) : jobs.selftestNone);
  }
  if (r.skipped.length) c.say(jobs.selftestEventsUnreadable);
  return { exit: 0, result: { runs }, did: jobs.selftestListed(runs.length === 1 ? "" : "s", runs.length) };
}

export const commands: CommandSpec[] = [
  {
    path: ["selftest", "run"],
    summary: cli.summarySelftestRun,
    who: ["service"],
    flags: ["json", "timeout", "detach"],
    options: [{ name: "--release", value: "VERSION", check: VERSION }],
    run: runIt,
  },
  {
    path: ["selftest", "list"],
    summary: cli.summarySelftestList,
    who: ["anyone"],
    flags: ["json", "tail"],
    shell: true,
    run: list,
  },
];
