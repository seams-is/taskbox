// The admin's commands at the box. They read the files the loop writes; only clean, undo and remove change anything.
import { userInfo } from "node:os";
import { BUG, BUG_ROW } from "./bug.ts";
import { workspacesBlock } from "./workspace/show.ts";
import { createHash } from "node:crypto";
import { chownSync, existsSync, lchownSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ANCHOR, PFCTL } from "./guard.ts";
import { BOOTOUT_WAIT_S, dropReloadJob, keepInert, RELOAD_JOB, reloadPlistPath, setSetuid } from "./install.ts";
export { RELOAD_JOB, reloadPlistPath };
import { INSTALL_NAME, linkTarget, prune, relink, updateUnfinished, withUpdateLock } from "./layout.ts";
import { allOk, type Check, type CheckContext, serviceUnlocksDisk, loginSessions, otherLogins, ROW_MS, ROWS_MS, type RunOpts, runChecks, screenSharingOn, treeProblem } from "./checks.ts";
import { GUARDWATCH_LABEL, guardStaleSince, watchPaths } from "./guardwatch.ts";
import { moveLines } from "./migrate/status.ts";
import { tidyRetired } from "./retired.ts";
import { sourceWords } from "./sourcefail.ts";
import { AGENT_LABEL, GUARD_LABEL, LAUNCHCTL_MS, OLD_TAILSCALE_SOCKET, REMOTE_SHELL, TAILSCALED_LABEL, type Installed, type Paths, readJson, readStateJson, readStateTail, type Versions } from "./config.ts";
import { checkAnswer, type CheckReader, logAnswer, statusAnswer } from "./answers.ts";
import { cleanLeftovers, engineOf, isJobVm, type LoopDeps, removeOldImages } from "./loop.ts";
import { kitFor } from "./vm.ts";
import { rows } from "./rows/index.ts";
import { bootId, isBootId, monoNow } from "./core/boot.ts";
import { endOpJobs, pidAlive, reloadThroughLaunchd, stopChildren } from "./core/child.ts";
import { begin, end, listOps, type Op, type OpFolder, opEvent, toPhase, writeOp } from "./core/ops.ts";
import { opType } from "./optypes/index.ts";
import { eventLog } from "./core/events.ts";
import { rootStateOf } from "./core/paths.ts";
import { canUnlock, halfMadeState, lookup, readRecord, UNLOCK_UNKNOWN, removable, removeGroup, stillMade, stopProcesses, undenyIn, undoScreenSharing, uidOf, writeRecord } from "./accounts.ts";
import { readBoxFile } from "./boxsettings.ts";
import { type PoolRecord, readPoolRecord, writePoolRecord } from "./pin.ts";
import { adminState } from "./elevate.ts";
import { activePull, clean as noControl, pullLine, readPull } from "./progress.ts";
import { type Config, forKind, KIND_WORD, kindsOf, loadConfig, MACOS_MAX, sourceOf, vmsAtMostOf } from "./config.ts";
import { LAST_CLASS } from "./classes.ts";
import { pfFiles, pfLine } from "./pfstarts.ts";
import { readRate } from "./sourcerate.ts";
import { timingsLine } from "./timings.ts";
import { readJobs } from "./jobs.ts";
import { computeState, footer, headline, NOTHING, type State, UPDATE_FIX } from "./state.ts";
import { jsonOnly } from "./help.ts";
import { installedCommit, proofHolds, readProof } from "./proof.ts";
import { availabilityLine, loopRunning, readControl, readStopped } from "./availability.ts";
import { readBefore, restoreAvailability } from "./update/before.ts";
import type { Sys } from "./sys.ts";
import { readLoopState, runningJobs, slotsShown } from "./watch.ts";
import { commandList, firstWords, registry, shellCommands } from "./registry.ts";
import { placeTailscaledLog } from "./tslog.ts";
import { githubReach, type ReachDeps, restartKept } from "./keeperback.ts";
import { bootOutUnknown, KNOWN_DAEMONS, laterDaemons, MAX_HOLD_MS, readRollbackWatch, type RollbackWatch, removeRollbackWatch, retryAfterMs, rollbackWatchPaths, rollbackWatchState, writeRollbackWatch } from "./hop.ts";
import { setup, status as statusText, update } from "./copy/index.ts";

export interface OpsDeps {
  sys: Sys;
  paths: Paths;
  uid: number;
  serviceUid?: number;
  say(line: string): void;
  ask(prompt: string): Promise<string>;
  rootUid?: number;
}

const asService = (d: OpsDeps) => d.uid === d.serviceUid;

// As anyone but the service account, the loop can't be asked, so the state comes from the files only.
export async function stateNow(d: OpsDeps): Promise<State> {
  try {
    return await stateFrom(d);
  } catch (e) {
    return { word: setup.statusWordNeedsYou, detail: setup.statusStateUnread(noControl((e as Error).message).slice(0, 80)), next: setup.statusNextCheck, notify: true };
  }
}

export function typist(): string {
  return process.env.SUDO_USER || process.env.USER || "";
}

export function choiceLine(loop: { kindChoice?: string }, kinds: number): string | undefined {
  if (kinds < 2) return undefined;
  const c = loop.kindChoice;
  if (c === "source" || c === "queue") return setup.choiceSource;
  if (c?.startsWith("turns: ")) return setup.choiceTurns(noControl(c.slice(7)).slice(0, 120));
  if (c?.startsWith("follow: ")) return setup.choiceFollow(noControl(c.slice(8)).slice(0, 120));
  if (c?.startsWith("each: ")) return setup.choiceEach(noControl(c.slice(6)).slice(0, 120));
  return setup.choiceNotRead;
}

// A pass is 217 characters with one LAN address; 500 leaves room for several.
const PROOF_LINE_MAX = 500;
export function linuxProofLine(p: string | undefined): string {
  if (!p) return setup.proofNotRun;
  if (p.startsWith("passed: ")) return setup.proofOk(noControl(p.slice(8)).slice(0, PROOF_LINE_MAX));
  if (p.startsWith("FAIL: ")) return setup.proofFail(noControl(p.slice(6)).slice(0, PROOF_LINE_MAX), BUG_ROW);
  if (p.startsWith("couldn't run: ")) return setup.proofDidntFinish(noControl(p.slice(14)).slice(0, PROOF_LINE_MAX));
  return setup.proofOther(noControl(p).slice(0, PROOF_LINE_MAX));
}

