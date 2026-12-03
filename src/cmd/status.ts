import type { CommandSpec } from "../command.ts";
import { cli, status } from "../copy/index.ts";
import { v3Answer } from "../cmdkit.ts";

export const commands: CommandSpec[] = [
  {
    path: ["status"],
    summary: cli.summaryStatus,
    who: ["anyone"],
    flags: ["json", "watch"],
    options: [{ name: "--detail" }],
    shell: true,
    sharedReads: true,
    streams: true,
    async run(c) {
      if (c.flags.watch && c.stream) return streamBox(c, c.stream);
      // --json's lines, which the live screen and the controller read, stay the detailed layout.
      if (!c.opts.detail && !c.flags.json && !(await moving(c))) return statusView(c);
      if (c.flags.watch) return watchBox(c);
      return statusText(c);
    },
    answer: statusAnswer,
  },
];

type C = Parameters<NonNullable<CommandSpec["run"]>>[0];

// While the box moves to v3 its status is the detailed layout, which names each step of the move.
async function moving(c: C): Promise<boolean> {
  const { moveUnderWay } = await import("../migrate/status.ts");
  return moveUnderWay(c.root) !== undefined;
}

// The live screen's view of this box, printed once, or redrawn with -w.
async function statusView(c: C): Promise<number> {
  const { main } = await import("../cli.ts");
  const { boxNameOf, boxSource, printStatus } = await import("../tui/sources.ts");
  const { colourOn } = await import("../ui/print.ts");
  const { screenDraw } = await import("../help.ts");
  const { WATCH_MS } = await import("../controller/forward.ts");
  const src = boxSource((argv, io) => main(argv, io ? { ...c.deps, ...io } : c.deps), await boxNameOf(c.ops.sys, c.root));
  const redraw = c.deps.redraws?.() ?? false;
  const draw = { lines: screenDraw(redraw, c.say), footer: status.statusWatchFooter, everyMs: WATCH_MS, sleep: (ms: number) => c.ops.sys.sleep(ms), ...(c.deps.watchRounds !== undefined ? { rounds: c.deps.watchRounds } : {}) };
  return printStatus(src, { colour: colourOn(redraw, c.env), say: c.say, now: () => c.ops.sys.now(), ...(c.flags.watch ? { draw } : {}) });
}

async function statusText(c: C) {
  const { loadConfig } = await import("../config.ts");
  const { isAdmin } = await import("../elevate.ts");
  const { status } = await import("../ops.ts");
  const name = c.deps.user();
  let who: { remote: boolean; admin: boolean } | undefined;
  const extra: string[] = [];
  try {
    const cfg = loadConfig(c.p.app, c.p.boxSettings);
    const { openWindow, windowLine } = await import("../settings/adminssh.ts");
    const temp = openWindow(cfg.adminSsh, c.ops.sys.now());
    if (temp) extra.push(cli.adminSshLine(windowLine(temp, false)));
    extra.push(...(await signerLines(c)));
    who = { remote: cfg.accounts.agent !== undefined && name === cfg.accounts.agent, admin: await isAdmin(c.ops.sys, name) };
  } catch {
    who = undefined;
  }
  return status(c.ops, who, extra);
}

async function statusAnswer(c: C) {
  const { statusJson } = await import("../ops.ts");
  const a = await v3Answer(c, (ops) => statusJson(ops, c.deps.user()));
  if (a.v3.kind !== "status") return a;
  const { resultOf } = await import("../envelope.ts");
  return { ...a, result: { ...resultOf(a.v3), timings: await timingsNow(c) } };
}

async function streamBox(c: C, stream: NonNullable<C["stream"]>): Promise<number> {
  const { onInterrupt, WATCH_MS } = await import("../opcmd.ts");
  const { captured } = await import("../cmdkit.ts");
  const interrupt = onInterrupt();
  try {
    let last = "";
    while (!interrupt.hit()) {
      const a: { v3: Record<string, unknown>; result?: Record<string, unknown> } = await statusAnswer(c);
      const result = a.result ?? a.v3;
      const key = JSON.stringify(result);
      if (key !== last) {
        last = key;
        stream((await captured(c, (ops) => statusText({ ...c, ops }))).lines, result);
      }
      await c.ops.sys.sleep(WATCH_MS);
    }
  } finally {
    interrupt.off();
  }
  // stderr: stdout carries the envelopes only.
  c.err(cli.stoppedWatchingJson);
  return 0;
}

async function signerLines(c: C): Promise<string[]> {
  const { readOwnedJson } = await import("../core/rootfile.ts");
  const { rootStateOf } = await import("../core/paths.ts");
  const { updateFiles } = await import("../update/box.ts");
  const { changeLine, parseSignerState, waitingOf } = await import("../release/signers.ts");
  const r = readOwnedJson(updateFiles(rootStateOf(c.p)).signers, { owner: c.deps.rootUid ?? 0, max: 64 * 1024 }, (v) => parseSignerState(v) ?? "out of shape");
  if (r.kind !== "ok") return [];
  const clean = (t: string) => t.replace(/[^\x20-\x7e]/g, " ");
  return [...waitingOf(r.value).map((p) => cli.signersLine(clean(changeLine(p)))), ...(r.value.revokeProblem ? [cli.signersRevokeProblem(clean(r.value.revokeProblem))] : [])];
}

let timingsKept: { key: string; line: string | null } | undefined;
async function timingsNow(c: C): Promise<string | null> {
  const { statSync } = await import("node:fs");
  const { loadConfig } = await import("../config.ts");
  const { readJobs } = await import("../jobs.ts");
  const { rateFile, readRate } = await import("../sourcerate.ts");
  const { timingsLine } = await import("../timings.ts");
  const stamp = (f: string) => {
    try {
      const st = statSync(f);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "-";
    }
  };
  const key = [c.p.jobsFile, rateFile(c.p), c.p.app, c.p.boxSettings].map(stamp).join(" ");
  if (timingsKept?.key === key) return timingsKept.line;
  let line: string | null = null;
  try {
    const jobs = c.cu === undefined ? undefined : readJobs(c.p, c.cu);
    line = jobs ? timingsLine(loadConfig(c.p.app, c.p.boxSettings), jobs, readRate(c.p, c.cu!)) : null;
  } catch {
    line = null;
  }
  timingsKept = { key, line };
  return line;
}

async function watchBox(c: C): Promise<number> {
  const { otherLogins } = await import("../checks.ts");
  const { typist } = await import("../ops.ts");
  const { updateUnfinished } = await import("../layout.ts");
  const { loopRunning, readStopped } = await import("../availability.ts");
  const { watch } = await import("../watch.ts");
  const { stepView } = await import("../migrate/status.ts");
  const { rootStateOf } = await import("../core/paths.ts");
  const { screenDraw } = await import("../help.ts");
  const p = c.p;
  await watch({
    draw: screenDraw(c.deps.redraws?.() ?? false, c.say),
    ...(c.deps.watchRounds !== undefined ? { rounds: c.deps.watchRounds } : {}),
    pullFile: p.pull,
    pullLinuxFile: p.pullLinux,
    loopFile: p.loopState,
    stoppedAt: () => readStopped(p, c.deps.rootUid ?? 0)?.at,
    others: async () => otherLogins(c.ops.sys, c.S, typist()),
    unfinished: () => updateUnfinished(p),
    loopRunning: async () => (c.uid !== c.cu ? undefined : loopRunning(c.ops.sys, c.uid)),
    extra: () => stepView(rootStateOf(p).dir, p, c.ops.sys.now(), c.deps.rootUid ?? 0),
    clock: c.ops.sys,
  });
  return 0;
}