function loopChoiceFix(c: string | undefined): string {
  if (!c?.startsWith("turns: ") && !c?.startsWith("each: ") && !c?.startsWith("follow: ")) return "";
  if (/job source is none/.test(c)) return "";
  if (/no job source|no second App|key isn't on the box|can't read the jobs repo's Actions/.test(c)) return setup.choiceFixConnect;
  return setup.choiceFixReads;
}

export function sourceLine(cfg: Config): string {
  const s = sourceOf(cfg);
  const classes = (cfg.classes ?? []).map((r) => r.name);
  const cl = classes.length ? setup.sourceClasses([...classes, LAST_CLASS].join(", then ")) : "";
  if (s.type === "none") return setup.sourceNone(classes.length ? setup.sourceNoneClasses(classes.join(", ")) : "");
  return setup.sourceGithub(s.appId, s.repos.length, s.repos.length > 1 ? "s" : "", cl);
}

export function slotsLine(cfg: Config): string {
  const n = vmsAtMostOf(cfg);
  if (n <= 1) return setup.slotsOne(cfg.minFreeDiskGB);
  const merge = kindsOf(cfg).flatMap((k) => forKind(cfg, k).mergeLabel ?? []);
  return setup.slotsMany(n, Math.min(MACOS_MAX, n), cfg.minFreeDiskGB, cfg.minFreeDiskGB * n, merge.length ? setup.slotsMerge(merge.join(", ")) : "");
}

export interface Reader {
  remote: boolean;
  admin: boolean;
}

export function commandsFor(d: OpsDeps, who?: Reader): string {
  if (!who || asService(d)) return commandList();
  if (who.remote) return setup.commandsRemote(firstWords(shellCommands()).join(", "));
  const shown = registry().filter((s) => !s.internal);
  const reads = firstWords(shown.filter((s) => s.who.includes("anyone") && !s.root)).join(", ");
  return who.admin ? setup.commandsAdmin(reads, firstWords(shown.filter((s) => s.root)).join(", ")) : setup.commandsAnyone(reads);
}

async function stateFrom(d: OpsDeps): Promise<State> {
  const ctl = readControl(rootStateOf(d.paths).control, d.rootUid ?? 0);
  const loop = { ...readLoopState(d.paths.loopState), drainingSince: ctl.kind === "ok" && ctl.value.availability === "draining" ? ctl.value.since : undefined };
  const sessions = asService(d) ? undefined : await loginSessions(d.sys).catch(() => undefined);
  return computeState({
    service: d.paths.service,
    serviceAway: sessions?.known === true && !sessions.users.includes(d.paths.service),
    now: d.sys.now(),
    loopRunning: asService(d) ? await loopRunning(d.sys, d.uid) : undefined,
    stoppedAt: readStopped(d.paths, d.rootUid ?? 0)?.at,
    pull: activePull(readPull(d.paths.pull), readPull(d.paths.pullLinux)),
    loop,
    sourceLine: sourceWords(loop),
    others: await otherLogins(d.sys, d.paths.service, typist()),
    unfinished: updateUnfinished(d.paths),
    guardStaleSince: await guardStaleSince(d.sys, d.paths, d.rootUid ?? 0).catch(() => undefined),
    unwatched: existsSync(d.paths.guardPlist) && !existsSync(watchPaths(d.paths).plist),
  });
}

function installedLine(p: Paths): string {
  const i = existsSync(p.installed) ? readJson<Installed>(p.installed) : undefined;
  if (!i?.commit) return setup.installedNothing;
  const tag = typeof i.tag === "string" ? `${noControl(i.tag).slice(0, 20)}, ` : "";
  return i.pr ? `${tag}#${i.pr} ${noControl(i.title ?? "")} (${i.commit.slice(0, 7)})` : i.commit.slice(0, 7);
}

export async function status(d: OpsDeps, who?: Reader, extra: readonly string[] = []): Promise<number> {
  const s = await stateNow(d);
  const loop = readLoopState(d.paths.loopState);
  const running = asService(d) ? await loopRunning(d.sys, d.uid) : undefined;
  d.say(setup.statusHeadline(d.paths.project, headline(s)));
  d.say(setup.statusInstalled(installedLine(d.paths)));
  if (d.paths.agent) d.say(statusText.controllerLine(d.paths.agent));
  const avail = availabilityLine(rootStateOf(d.paths).control, d.rootUid ?? 0);
  if (avail) d.say(setup.statusAvailable(avail));
  const ctl = readControl(rootStateOf(d.paths).control, d.rootUid ?? 0);
  const waits = ctl.kind === "ok" && ctl.value.availability !== "active" ? selftestWaits(d, loop) : undefined;
  if (waits) d.say(setup.statusSelftest(waits));
  for (const l of workspacesBlock(d.paths.workspaces, d.sys.now(), d.rootUid ?? 0)) d.say(`  ${l}`);
  d.say(setup.statusDownload(pullLine(readPull(d.paths.pull), d.sys.now(), running, readStopped(d.paths, d.rootUid ?? 0)?.at)));
  const linux = readPull(d.paths.pullLinux);
  if (linux) d.say(setup.statusLinux(pullLine(linux, d.sys.now(), running, readStopped(d.paths, d.rootUid ?? 0)?.at)));
  const choosing = choiceLine(loop, existsSync(d.paths.runnerTarballLinux) ? 2 : 1);
  if (choosing) d.say(setup.statusChoosing(choosing));
  try {
    const pf = pfLine(d.paths, d.rootUid ?? 0, loadConfig(d.paths.app, d.paths.boxSettings), await screenSharingOn(d.sys));
    if (pf.shown) d.say(setup.statusVmStarts(pf.line));
  } catch {}
  const shown = slotsShown(loop);
  if (shown.length) {
    for (const [k, v] of shown) d.say(`  ${setup.statusVmLabel(k).padEnd(11)}${v.vmKind && v.slot && v.slot !== "idle" ? setup.statusVmKind(KIND_WORD[v.vmKind === "linux" ? "linux" : "macos"], noControl(v.slot), v.slot === "running a job" && v.job ? setup.statusVmJob(noControl(v.job).slice(0, 120)) : "") : noControl(v.slot ?? setup.statusIdle)}`);
  } else if (loop.vmKind && loop.slot && loop.slot !== "idle") d.say(setup.statusVmSingle(KIND_WORD[loop.vmKind === "linux" ? "linux" : "macos"], noControl(loop.slot)));
  d.say(setup.statusLastJob(loop.lastJob ? `${noControl(loop.lastJob)}${loop.lastJobResult ? setup.statusLastJobResult(noControl(loop.lastJobResult)) : ""}` : setup.statusLastJobNone));
  for (const l of moveLines(rootStateOf(d.paths).dir, d.paths, d.sys.now(), d.rootUid ?? 0)) d.say(`  ${l}`);
  for (const l of extra) d.say(`  ${l}`);
  d.say("");
  d.say(commandsFor(d, who));
  for (const l of footer(s, setup.didNothingChanged)) d.say(l);
  return 0;
}

function selftestWaits(d: OpsDeps, loop: ReturnType<typeof readLoopState>): string | undefined {
  let cfg: Config;
  try {
    cfg = loadConfig(d.paths.app, d.paths.boxSettings);
  } catch {
    return undefined;
  }
  if (!kindsOf(cfg).includes("linux")) return undefined;
  const held = asService(d) || d.uid === 0 ? proofHolds(readProof(d.paths.projectState), forKind(cfg, "linux").image, installedCommit(d.paths.installed)) : loop.linuxProof?.startsWith("passed: ") === true;
  return held ? undefined : setup.selftestWaits;
}

export async function statusJson(d: OpsDeps, me: string): Promise<number> {
  const s = await stateNow(d);
  const loop = readStateJson<Record<string, unknown>>(d.paths.loopState) ?? {};
  const installed = existsSync(d.paths.installed) ? readJson<Installed>(d.paths.installed) : undefined;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const others = (await otherLogins(d.sys, d.paths.service, me).catch(() => [])).length;
  const view = readLoopState(d.paths.loopState);
  const jobs = runningJobs(view).map((j) => ({ name: j.job, kind: j.vmKind, since: j.slotAt }));
  const slots = { total: view.slotCount ?? 1, busy: view.slots ? Object.values(view.slots).filter((v) => ["starting a VM", "waiting for a job", "running a job", "proving Linux"].includes(v.slot ?? "")).length : 0 };
  let adminSsh: { user: string; until: string } | null = null;
  try {
    const { loadConfig } = await import("./config.ts");
    const { windowJson } = await import("./settings/adminssh.ts");
    adminSsh = windowJson(loadConfig(d.paths.app, d.paths.boxSettings).adminSsh, d.sys.now());
  } catch {}
  d.say(JSON.stringify({ ...statusAnswer({ state: s, installed, othersLoggedIn: others, job: str(loop.job), lastJob: str(loop.lastJob), lastJobResult: str(loop.lastJobResult), jobs, slots }), adminSsh }));
  return 0;
}

// Root and the service account read every detail. The box's own agent account, as accounts.json records it, is how
// a paired controller reads the box; an admin at the box could read it all through sudo. Both get each detail and
// fix, with secrets out (answers.ts secretsOut). Anyone else reads names and results.
export async function checkReader(c: Pick<CheckContext, "sys" | "cfg" | "paths" | "rootUid">, d: Pick<OpsDeps, "uid" | "serviceUid">, me: { uid: number; username: string } | undefined = whoami()): Promise<CheckReader> {
  if (d.uid === 0 || d.uid === d.serviceUid) return "all";
  const { agentUid } = await import("./workspace/pass.ts");
  const agent = await agentUid({ sys: c.sys, cfg: c.cfg, p: c.paths, ...(c.rootUid !== undefined ? { rootUid: c.rootUid } : {}) }).catch(() => undefined);
  if (agent !== undefined && agent === d.uid) return "agent";
  if (me?.uid !== d.uid) return "names";
  const { isAdmin } = await import("./elevate.ts");
  return (await isAdmin(c.sys, me.username).catch(() => false)) ? "agent" : "names";
}
function whoami(): { uid: number; username: string } | undefined {
  try {
    const u = userInfo();
    return { uid: u.uid, username: u.username };
  } catch {
    return undefined;
  }
}


// Each row prints as it ends, a row still running after SLOW_MS is named first, and every row has its limit (checks.ts ROW_MS).
export async function check(c: CheckContext, d: OpsDeps, versions: Versions, json = false, o: Pick<RunOpts, "rowMs" | "totalMs" | "slowMs"> = {}): Promise<number> {
  const bounds = { rowMs: o.rowMs ?? ROW_MS, totalMs: o.totalMs ?? ROWS_MS, ...(o.slowMs !== undefined ? { slowMs: o.slowMs } : {}) };
  const row = (k: Check) => {
    d.say(`${k.status.padEnd(4)} ${k.name}${k.detail ? `: ${k.detail}` : ""}`);
    if (k.fix && k.status === "FAIL") d.say(setup.checkFixLine(k.fix));
  };
  const checks: Check[] = await runChecks(rows("check", c), c, json ? bounds : { ...bounds, onSlow: (n) => d.say(statusText.checkingRow(n)), onRow: row });
  if (json) {
    d.say(JSON.stringify(checkAnswer(checks, await checkReader(c, d), d.paths.serviceHome)));
    return checks.some((k) => k.status === "FAIL") ? 1 : 0;
  }
  if (!asService(d)) d.say(setup.checkNeedsService(d.paths.service));
  d.say("");
  d.say(setup.checkInstalled(installedLine(d.paths)));
  for (const k of kindsOf(c.cfg)) {
    const kc = forKind(c.cfg, k);
    const runner = k === "linux" && !existsSync(d.paths.runnerTarballLinux) ? setup.checkRunnerMissing : "";
    d.say(`${setup.checkVmsLabel(KIND_WORD[k]).padEnd(11)} ${setup.checkVmRow(kc.label, noControl(kc.imageName ?? kc.image.split("@")[0]!), kc.vmCpus, kc.vmMemoryMB / 1024, runner)}`);
  }
  d.say(setup.checkSlots(slotsLine(c.cfg)));
  d.say(setup.checkJobSource(sourceLine(c.cfg)));
  d.say(setup.checkTimings(timingsLine(c.cfg, readJobs(d.paths, c.serviceUid) ?? [], c.serviceUid === undefined ? [] : readRate(d.paths, c.serviceUid))));
  if (kindsOf(c.cfg).length > 1) d.say(setup.checkLinuxProof(linuxProofLine(readLoopState(d.paths.loopState).linuxProof)));
  const choosing = choiceLine(readLoopState(d.paths.loopState), kindsOf(c.cfg).length);
  if (choosing) d.say(setup.checkChoosing(choosing, loopChoiceFix(readLoopState(d.paths.loopState).kindChoice)));
  for (const [name, pin] of Object.entries(versions)) if (!name.startsWith("$")) d.say(`${name.padEnd(11)} ${pin.version}`);
  const pm = await d.sys.run("/usr/bin/pmset", ["-g"], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const sleep = /^\s*sleep\s+(\d+)/m.exec(pm.stdout)?.[1];
  d.say(setup.checkSleep(sleep === undefined ? setup.checkUnknown : sleep === "0" ? setup.checkSleepNever : setup.checkSleepAfter(sleep, UPDATE_FIX)));
  const ssd = await d.sys.run("/usr/sbin/system_profiler", ["SPNVMeDataType"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  d.say(setup.checkSsd(/S\.?M\.?A\.?R\.?T\.? status:\s*(.+)/i.exec(ssd.stdout)?.[1] ?? setup.checkUnknown));
  const failed = checks.filter((k) => k.status === "FAIL");
  const s = await stateNow(d);
  const did = allOk(checks) ? setup.checkRanAllOk(checks.length) : setup.checkRanFailed(checks.length, failed.length, failed.map((k) => k.name).join(", "));
  d.say("");
  for (const l of checkEnd(checks)) d.say(l);
  for (const l of footer(s, did, failed.length ? jsonOnly(setup.checkNextFix(failed[0]!.name)) : undefined)) d.say(l);
  return failed.length ? 1 : 0;
}

// The end of taskbox check: how many failed, then the first failing row's fix in full, or that all passed.
export function checkEnd(checks: readonly Check[], first = checks.find((k) => k.status === "FAIL")): string[] {
  const failed = checks.filter((k) => k.status === "FAIL").length;
  const skipped = checks.filter((k) => k.status === "SKIP").length;
  if (!first) return [skipped ? setup.checkNoneFailed(checks.length, skipped) : setup.checkAllPassed(checks.length)];
  return [setup.checkSomeFailed(failed, checks.length), setup.checkFixFirst(first.name, first.detail)];
}

export async function cleanBox(d: OpsDeps, loop: LoopDeps, o: { dryRun?: boolean; yes?: boolean } = {}): Promise<number> {
  if (!asService(d)) {
    d.say(setup.pruneAsService(d.paths.service));
    return 1;
  }
  const df = async () => Number((await d.sys.run("/bin/df", ["-Pk", "/System/Volumes/Data"])).stdout.trim().split("\n").pop()?.split(/\s+/)[3]) * 1024;
  const before = await df();
  const leftovers = (await engineOf(d).list().catch(() => [])).filter(isJobVm).length;
  // A loop that is exiting or waiting for its restart has no VM in use.
  const running = await loopRunning(d.sys, d.uid);
  const downloading = running && [d.paths.pull, d.paths.pullLinux].some((f) => readPull(f)?.state === "downloading");
  const plan = [...(downloading ? [] : await removeOldImages(loop, true)), ...(leftovers && !running ? [setup.pruneLeftovers(leftovers, leftovers > 1 ? "s" : "")] : [])];
  if (plan.length && (o.dryRun || !o.yes)) {
    d.say(o.dryRun ? setup.pruneWouldRemove : setup.pruneRemoves);
    for (const l of plan) d.say(`  ${l}`);
    const go = !o.dryRun && (await d.ask(setup.pruneAskYes)).trim().toLowerCase() === "yes";
    if (!go) {
      for (const l of footer(await stateNow(d), setup.didNothingChanged)) d.say(l);
      return o.dryRun ? 0 : 1;
    }
  }
  const cleaned = leftovers && !running ? await cleanLeftovers(loop) : { removed: 0, failed: 0 };
  const notes = downloading ? [] : await removeOldImages(loop);
  if (downloading) d.say(setup.pruneImagesLeft);
  const freed = (await df()) - before;
  const lines = [...notes];
  if (cleaned.removed) lines.push(setup.pruneRemoved(cleaned.removed, cleaned.removed > 1 ? "s" : ""));
  if (cleaned.failed) lines.push(setup.pruneFailed(cleaned.failed, cleaned.failed > 1 ? "s" : ""));
  if (leftovers && running) lines.push(setup.pruneVmsLeft(leftovers, leftovers > 1 ? "s" : ""));
  for (const l of lines) d.say(l);
  const s = await stateNow(d);
  const did = notes.length || cleaned.removed ? setup.pruneDid((Math.max(0, freed) / 1e9).toFixed(1)) : setup.pruneNothing;
  d.say(did);
  for (const l of footer(s, did)) d.say(l);
  return 0;
}

export function plainLogEntries(lines: string[], since: number): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = [];
  for (const raw of lines) {
    const m = /^(\S+) (.*)$/.exec(raw);
    if (!m) continue;
    const t = Date.parse(m[1]!);
    if (!Number.isFinite(t) || t < since) continue;
    const msg = noControl(m[2]!);
    const job = /^job (\S+) (\S+)$/.exec(msg);
    if (job?.[2] === "gave-way") continue;
    let s = msg;
    if (job) s = { done: setup.logsJobDone, ceiling: setup.logsJobCeiling, update: setup.logsJobUpdate, "no-guest": setup.logsJobNoGuest, failed: setup.logsJobFailed, "softnet-root": setup.logsJobSoftnet }[job[2]!] ?? setup.logsJobEnded(job[2]!);
    else if (msg.startsWith("pulling ")) s = setup.logsPulling(msg.slice(8));
    else if (msg.startsWith("pulled ")) s = setup.logsPulled(msg.slice(7));
    else if (msg.startsWith("pull failed")) s = setup.logsPullFailed(msg.replace(/^pull failed:\s*/, ""));
    else if (msg.startsWith("pre-start check failed")) s = setup.logsPreStart(msg.replace(/^pre-start check failed:\s*/, ""));
    else if (msg.startsWith("removed leftover VM")) s = setup.logsLeftover;
    else if (msg.startsWith("loop stopped")) s = setup.logsLoopStopped(msg.replace(/^loop stopped:\s*/, ""));
    out.push({ at: t, text: s });
  }
  return out;
}

// Only fixed sentences, so a line with a user's name, an error's text or a path never reaches a controller.
const JOB_SENTENCES: Record<string, string> = { done: setup.logsJobDone, ceiling: setup.logsJobCeiling, update: setup.logsJobUpdate, "no-guest": setup.logsJobNoGuest, failed: setup.logsJobFailed, "softnet-root": setup.logsJobSoftnet };
const FIXED: [RegExp, string][] = [
  [/^pulling /, setup.logsFixedPulling],
  [/^pulled /, setup.logsFixedPulled],
  [/^pull failed/, setup.logsFixedPullFailed],
  [/^pre-start check failed/, setup.logsFixedPreStart],
  [/^removed leftover VM/, setup.logsLeftover],
  [/^loop stopped/, setup.logsFixedLoopStopped],
];
export function jsonLogEntries(lines: string[], since: number): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = [];
  for (const raw of lines) {
    const m = /^(\S+) (.*)$/.exec(raw);
    if (!m) continue;
    const t = Date.parse(m[1]!);
    if (!Number.isFinite(t) || t < since) continue;
    const job = /^job (\S+) (\S+)$/.exec(m[2]!);
    const s = job ? JOB_SENTENCES[job[2]!] : FIXED.find(([re]) => re.test(m[2]!))?.[1];
    if (s) out.push({ at: t, text: s });
  }
  return out;
}

const plainLines = (es: { at: number; text: string }[]) => es.map((e) => `${new Date(e.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}  ${e.text}`);
export const plainLog = (lines: string[], now: number): string[] => plainLines(plainLogEntries(lines, now - 24 * 3600_000));

export interface LogRead {
  from?: string;
  since?: number;
  until?: number;
  tail?: number;
  grep?: string;
  follow?: { stopped(): boolean; stream?(lines: string[], result: Record<string, unknown>): void };
}

export async function log(d: OpsDeps, json = false, o: LogRead = {}): Promise<number> {
  const file = !o.from || o.from === "loop" ? d.paths.log : o.from === "guard" ? d.paths.guardLog : undefined;
  if (!file) {
    d.say(json ? JSON.stringify(logAnswer([])) : setup.logsNoFile(o.from));
    return 0;
  }
  const now = d.sys.now();
  const since = o.since ?? now - 24 * 3600_000;
  const read = (from: number) => {
    const lines = `${readStateTail(`${file}.1`)}\n${readStateTail(file)}`.split("\n");
    const keep = (e: { at: number; text: string }) => e.at >= from && (o.until === undefined || e.at <= o.until) && (!o.grep || e.text.toLowerCase().includes(o.grep.toLowerCase()));
    const plain = plainLogEntries(lines, from).filter(keep);
    const fixed = jsonLogEntries(lines, from).filter(keep);
    return o.tail ? { plain: plain.slice(-o.tail), fixed: fixed.slice(-o.tail) } : { plain, fixed };
  };
  const first = read(since);
  if (json && !o.follow) {
    d.say(JSON.stringify(logAnswer(first.fixed)));
    return 0;
  }
  if (!first.plain.length) d.say(o.since === undefined && !o.grep ? setup.logsNoneYet : setup.logsNoMatch);
  for (const l of plainLines(first.plain)) d.say(l);
  if (o.follow) {
    let last = Math.max(since - 1, ...first.plain.map((e) => e.at));
    while (!o.follow.stopped()) {
      await d.sys.sleep(2_000);
      const next = read(last + 1);
      if (!next.plain.length) continue;
      const lines = plainLines(next.plain);
      for (const l of lines) d.say(l);
      o.follow.stream?.(lines, { lines: logAnswer(next.fixed).lines });
      last = Math.max(last, ...next.plain.map((e) => e.at));
    }
    d.say(setup.logsStoppedFollowing);
  }
  if (json) return 0;
  const s = await stateNow(d);
  for (const l of footer(s, setup.didNothingChanged)) d.say(l);
  return 0;
}

// /opt and the kept folder must be root's alone and its files as recorded. A pin older than the
// floor was retired for a flaw and never comes back.
export function undoProblem(p: Paths, rootUid = 0, floorFrom = p.app): string | undefined {
  const optDir = dirname(p.opt);
  const o = lstatSync(optDir);
  if (o.isSymbolicLink() || o.uid !== rootUid || (o.mode & 0o022) !== 0) return setup.undoOptNotRoots(optDir);
  const kl = lstatSync(p.prev);
  const prev = linkTarget(p.prev);
  if (!prev || kl.uid !== rootUid) return setup.undoKeptLinkNotRoots;
  const k = lstatSync(prev);
  if (k.isSymbolicLink() || !k.isDirectory() || k.uid !== rootUid) return setup.undoKeptNotRootOwned;
  if (!linkTarget(p.opt)) return setup.undoOptNotLink(p.opt);
  if (linkTarget(p.opt) === prev) return setup.undoKeptIsRunning;
  const rec = readJson<Installed>(join(prev, "installed.json"));
  if ((rec.format ?? 1) < 2) return setup.undoKeptOld;
  const tree = treeProblem(prev, rec.files ?? {}, rootUid);
  if (tree) return setup.undoKeptHas(tree);
  const floorFile = join(floorFrom, "versions.json");
  const floor = (existsSync(floorFile) ? (readJson<Record<string, unknown>>(floorFile)["$undoFloor"] ?? {}) : {}) as Record<string, string>;
  const kept = readJson<Record<string, { version?: string }>>(join(prev, "app", "versions.json"));
  for (const [name, min] of Object.entries(floor)) {
    const v = kept[name]?.version;
    if (!v || olderThan(v, min)) return setup.undoKeptOlder(name, v ?? setup.undoUnknown, min);
  }
  return undefined;
}

// A version that isn't plain numbers counts as older, so the floor fails closed.
function olderThan(a: string, b: string): boolean {
  if (!/^\d+(\.\d+)*$/.test(a)) return true;
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

async function loadedLabel(d: OpsDeps, label: string): Promise<string | undefined> {
  return (await d.sys.run("/bin/launchctl", ["print", `system/${label}`], { timeoutMs: LAUNCHCTL_MS })).code === 0 ? label : undefined;
}

const fileHash = (path: string) => {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "";
  }
};

// The bootout and bootstrap run in a one-shot LaunchDaemon, never in this process: an undo over Tailscale SSH
// ends with the bootout and must not leave tailscaled unloaded. launchctl submit exits 134 on macOS 27.2 and
// the job never runs.
export async function restartServices(d: OpsDeps, now: string, was: string, chown: (path: string, uid: number, gid: number) => void = lchownSync): Promise<string | undefined> {
  const missed: string[] = [];
  const said: string[] = [];
  const restart = async (label: string | undefined, what: string) => {
    if (!label) return;
    const r = await d.sys.run("/bin/launchctl", ["kickstart", "-k", `system/${label}`], { timeoutMs: LAUNCHCTL_MS });
    if (r.code !== 0) missed.push(what);
  };
  await restart(await loadedLabel(d, GUARD_LABEL), setup.installNameGuard);
  const label = await loadedLabel(d, TAILSCALED_LABEL);
  let movedSocket = false;
  const want = readText(join(now, "app/launchd", `${TAILSCALED_LABEL}.plist`));
  if (label === TAILSCALED_LABEL && want !== undefined && want !== readText(d.paths.tailscaledPlist)) {
    if (want.includes(basename(d.paths.tailscaledLog))) {
      try {
        placeTailscaledLog(d.paths, chown, d.rootUid ?? 0);
      } catch (e) {
        said.push(setup.undoLogNotMade(noControl((e as Error).message).slice(0, 80)));
      }
    }
    try {
      writeFileSync(d.paths.tailscaledPlist, want, { mode: 0o644 });
      const loaded = await reloadThroughLaunchd(
        { sys: d.sys, chown, timeoutMs: LAUNCHCTL_MS, rootUid: d.rootUid ?? 0 },
        { job: RELOAD_JOB, target: TAILSCALED_LABEL, plist: d.paths.tailscaledPlist, token: reloadToken(d.paths), self: reloadPlistPath(d.paths), waitS: BOOTOUT_WAIT_S },
      );
      if (!loaded) missed.push(setup.installNameTailscaled);
      else {
        movedSocket = true;
        said.push(setup.undoTailscaledReloads);
      }
    } catch {
      missed.push(setup.installNameTailscaled);
    }
  } else if (fileHash(join(now, "bin/tailscaled")) !== fileHash(join(was, "bin/tailscaled"))) await restart(label, setup.installNameTailscaled);
  if (missed.length) said.push(setup.undoDidntRestart(missed.join(" and ")));
  if (movedSocket && lstatExists(d.paths.poolRecord)) said.push(setup.undoSocketOld(OLD_TAILSCALE_SOCKET));
  return said.length ? said.join(" ") : undefined;
}

// Its steps run only while undo's token is there, so a load at the next boot only loads tailscaled if it isn't.
// launchd refuses a bootstrap while the job is still listed, so it waits for tailscaled to go.
export function reloadToken(p: Pick<Paths, "tailscaleSocket">): string {
  return join(dirname(p.tailscaleSocket), "taskbox-tailscaled-reload");
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

// The watcher goes back to the install it left, whatever a newer release says.
export async function undo(d: OpsDeps, o: { yes?: boolean; keep?: string[]; locked?: boolean; floorFrom?: string; selfOp?: string; reach?: Pick<ReachDeps, "ask" | "here"> } = {}): Promise<number> {
  if (!o.locked) {
    return withUpdateLock(
      d.paths,
      () => d.sys.now(),
      () => {
        d.say(setup.undoLockRunning);
        return 1;
      },
      () => undo(d, { ...o, locked: true }),
    );
  }
  const before = linkTarget(d.paths.prev);
  if (!before || !existsSync(join(before, "installed.json"))) {
    d.say(setup.undoNoPrevious);
    for (const l of footer(await stateNow(d), setup.didNothingChanged, setup.statusNextCheck)) d.say(l);
    return 1;
  }
  let problem: string | undefined;
  try {
    problem = undoProblem(d.paths, d.rootUid, o.floorFrom);
  } catch (e) {
    problem = setup.undoKeptUnreadable(noControl((e as Error).message).slice(0, 80));
  }
  if (problem) {
    d.say(setup.undoCantGoBack(problem));
    for (const l of footer(await stateNow(d), setup.didNothingChanged, setup.undoNextKeeps)) d.say(l);
    return 1;
  }
  const prev = readJson<Installed>(join(before, "installed.json"));
  const current = linkTarget(d.paths.opt)!;
  d.say(setup.undoGoesBack(prev.pr, noControl(prev.title), prev.commit.slice(0, 7), installedLine(d.paths)));
  const boxSource = readBoxFile(d.paths.boxSettings, d.rootUid ?? 0).settings?.sources;
  if (boxSource && !existsSync(join(before, "app/src/boxsettings.ts"))) d.say(setup.undoOldSettings);
  if (!o.yes && (await d.ask(setup.undoAskYes)).trim().toLowerCase() !== "yes") {
    for (const l of footer(await stateNow(d), setup.didNothingChanged, NOTHING)) d.say(l);
    return 1;
  }
  // Checked first, so a failure changes nothing.
  try {
    const run = async (cmd: string, args: string[]) => {
      const r = await d.sys.run(cmd, args);
      if (r.code !== 0) throw new Error(setup.undoCmdFailed(cmd.split("/").pop()!, before, r.stderr.trim().slice(0, 80)));
    };
    await kitFor(undefined).finish(before, d.paths.service, (path) => setSetuid(d.sys, path, d.rootUid === undefined || d.rootUid === 0), run);
    const opened = await d.sys.run("/bin/chmod", ["755", before]);
    if (opened.code !== 0) throw new Error(setup.undoChmodFailed(before, opened.stderr.trim().slice(0, 80)));
  } catch (e) {
    d.say(setup.undoCantGoBackErr(noControl((e as Error).message).slice(0, 200)));
    for (const l of footer(await stateNow(d), setup.didNothingChanged, BUG)) d.say(l);
    return 1;
  }
  // Every op job first: its child runs this release's code, which the swap takes away (core/child.ts).
  const opsDir = rootStateOf(d.paths).ops;
  if (existsSync(opsDir)) {
    const ended = await endOpJobs({ sys: d.sys, ops: { dir: opsDir, owner: d.rootUid ?? 0 }, events: eventLog("guard", { dir: rootStateOf(d.paths).events, owner: d.rootUid ?? 0 }, d.sys), log: () => {} }, "undone", o.selfOp).catch(() => ({ cancelled: [], missed: [setup.undoOpJobsUnread] }));
    if (ended.cancelled.length) d.say(setup.undoStoppedOps(ended.cancelled.length, ended.cancelled.length === 1 ? "" : "s", ended.cancelled.length === 1 ? setup.wasWord : setup.wereWord));
    for (const m of ended.missed) d.say(`  ${noControl(m).slice(0, 160)}`);
  }
  // Stopping between the two renames leaves both links on the same install, which runs.
  try {
    relink(d.paths.opt, basename(before));
  } catch (e) {
    await keepInert(d.sys, before).catch(() => {});
    d.say(setup.undoCantGoBackErr(noControl((e as Error).message).slice(0, 200)));
    for (const l of footer(await stateNow(d), setup.didNothingChanged, BUG)) d.say(l);
    return 1;
  }
  let did = setup.undoBackTo(prev.pr, noControl(prev.title));
  // A later release's daemons go, so they don't run against an install that can't answer them.
  const notEnded: string[] = [];
  const ships = laterDaemons(readStateJson<Installed>(d.paths.installed)?.tag);
  const gone = await bootOutUnknown(d.sys, d.paths, o.keep ?? [...KNOWN_DAEMONS, ...ships], d.serviceUid, notEnded, o.selfOp).catch(() => [] as string[]);
  for (const m of notEnded) d.say(setup.undoOpJobNotEnded(noControl(m).slice(0, 120)));
  if (gone.length) did += ` ${setup.undoStoppedDaemons(gone.join(", "))}`;
  // Root services run the code they started with until a restart.
  {
    const put = await restorePlists(d, before);
    if (put) did += ` ${put}`;
    const r = await restartServices(d, before, current);
    if (r) did += ` ${r}`;
    // The kept install's own guardwatch and key keeper, then GitHub through the keeper, before the go-back is called done.
    const k = await restartKept({ sys: d.sys, p: d.paths, ...(d.rootUid !== undefined ? { rootUid: d.rootUid } : {}) }, before, ships).catch(() => ({ did: [], missed: [setup.undoKeptDaemonsUnread] }));
    if (k.did.length) did += ` ${setup.undoRestartedKept(k.did.join(" and "))}`;
    if (k.missed.length) did += ` ${setup.undoDidntRestartKept(k.missed.join(" and "))}`;
    const reach = ships.length ? await githubReach({ sys: d.sys, p: d.paths, ...o.reach }) : undefined;
    if (reach) did += ` ${reach.ok ? setup.undoGithubReached : setup.undoGithubNotReached(noControl(reach.why))}`;
  }
  try {
    relink(d.paths.prev, basename(current));
    await keepInert(d.sys, current);
  } catch (e) {
    rmSync(d.paths.prev, { force: true });
    did += ` ${setup.undoNewerNotKept(noControl((e as Error).message).slice(0, 80))}`;
  }
  prune(d.paths);
  d.say(did);
  for (const l of footer(await stateNow(d), did, setup.statusNextCheck)) d.say(l);
  return 0;
}

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

async function runAsService(sys: Sys, serviceUid: number | undefined, cmd: string[]): Promise<string | undefined> {
  if (serviceUid === undefined) return setup.removeNoService;
  const r = await sys.run("/usr/bin/sudo", ["-n", "-u", `#${serviceUid}`, "--", ...cmd]);
  return r.code === 0 ? undefined : noControl(r.stderr).trim().slice(0, 80) || setup.removeExit(r.code);
}

// sudo clears the environment, so the process tree is read. A tree that can't be read counts as over SSH,
// so remove fails closed.
export async function cameOverSsh(sys: Sys, pid: number = process.pid): Promise<boolean> {
  let at = pid;
  for (let i = 0; i < 40 && at > 1; i++) {
    const r = await sys.run("/bin/ps", ["-o", "ppid=,comm=", "-p", String(at)], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "" }));
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(r.stdout);
    if (r.code !== 0 || !m) return true;
    const comm = m[2]!.split("/").pop()!;
    if (/^(sshd|sshd-session|sshd-auth|tailscaled|mosh-server)$/.test(comm)) return true;
    at = Number(m[1]);
  }
  return false;
}

// Its terminal must be local (the console or a Terminal window `who` lists with no remote host; tmux and
// screen aren't), and the one logged in at the screen must be the admin who ran sudo.
export async function atBoxScreen(sys: Sys, env: Record<string, string | undefined>, pid: number = process.pid): Promise<string | undefined> {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return setup.screenOverSsh;
  if (await cameOverSsh(sys, pid)) return setup.screenOverSshMosh;
  const t = await sys.run("/bin/ps", ["-o", "tty=", "-p", String(pid)], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "" }));
  const tty = t.stdout.trim();
  if (t.code !== 0 || !/^(console|ttys?\d{1,4})$/.test(tty)) return setup.screenNoTerminal;
  const c = await sys.run("/usr/bin/stat", ["-f", "%Su", "/dev/console"], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "" }));
  if (c.code !== 0 || !env.SUDO_USER || c.stdout.trim() !== env.SUDO_USER) return setup.screenNotAdmin;
  const w = await sys.run("/usr/bin/who", [], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "" }));
  const line = w.code === 0 ? w.stdout.split("\n").find((l) => l.trim().split(/\s+/)[1] === tty) : undefined;
  if (!line || line.includes("(")) return setup.screenNotLocal;
  return undefined;
}

async function removeTailscale(d: OpsDeps, done: string[], missed: string[]): Promise<{ stuck: boolean }> {
  const p = d.paths;
  if (!lstatExists(p.tailscaledPlist) && !lstatExists(p.tailscaleState) && !lstatExists(p.tailscaleSocketDir) && !lstatExists(p.oldTailscaleSocket)) return { stuck: false };
  const isLoaded = async (label: string) => (await d.sys.run("/bin/launchctl", ["print", `system/${label}`], { timeoutMs: 5_000 }).catch(() => ({ code: -1 }))).code === 0;
  const loaded = () => isLoaded(TAILSCALED_LABEL);
  const ts = (args: string[], timeoutMs: number) => d.sys.run(p.tailscale, [`--socket=${p.tailscaleSocket}`, ...args], { timeoutMs }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  d.say(setup.removeTsSigningOut);
  let name = "";
  let state = "";
  const running = await loaded();
  if (running && existsSync(p.tailscale)) {
    try {
      const st = JSON.parse((await ts(["status", "--json"], 10_000)).stdout) as { BackendState?: unknown; Self?: { HostName?: unknown } };
      if (typeof st.Self?.HostName === "string") name = noControl(st.Self.HostName).slice(0, 63);
      if (typeof st.BackendState === "string") state = st.BackendState;
    } catch {}
  }
  const never = state === "NeedsLogin" || state === "NoState";
  const out = running && existsSync(p.tailscale) && !never ? await ts(["logout"], 20_000) : { code: -1 };
  if (out.code === 0) {
    if (state === "Running") done.push(setup.removeTsSignedOut);
  } else if (!never) missed.push(setup.removeTsSignOutMissed(name ? `${name} ` : setup.removeThisBox));
  await d.sys.run("/bin/launchctl", ["bootout", `system/${TAILSCALED_LABEL}`], { timeoutMs: 10_000 }).catch(() => undefined);
  let gone = false;
  for (let i = 0; i < TAILSCALED_STOP_TRIES; i++) {
    if (!(await loaded())) {
      gone = true;
      break;
    }
    await d.sys.sleep(1000);
  }
  if (!gone) {
    missed.push(setup.removeTsNotStopped);
    return { stuck: true };
  }
  done.push(setup.removeTsStopped);
  for (const [path, what] of [
    [p.tailscaledPlist, setup.removeWhatTsDaemon],
    [p.tailscaleState, setup.removeWhatTsState],
    [p.tailscaleSocketDir, setup.removeWhatTsSocket],
    [p.oldTailscaleSocket, setup.removeWhatTsSocketOld],
  ] as const) {
    try {
      if (lstatExists(path)) {
        rmSync(path, { recursive: true, force: true });
        done.push(setup.removeDone(what));
      }
    } catch (e) {
      missed.push(setup.removeMissedWhy(what, noControl((e as Error).message).slice(0, 80)));
    }
  }
  return { stuck: false };
}

export const TAILSCALED_STOP_TRIES = 20;

// Never detached: it boots out every op's job. Past confirm, a half-removed box only goes forward.
const REMOVE_OP = () => opType("remove");
const REMOVE_PHASE: Record<string, string> = { services: setup.removePhaseServices, images: setup.removePhaseImages, tailscale: setup.removePhaseTailscale, files: setup.removePhaseFiles, accounts: setup.removePhaseAccounts };

export type Stoppable = { on(sig: "SIGINT" | "SIGTERM", f: () => void): void; off(sig: "SIGINT" | "SIGTERM", f: () => void): void; exit(code: number): void; pid: number };

async function staleRemoves(f: OpFolder, sys: Sys, alive: (pid: number) => boolean): Promise<void> {
  const boot = await bootId(sys).catch(() => undefined);
  for (const op of listOps(f).ops) {
    if (op.type !== "remove" || op.state !== "running") continue;
    const pid = typeof op.pid === "number" ? op.pid : undefined;
    const gone = pid === undefined || !alive(pid) || (typeof op.boot === "string" && boot !== undefined && op.boot !== boot);
    if (!gone) continue;
    try {
      writeOp(f, end(op, "failed", sys.now(), { why: setup.removeStoppedPartWay(op.phase) }));
    } catch {}
  }
}

type RemoveOpts = { serviceUid?: number; overSsh?: boolean; people?: readonly string[]; chown?: (path: string, uid: number, gid: number) => void; keepImages?: boolean; boxName?: string; proc?: Stoppable; alive?: (pid: number) => boolean };

export async function remove(d: OpsDeps, o: RemoveOpts): Promise<number> {
  if (o.overSsh) return removeLocked(d, o);
  return withUpdateLock(
    d.paths,
    () => d.sys.now(),
    () => {
      for (const l of [setup.removeBusy, "", setup.removeNowUnchanged, setup.removeDidNothing, setup.removeNextWait]) d.say(l);
      return 1;
    },
    () => removeLocked(d, o),
  );
}

async function removeLocked(d: OpsDeps, o: RemoveOpts): Promise<number> {
  // Removing taskbox's Tailscale ends a session that came in over it, with remove half done and no way back in.
  if (o.overSsh) {
    for (const l of [setup.removeAtBoxOnly, "", setup.removeNowUnchanged, setup.removeDidNothing, setup.removeNextAtBox]) d.say(l);
    return 1;
  }
  const opsDir: OpFolder = { dir: rootStateOf(d.paths).ops, owner: d.rootUid ?? 0, ...(o.chown ? { chown: o.chown } : {}) };
  const events = eventLog("guard", { dir: rootStateOf(d.paths).events, owner: d.rootUid ?? 0 }, d.sys);
  const proc = o.proc;
  await staleRemoves(opsDir, d.sys, o.alive ?? pidAlive);
  const begun = begin(listOps(opsDir).ops, REMOVE_OP(), { subject: "box", params: { keepImages: o.keepImages === true }, actor: "admin" }, d.sys.now());
  if (begun.kind !== "start") {
    for (const l of [begun.kind === "busy" ? begun.why : setup.removeRunningAlready(begun.op.id), "", setup.removeNowUnchanged, setup.removeDidNothing, setup.removeNextWait]) d.say(l);
    return 1;
  }
  let op: Op = { ...begun.op, pid: proc?.pid ?? process.pid, ...((await bootId(d.sys).catch(() => undefined)) ? { boot: await bootId(d.sys) } : {}) };
  try {
    mkdirSync(opsDir.dir, { recursive: true, mode: 0o755 });
  } catch {}
  const save = (next: Op) => {
    const ev = opEvent(op, next);
    op = next;
    try {
      writeOp(opsDir, op);
      if (ev) events.write(ev);
    } catch {}
  };
  save(op);
  const phase = (name: string) => {
    save(toPhase(op, name));
    d.say(REMOVE_PHASE[name] ?? name);
  };
  // Before anything changed it ends cancelled; after, failed, and a new remove carries on from what is left.
  const stopEnd = (why: string) => {
    if (op.state === "running") save(end(op, op.phase === "confirm" ? "cancelled" : "failed", d.sys.now(), { why }));
  };
  const onSig = () => {
    stopEnd(setup.removeStoppedSignal(op.phase));
    proc?.exit(130);
  };
  proc?.on("SIGINT", onSig);
  proc?.on("SIGTERM", onSig);
  try {
  d.say(setup.removeIntro(d.paths.service));
  // No flag stands in for the box's own name typed at its terminal.
  const word = o.boxName ?? "yes";
  {
    const typed = (await d.ask(o.boxName ? setup.removeAskName(o.boxName) : setup.removeAskYes)).trim();
    // LocalHostName is often mixed case: the name is compared in lower case.
    if (typed.toLowerCase() !== word.toLowerCase()) {
      save(end(op, "cancelled", d.sys.now(), { why: setup.removeNotTyped }));
      for (const l of ["", setup.removeNowUnchanged, setup.removeDidNothing, setup.removeNextNothing]) d.say(l);
      return 1;
    }
  }
  phase("services");
  const done: string[] = [];
  const missed: string[] = [];
  const pending = readStateJson<{ slug?: unknown }>(join(dirname(d.paths.boxSettings), "connect-pending.json"));
  const unfinished = typeof pending?.slug === "string" && /^[a-z0-9-]{1,64}$/.test(pending.slug) ? setup.removeUnfinishedApp(pending.slug) : "";
  if (o.serviceUid !== undefined) {
    await d.sys.run("/bin/launchctl", ["bootout", `gui/${o.serviceUid}/${AGENT_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
    done.push(setup.removeDoneLoop);
  }
  // Remove never reads ci's key as root. With the loop stopped, any JIT runner left is offline and takes no job.
  done.push(setup.removeDoneRunners);
  // guardwatch first, so it never restarts the guard. With the pf rules gone, Screen Sharing reaches every network again.
  const watchPlist = watchPaths(d.paths).plist;
  if (existsSync(watchPlist)) {
    await d.sys.run("/bin/launchctl", ["bootout", `system/${GUARDWATCH_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
    rmSync(watchPlist, { force: true });
    done.push(setup.removeDoneGuardwatch);
  }
  for (const what of await tidyRetired(d).catch(() => [] as string[])) done.push(setup.removeDone(what));
  await d.sys.run("/bin/launchctl", ["bootout", `system/${GUARD_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
  // launchd owns them, so no pid is signalled.
  const notStopped: string[] = [];
  const stopped = await stopChildren({ sys: d.sys, ops: { dir: rootStateOf(d.paths).ops, owner: d.rootUid ?? 0 }, events: eventLog("guard", { dir: rootStateOf(d.paths).events, owner: d.rootUid ?? 0 }, d.sys), log: (l) => notStopped.push(l) }, "taskbox is being removed").catch(() => []);
  if (stopped.length) done.push(setup.removeDoneOps(stopped.length, stopped.length === 1 ? "" : "s", stopped.length === 1 ? setup.wasWord : setup.wereWord));
  if (notStopped.length) missed.push(setup.removeOpsNotStopped(notStopped.length, notStopped.length === 1 ? setup.removeOneJob : setup.removeManyJobs));
  if (await dropReloadJob(d.sys, d.paths)) done.push(setup.removeDoneUndoDaemon);
  const flushed = await d.sys.run(PFCTL, ["-a", ANCHOR, "-F", "rules"]);
  if (flushed.code === 0) done.push(setup.removeDonePf);
  else missed.push(setup.removeMissedPf);
  phase("images");
  const tart = join(d.paths.serviceHome, ".tart");
  if (existsSync(tart) && o.keepImages) done.push(setup.removeKeptImages);
  else if (existsSync(tart)) {
    const kb = Number((await d.sys.run("/usr/bin/du", ["-sk", tart])).stdout.trim().split(/\s+/)[0]) || 0;
    if ((await d.ask(setup.removeAskImages((kb / 1024 / 1024).toFixed(0)))).trim().toLowerCase() === "yes") {
      const r = await runAsService(d.sys, o.serviceUid, ["/bin/rm", "-rf", "--", tart]);
      if (r) missed.push(setup.removeMissedImages(r));
      else done.push(setup.removeDoneImages((kb / 1024 / 1024).toFixed(0)));
    } else done.push(setup.removeKeptImages);
  }
  // Before /opt/taskbox, whose tailscale command signs the box out.
  phase("tailscale");
  const ts = await removeTailscale(d, done, missed);
  phase("files");
  const optDir = dirname(d.paths.opt);
  const installs = existsSync(optDir) ? readdirSync(optDir).filter((n) => INSTALL_NAME.test(n)).map((n) => join(optDir, n)) : [];
  const ours = (() => {
    try {
      return lstatSync(d.paths.commandLink).isSymbolicLink() && readlinkSync(d.paths.commandLink) === join(d.paths.bin, "taskbox");
    } catch {
      return false;
    }
  })();
  const keepInstall = ts.stuck;
  for (const [path, what] of [
    ...(ours && !keepInstall ? [[d.paths.commandLink, setup.removeWhatCommand] as const] : []),
    ...(keepInstall ? [] : ([[d.paths.opt, setup.removeWhatOpt], [d.paths.prev, setup.removeWhatKeptLink], ...installs.map((i) => [i, setup.removeWhatInstallFolder(basename(i))] as const)] as const)),
    [d.paths.pathsD, setup.removeWhatPath],
    [d.paths.agentPlist, setup.removeWhatAgentPlist],
    [d.paths.guardPlist, setup.removeWhatGuardPlist],
    [d.paths.guardState, setup.removeWhatGuardRecord],
    // The log stays while tailscaled runs, since it writes there.
    ...(keepInstall
      ? []
      : ([
          [d.paths.tailscaledLog, setup.removeWhatTsLog],
          [`${d.paths.tailscaledLog}.0`, setup.removeWhatTsLogOlder],
          [`${d.paths.tailscaledLog}.0.new`, setup.removeWhatTsLogHalf],
          [`${d.paths.tailscaledLog}.old`, setup.removeWhatLogAside],
        ] as const)),
    [reloadToken(d.paths), setup.removeWhatToken],
    [d.paths.installId, setup.removeWhatInstallId],
    [d.paths.approverPin, setup.removeWhatApproverPin],
    ...pfFiles(d.paths).map((f) => [f, setup.removeWhatVmStarts] as const),
    [d.paths.actionsKeyDir, setup.removeWhatAppKeys],
    [d.paths.boxSettings, setup.removeWhatBoxSettings],
    [join(dirname(d.paths.boxSettings), "connect-pending.json"), setup.removeWhatPending],
  ] as const) {
    try {
      if (lstatExists(path)) {
        rmSync(path, { recursive: true, force: true });
        done.push(setup.removeDone(what));
      }
    } catch (e) {
      missed.push(setup.removeMissedWhy(what, noControl((e as Error).message).slice(0, 80)));
    }
  }
  // The service can' remove its folder from root's parent, so it empties it as itself. rmSync never follows a link.
  if (lstatExists(d.paths.shared)) {
    const r = await runAsService(d.sys, o.serviceUid, ["/usr/bin/find", d.paths.shared, "-mindepth", "1", "-delete"]);
    try {
      if (r) throw new Error(r);
      const st = lstatSync(d.paths.shared);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(setup.removeNotFolder);
      rmdirSync(d.paths.shared);
      done.push(setup.removeDoneHistory);
    } catch (e) {
      missed.push(setup.removeMissedHistory(noControl((e as Error).message).slice(0, 80)));
    }
  }
  // The service's own folder is deleted as the service, so a link it swaps in mid-delete can only reach its own files.
  if (lstatExists(d.paths.state)) {
    const r = await runAsService(d.sys, o.serviceUid, ["/bin/rm", "-rf", "--", d.paths.state]);
    if (r) missed.push(setup.removeMissedState(r));
    else done.push(setup.removeDoneState);
  }
  phase("accounts");
  const accounts = await removeAccounts(d, o, done, missed);
  save(end(op, missed.length ? "failed" : "succeeded", d.sys.now(), { result: { done: done.length, missed: missed.length }, ...(missed.length ? { why: setup.removeWhy(missed.length, missed.length === 1 ? "" : "s") } : {}) }));
  try {
    if (!accounts.kept) for (const dir of [rootStateOf(d.paths).ops, rootStateOf(d.paths).events]) if (lstatExists(dir)) rmSync(dir, { recursive: true, force: true });
    if (lstatExists(dirname(d.paths.shared)) && !accounts.kept) rmdirSync(dirname(d.paths.shared));
  } catch (e) {
    missed.push(setup.removeMissedWhy(dirname(d.paths.shared), noControl((e as Error).message).slice(0, 80)));
  }
  d.say("");
  d.say(setup.removeNowDone(missed.length ? setup.removeExcept : ""));
  d.say(setup.removeDid(done.join("; ")));
  if (missed.length) d.say(setup.removeNotRemoved(missed.join("; ")));
  // GitHub won't delete an App's only key, so the cut-off is uninstalling the App.
  if (ts.stuck) d.say(setup.removeTsStuck);
  const byHand = accounts.byHand.length ? setup.removeByHand(accounts.byHand.join(" and "), accounts.byHand.length === 1 ? setup.removeIt : setup.removeThem) : "";
  const state = dirname(d.paths.shared);
  const folder = !accounts.kept ? "" : accounts.keptNames.length ? setup.removeFolderNames(accounts.keptNames.join(" and "), state) : setup.removeFolderList(state);
  d.say(setup.removeNext(byHand, folder, unfinished));
  return missed.length ? 1 : 0;
  } catch (e) {
    stopEnd(setup.removeFailedIn(op.phase, String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 120)));
    throw e;
  } finally {
    proc?.off("SIGINT", onSig);
    proc?.off("SIGTERM", onSig);
  }
}

// One taskbox didn't make is never deleted. The agent's shell is set back, so no Tailscale SSH login reaches a taskbox that is gone.
async function removeAccounts(d: OpsDeps, o: { people?: readonly string[]; chown?: (path: string, uid: number, gid: number) => void }, done: string[], missed: string[]): Promise<{ kept: boolean; keptNames: string[]; byHand: string[] }> {
  const rec = readRecord(d.paths.accountsRecord);
  const w = { chown: o.chown ?? chownSync, rootUid: d.rootUid ?? 0 };
  const save = () => {
    try {
      writeRecord(w, d.paths.accountsRecord, rec);
    } catch {}
  };
  // Only on "no such user", never on a lookup that failed.
  for (const name of Object.keys(rec.made)) if ((await lookup(d.sys, name)) === "gone") delete rec.made[name];
  const ss = await undoScreenSharing(d.sys, rec);
  if (ss.removed.length) done.push(setup.removeTookOffList(ss.removed.join(" and ")));
  for (const n of ss.failed) missed.push(setup.removeOnList(n));
  // With the settings unreadable, taskbox can't tell who is a person, so it deletes no account.
  const { delete: offer, left } = o.people ? await removable(d.sys, rec, o.people) : { delete: [], left: Object.keys(rec.made).map((n) => setup.removeNoSettings(n)) };
  const byHand: string[] = [];
  const logged = await loginSessions(d.sys).catch(() => ({ users: [] as string[], known: false }));
  for (const { name, role } of offer) {
    if (!logged.known || logged.users.includes(name)) {
      missed.push(setup.removeLoggedIn(name, logged.known ? setup.removeItLoggedIn : setup.removeCantTellLoggedIn));
      continue;
    }
    // taskbox's own two have no home of their own: /var/empty is the system's, so only their record goes.
    const homeless = role === "net" || role === "gh";
    const what = role === "service" ? setup.removeRoleService : role === "agent" ? setup.removeRoleAgent : role === "net" ? setup.removeRoleNet : role === "gh" ? setup.removeRoleGh : setup.removeRoleOther;
    if ((await d.ask(setup.removeAskDelete(name, what))).trim().toLowerCase() !== "yes") {
      done.push(setup.removeKeptAccount(name));
      continue;
    }
    // Checked again at the moment of the delete: the same uid and GeneratedUID it was made with.
    const m = rec.made[name];
    if (!m || !(await stillMade(d.sys, name, m))) {
      missed.push(setup.removeIdChanged(name));
      continue;
    }
    const r = homeless ? await d.sys.run("/usr/bin/dscl", [".", "-delete", `/Users/${name}`], { timeoutMs: 10_000 }) : await d.sys.run("/usr/sbin/sysadminctl", ["-deleteUser", name], { timeoutMs: 120_000 });
    if (r.code === 0 && (await uidOf(d.sys, name)) === undefined) {
      delete rec.made[name];
      save();
      done.push(setup.removeDeletedAccount(name));
    } else missed.push(setup.removeAccountExit(name, homeless ? "dscl" : "sysadminctl", r.code));
  }
  for (const l of left) missed.push(setup.removeAccountLeft(l));
  for (const [group, g] of Object.entries(rec.groups ?? {})) {
    if (rec.made[group] || rec.unknown?.[group]) continue;
    const why = await removeGroup(d.sys, { made: {}, groups: { [group]: g } }, group);
    if (why) missed.push(setup.removeGroupLeft(why));
    else {
      delete rec.groups![group];
      save();
    }
  }
  const pool = await removePool(d, o, logged, done, missed);
  // Set back only while it is a standard account with taskbox's shell, and nobody's person account.
  const agent = d.paths.agent;
  const agentNow = agent === undefined ? "gone" : await lookup(d.sys, agent);
  if (agentNow === "unknown") missed.push(setup.removeAgentHomeUnknown(agent!));
  let agentGone = agentNow === "gone";
  if (agent !== undefined && typeof agentNow === "number" && rec.made[agent]?.role !== "agent") {
    const shell = /UserShell:\s*(\S+)/.exec((await d.sys.run("/usr/bin/dscl", [".", "-read", `/Users/${agent}`, "UserShell"], { timeoutMs: 5_000 })).stdout)?.[1];
    const person = (o.people ?? []).some((p) => p.toLowerCase() === agent.toLowerCase());
    if (shell === REMOTE_SHELL && !person && (await adminState(d.sys, agent)) === "standard") {
      const r = await d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${agent}`, "UserShell", "/usr/bin/false"], { timeoutMs: 10_000 });
      if (r.code === 0) {
        const h = await d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${agent}`, "NFSHomeDirectory", `/Users/${agent}`], { timeoutMs: 10_000 });
        done.push(setup.removeAgentShellBack(agent, h.code === 0 ? setup.removeAgentHomeBack(agent) : ""));
        if (rec.made[agent]?.role === "placed") delete rec.made[agent];
        if (h.code !== 0) missed.push(setup.removeAgentHomeStill(agent));
        agentGone = h.code === 0;
      } else missed.push(setup.removeAgentShellStill(agent));
    } else if (shell === REMOTE_SHELL) missed.push(setup.removeAgentShellNotPlaced(agent));
    byHand.push(agent);
  }
  if (agentGone && d.paths.agentHome && lstatExists(d.paths.agentHome)) {
    try {
      rmSync(d.paths.agentHome, { recursive: true, force: true });
      done.push(setup.removeAgentHomeRemoved);
    } catch (e) {
      missed.push(setup.removeAgentHomeMissed(noControl((e as Error).message).slice(0, 80)));
    }
  }
  if (!rec.made[d.paths.service] && !offer.some((x) => x.name === d.paths.service)) byHand.unshift(d.paths.service);
  const kept = Object.keys(rec.made).length > 0 || Object.keys(rec.groups ?? {}).length > 0 || pool.kept.length > 0 || ss.failed.length > 0;
  try {
    if (kept) writeRecord(w, d.paths.accountsRecord, { made: rec.made, ...(rec.groups && Object.keys(rec.groups).length ? { groups: rec.groups } : {}), ...(ss.failed.length ? { screenSharing: { added: ss.failed } } : {}), ...(rec.unknown ? { unknown: rec.unknown } : {}) });
    else if (lstatExists(d.paths.accountsRecord)) rmSync(d.paths.accountsRecord, { force: true });
  } catch (e) {
    missed.push(setup.removeRecordMissed(noControl((e as Error).message).slice(0, 80)));
  }
  return { kept, keptNames: [...Object.keys(rec.made), ...pool.kept], byHand };
}

// Offered only while its ID and GeneratedUID are taskbox's, a standard user, nobody's person account and logged out,
// or for a record macOS has that never got its ID.
async function removePool(d: OpsDeps, o: { people?: readonly string[]; chown?: (path: string, uid: number, gid: number) => void }, logged: { users: string[]; known: boolean }, done: string[], missed: string[]): Promise<{ kept: string[] }> {
  const w = { chown: o.chown ?? chownSync, rootUid: d.rootUid ?? 0 };
  const read = readPoolRecord(d.paths.poolRecord, w.rootUid);
  if (read === "bad") {
    missed.push(setup.removePoolRecordBad(d.paths.poolRecord));
    return { kept: [d.paths.poolRecord] };
  }
  const rec: PoolRecord = { made: { ...read.made }, groups: { ...read.groups } };
  if (!o.people) {
    for (const name of Object.keys(rec.made)) missed.push(setup.removePoolNoSettings(name));
    return { kept: [...Object.keys(rec.made), ...Object.keys(rec.groups).map((g) => setup.removeTheGroup(g))] };
  }
  for (const [name, m] of Object.entries(rec.made)) {
    const now = await lookup(d.sys, name);
    const uid = typeof now === "number" ? now : undefined;
    const person = (o.people ?? []).some((p) => p.toLowerCase() === name.toLowerCase());
    // Never a delete on missing evidence.
    if (now === "unknown") {
      missed.push(setup.removePoolUnknown(name));
      continue;
    }
    if (uid === undefined) {
      const state = await halfMadeState(d.sys, name);
      if (state === "none") {
        delete rec.made[name];
        continue;
      }
      if (state === "unknown") {
        missed.push(setup.removePoolRecordUnread(name));
        continue;
      }
      if (person || (await d.ask(setup.removeAskHalfMade(name))).trim().toLowerCase() !== "yes") {
        done.push(setup.removeKeptAccount(name));
        continue;
      }
      const r = await d.sys.run("/usr/bin/dscl", [".", "-delete", `/Users/${name}`], { timeoutMs: 10_000 });
      if (r.code === 0) {
        delete rec.made[name];
        done.push(setup.removeDeletedHalfMade(name));
      } else missed.push(setup.removeHalfMadeExit(name, r.code));
      continue;
    }
    if (!(await stillMade(d.sys, name, { role: "pool", ...m }))) {
      missed.push(setup.removePoolIdChanged(name));
      continue;
    }
    if (person || (await adminState(d.sys, name)) !== "standard") {
      missed.push(setup.removePoolNotOffered(name, person ? setup.removePersonsAccount : setup.removeNotStandard));
      continue;
    }
    if (!logged.known || logged.users.includes(name)) {
      missed.push(setup.removeLoggedIn(name, logged.known ? setup.removeItLoggedIn : setup.removeCantTellLoggedIn));
      continue;
    }
    if ((await d.ask(setup.removeAskPool(name))).trim().toLowerCase() !== "yes") {
      done.push(setup.removeKeptAccount(name));
      continue;
    }
    // Its processes first: an account with a process left can't be deleted cleanly.
    if (!(await stopProcesses(d.sys, uid))) {
      missed.push(setup.removePoolProcesses(name));
      continue;
    }
    const r = await d.sys.run("/usr/sbin/sysadminctl", ["-deleteUser", name], { timeoutMs: 120_000 });
    if (r.code !== 0 || (await uidOf(d.sys, name)) !== undefined) {
      missed.push(setup.removeAccountExit(name, "sysadminctl", r.code));
      continue;
    }
    delete rec.made[name];
    done.push(setup.removeDeletedAccount(name));
    for (const f of [d.paths.cronDeny, d.paths.atDeny]) {
      const why = undenyIn(w, f, name);
      if (why) missed.push(setup.removeLineIn(name, f, why));
    }
  }
  for (const group of Object.keys(rec.groups)) {
    if (rec.made[group]) continue;
    const why = await removeGroup(d.sys, rec, group);
    if (why) missed.push(setup.removeGroupLeft(why));
    else {
      delete rec.groups[group];
      done.push(setup.removeDeletedGroup(group));
    }
  }
  const kept = [...Object.keys(rec.made), ...Object.keys(rec.groups).map((g) => setup.removeTheGroup(g))];
  try {
    if (kept.length) writePoolRecord(w, d.paths.poolRecord, rec);
    else if (lstatExists(d.paths.poolRecord)) rmSync(d.paths.poolRecord, { force: true });
  } catch (e) {
    missed.push(setup.removePoolRecordMissed(noControl((e as Error).message).slice(0, 80)));
  }
  return { kept };
}

export async function unlock(d: OpsDeps, c: CheckContext, tty: (argv: string[]) => number): Promise<number> {
  const now = await serviceUnlocksDisk(c);
  if (now.status !== "FAIL") {
    d.say(now.status === "OK" ? setup.unlockAlready(d.paths.service) : setup.unlockFileVaultOff);
    for (const l of footer(await stateNow(d), setup.didNothingChanged)) d.say(l);
    return 0;
  }
  // An unlock list that can't be read is never read as "can't unlock": fdesetup isn't asked.
  if ((await canUnlock(d.sys, d.paths.service)) === "unknown") {
    d.say(setup.unlockDidUnknown(UNLOCK_UNKNOWN));
    for (const l of footer(await stateNow(d), setup.unlockDidUnknown(UNLOCK_UNKNOWN), setup.unlockNextAgainRestart)) d.say(l);
    return 1;
  }
  d.say(unlockAsks(d.paths.service));
  const code = tty(["/usr/bin/fdesetup", "add", "-usertoadd", d.paths.service]);
  const after = await serviceUnlocksDisk(c);
  const done = after.status === "OK";
  const s = d.paths.service;
  const did = done ? setup.unlockDone(s) : setup.unlockStill(s, code);
  d.say(did);
  for (const l of footer(await stateNow(d), did, done ? NOTHING : setup.unlockNextAgain)) d.say(l);
  return done ? 0 : 1;
}

export const unlockAsks = (service: string) => setup.unlockAsks(service);

async function restorePlists(d: OpsDeps, kept: string): Promise<string | undefined> {
  const agent = readText(join(kept, "app/launchd", `${AGENT_LABEL}.plist`));
  if (agent !== undefined && agent !== readText(d.paths.agentPlist)) writeFileSync(d.paths.agentPlist, agent, { mode: 0o644 });
  const guard = readText(join(kept, "app/launchd", `${GUARD_LABEL}.plist`));
  if (guard === undefined || guard === readText(d.paths.guardPlist)) return undefined;
  writeFileSync(d.paths.guardPlist, guard, { mode: 0o644 });
  await d.sys.run("/bin/launchctl", ["bootout", `system/${GUARD_LABEL}`], { timeoutMs: LAUNCHCTL_MS });
  let boot = { code: -1, stdout: "", stderr: "" };
  for (let i = 0; i < 5 && boot.code !== 0; i++) {
    if (i) await d.sys.sleep(2000);
    boot = await d.sys.run("/bin/launchctl", ["bootstrap", "system", d.paths.guardPlist], { timeoutMs: LAUNCHCTL_MS });
  }
  return boot.code === 0 ? undefined : setup.undoGuardNotAgain(noControl(boot.stderr).trim().slice(0, 80) || setup.installLaunchctlExit(boot.code));
}

// It takes the box back with undo past its deadline, which is at most MAX_HOLD_MS after placing. Time used is on
// the monotonic clock, so no wall clock step rolls an update back early or holds it longer. With no count, the wall
// clock decides, capped at MAX_HOLD_MS, so the watch always ends.
export function decideWatch(w: RollbackWatch, at: { wall: number }, used: number | undefined): boolean {
  if (used === undefined) return at.wall >= Math.min(w.deadline, w.placedAt + MAX_HOLD_MS);
  return used >= Math.min(w.deadline - w.placedAt, MAX_HOLD_MS);
}

// { boot, anchor, used }. A count that doesn't read, or is out of range, starts again from the placing.
export const watchClockFile = (p: Paths) => `${rollbackWatchPaths(p).file}.clock`;
export function watchUsed(d: { paths: Paths }, w: RollbackWatch, at: { mono: number | undefined; boot: string | undefined }): number | undefined {
  if (w.placedMono === undefined || w.boot === undefined || at.mono === undefined || at.boot === undefined) return undefined;
  const file = watchClockFile(d.paths);
  const c = readStateJson<{ boot?: unknown; anchor?: unknown; used?: unknown }>(file);
  const good = !!c && isBootId(c.boot) && Number.isSafeInteger(c.anchor) && (c.anchor as number) >= 0 && Number.isSafeInteger(c.used) && (c.used as number) >= 0 && (c.used as number) <= MAX_HOLD_MS;
  const from = good ? (c as { boot: string; anchor: number; used: number }) : { boot: w.boot, anchor: w.placedMono, used: 0 };
  const used = Math.min(MAX_HOLD_MS, from.used + (from.boot === at.boot ? Math.max(0, at.mono - from.anchor) : 0));
  writeFileSync(file, JSON.stringify({ boot: at.boot, anchor: at.mono, used }), { mode: 0o644 });
  return used;
}

export async function rollbackWatch(d: OpsDeps, log: (line: string) => void): Promise<number> {
  const state = rollbackWatchState(d.paths);
  // A file it can't read never ends the watch. Only a proof it read, a good go-back, or no file at all ends it.
  if (state.kind === "unreadable") {
    const mark = `${rollbackWatchPaths(d.paths).file}.unreadable`;
    let last = 0;
    try {
      last = Number(readFileSync(mark, "utf8")) || 0;
    } catch {}
    if (d.sys.now() - last >= 60 * 60_000) {
      log(setup.logWatchUnreadable);
      writeFileSync(mark, String(d.sys.now()), { mode: 0o600 });
    }
    return 1;
  }
  const w = state.kind === "read" ? state.w : undefined;
  if (!w || w.proved === true) {
    await removeRollbackWatch(d.sys, d.paths);
    return 0;
  }
  const now = d.sys.now();
  const at = { wall: now, mono: await monoNow(d.sys), boot: await bootId(d.sys) };
  if (!decideWatch(w, at, watchUsed(d, w, at)) || (w.nextTry !== undefined && now < w.nextTry)) return 0;
  const tag = noControl(w.tag).slice(0, 24);
  const r = await withUpdateLock(
    d.paths,
    () => d.sys.now(),
    (h) => {
      // Another update or undo: the next minute tries again.
      if (h.since === undefined || now - h.since < BLOCKED_AFTER_MS) return "busy" as const;
      const blocked = setup.watchLockHeld(h.pid, new Date(h.since).toISOString().slice(0, 16).replace("T", " "));
      const fresh = readRollbackWatch(d.paths) ?? w;
      if (fresh.blocked !== blocked || now - (fresh.blockedLogAt ?? 0) >= 60 * 60_000) {
        log(setup.logWatchBlocked(tag, blocked));
        writeRollbackWatch(d.paths, { ...fresh, blocked, blockedLogAt: now });
      }
      return "busy" as const;
    },
    async () => {
      const at = readRollbackWatch(d.paths);
      const clocks = { wall: d.sys.now(), mono: await monoNow(d.sys), boot: await bootId(d.sys) };
      if (!at || at.proved === true) return "done" as const;
      if (!decideWatch(at, clocks, watchUsed(d, at, clocks))) return "wait" as const;
      if (linkTarget(d.paths.opt) !== at.to || linkTarget(d.paths.prev) !== at.back) {
        log(setup.logWatchNotRunning(tag));
        return "done" as const;
      }
      log(setup.logWatchGoesBack(tag));
      const said: string[] = [];
      const code = await undo({ ...d, say: (l) => said.push(l), ask: async () => "no" }, { yes: true, locked: true, floorFrom: join(at.back, "app") });
      for (const l of said) log(setup.logWatchSaid(noControl(l).slice(0, 300)));
      if (code === 0) return "back" as const;
      // What the guard wrote while undo ran is kept: a proof ends the watch, a later deadline stands.
      const fresh = readRollbackWatch(d.paths) ?? at;
      if (fresh.proved === true) {
        log(setup.logWatchProved(tag));
        return "done" as const;
      }
      const failures = (fresh.failures ?? 0) + 1;
      const why = noControl(said.find((l) => l.startsWith("Can't go back")) ?? said[0] ?? setup.undoStoppedWhy).slice(0, 200);
      writeRollbackWatch(d.paths, { ...fresh, failures, lastError: why, nextTry: now + retryAfterMs(failures), blocked: undefined });
      log(setup.logWatchFailed(why, retryAfterMs(failures) / 60_000));
      return "failed" as const;
    },
  );
  if (r === "busy" || r === "wait") return 0;
  if (r === "failed") return 1;
  if (r === "back") await putBack(d, log);
  // Removed last, outside the lock: launchd's bootout of this job ends this process.
  await removeRollbackWatch(d.sys, d.paths);
  return 0;
}

const BLOCKED_AFTER_MS = 30 * 60_000;

// The watcher went back for the update's child: the box's availability goes back to what it was before the update drained it.
async function putBack(d: OpsDeps, log: (line: string) => void): Promise<void> {
  const root = d.rootUid ?? 0;
  const state = rootStateOf(d.paths);
  const ctl = readControl(state.control, root);
  const named = ctl.kind === "ok" ? /^(update|rollback) (op_[0-9A-Z]{26})$/.exec(ctl.value.actor) : null;
  const b = readBefore(state, root);
  const op = b ? { id: b.op, type: b.type } : named ? { id: named[2]!, type: named[1] as "update" | "rollback" } : undefined;
  if (!op) return;
  const events = eventLog("guard", { dir: state.events, owner: root }, d.sys);
  const said = await restoreAvailability({ sys: d.sys, state, rootUid: root, events, log }, op).catch((e: Error) => update.logNotResumed(String(e?.message ?? e).slice(0, 160)));
  if (said) log(said);
}
