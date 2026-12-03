// `taskbox check --away`: one screen of checks before leaving the box for days. Remote may run it, as it
// runs check: no row names a user, and rows that need ci or root say what the loop last recorded.
import { BUG_ROW, isBug } from "./bug.ts";
import { confirmRow, kvmRow, powerHistoryRow, restartPlanRow, sourceRow, tailnetRow } from "./awaychecks.ts";
import { upsCheck } from "./ups.ts";
import { type Check, type CheckContext, freeGB, otherLogins, ROW_MS, ROWS_MS, type RunOpts, runChecks, screenSharingOn } from "./checks.ts";
import { rows } from "./rows/index.ts";
import { forKind, KIND_WORD, kindsOf } from "./config.ts";
import { footer, UPDATE_FIX } from "./state.ts";
import { jsonOnly } from "./help.ts";
import { checkReader, type OpsDeps, stateNow } from "./ops.ts";
import { type CheckReader, secretsOut } from "./answers.ts";
import { installedCommit, proofHolds, readProof } from "./proof.ts";
import { readPull } from "./progress.ts";
import { readLoopState } from "./watch.ts";
import { status } from "./copy/index.ts";

export const AWAY_ANSWERS = 1;
type Row = Omit<Check, "name">;
const ok = (detail = ""): Row => ({ status: "OK", detail });
const fail = (detail: string): Row => ({ status: "FAIL", detail });
const skip = (detail: string): Row => ({ status: "SKIP", detail });
const warn = (detail: string): Row => ({ status: "WARN", detail });
export const TAILSCALE_STATUS_ONLY = status.tsStatusOnlyService;
const AT_BOX = status.atBox;

async function sleepRow(c: CheckContext): Promise<Row> {
  const r = await c.sys.run("/usr/bin/pmset", ["-g"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  const v = /^\s*sleep\s+(\d+)/m.exec(r.stdout)?.[1];
  if (v === undefined) return skip(status.pmsetUnread);
  return v === "0" ? ok(status.sleepNever) : fail(status.sleepAfter(v, UPDATE_FIX));
}

export async function ethernetRow(c: CheckContext): Promise<Row> {
  const route = await c.sys.run("/sbin/route", ["-n", "get", "default"], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  const dev = /interface:\s*(\S+)/.exec(route.stdout)?.[1];
  if (!dev) return fail(status.noDefaultRoute);
  const ports = await c.sys.run("/usr/sbin/networksetup", ["-listallhardwareports"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  const port = new RegExp(`Hardware Port: (.+)\\nDevice: ${dev.replace(/[^A-Za-z0-9]/g, "")}\\n`).exec(ports.stdout)?.[1]?.trim();
  if (!port) return skip(status.networkUnnamed(dev.replace(/[^A-Za-z0-9]/g, "")));
  if (/wi-?fi|airport/i.test(port)) return fail(status.networkWifi);
  return ok(status.networkOver(port.replace(/[^\x20-\x7e]/g, "").slice(0, 40)));
}

async function screenSharingRow(c: CheckContext): Promise<Row> {
  if (!(await screenSharingOn(c.sys))) return ok(status.screenSharingOff);
  return fail(status.screenSharingOnAway(AT_BOX));
}

async function loggedInRow(c: CheckContext): Promise<Row> {
  const others = (await otherLogins(c.sys, c.paths.service).catch(() => [])).length;
  return others ? fail(status.othersLoggedIn(others, others === 1 ? status.userIs : status.usersAre, others === 1 ? status.logThem : status.logEach)) : ok(status.nobodyButService(c.paths.service));
}

type Waiting = { row: Row; waitsOnLoop: boolean };

// While a Whole the admin approved holds the box, a row waiting on a download or the Linux proof warns, never fails.
function paused(c: CheckContext, w: Waiting, what: string): Row {
  if (w.row.status !== "FAIL" || !w.waitsOnLoop) return w.row;
  const loop = readLoopState(c.paths.loopState);
  if (loop.heldKind !== "workspace" || !loop.heldFor) return w.row;
  return warn(status.heldWaits(loop.heldFor, what));
}

async function imagesRow(c: CheckContext): Promise<Row> {
  return paused(c, imagesNow(c), status.theDownload);
}

function imagesNow(c: CheckContext): Waiting {
  const waiting: string[] = [];
  let failed = false;
  for (const k of kindsOf(c.cfg)) {
    const pull = readPull(k === "linux" ? c.paths.pullLinux : c.paths.pull);
    if (pull?.state !== "ready" || (pull.ref !== undefined && pull.ref !== forKind(c.cfg, k).image)) {
      waiting.push(KIND_WORD[k]);
      if (pull?.state === "failed") failed = true;
    }
  }
  if (!waiting.length) return { row: ok(status.imagesOk), waitsOnLoop: false };
  return { row: fail(status.imagesMissing(waiting.join(" and "), waiting.length === 1 ? status.imageIsnt : status.imagesArent, waiting.length === 1 ? status.itsDownload : status.theirDownloads)), waitsOnLoop: !failed };
}

async function proofRow(c: CheckContext): Promise<Row> {
  return paused(c, proofNow(c), status.theLinuxProof);
}

function proofNow(c: CheckContext): Waiting {
  if (!kindsOf(c.cfg).includes("linux")) return { row: skip(status.noLinuxVms), waitsOnLoop: false };
  const passed = { row: ok(status.proofPassed), waitsOnLoop: false };
  const asService = c.uid === 0 || c.uid === c.serviceUid;
  if (asService) {
    const p = readProof(c.paths.projectState);
    if (proofHolds(p, forKind(c.cfg, "linux").image, installedCommit(c.paths.installed))) return passed;
    if (p && !p.ok && p.image === forKind(c.cfg, "linux").image) return { row: fail(status.proofFailed(BUG_ROW)), waitsOnLoop: false };
    return { row: fail(status.proofNotYet), waitsOnLoop: true };
  }
  const line = readLoopState(c.paths.loopState).linuxProof;
  if (line?.startsWith("passed: ")) return passed;
  return { row: fail(status.proofNotYetLoop), waitsOnLoop: !line?.startsWith("FAIL") };
}

async function roomRow(c: CheckContext): Promise<Row> {
  const free = await freeGB(c.sys);
  if (free === undefined) return skip(status.awayFreeDiskUnread);
  const biggest = Math.max(0, ...kindsOf(c.cfg).map((k) => forKind(c.cfg, k).imageGB ?? 0));
  const need = c.cfg.minFreeDiskGB + biggest;
  return free >= need ? ok(status.roomOk(free, need)) : fail(status.roomShort(free, need, c.paths.service));
}

async function tailscaleKeyRow(c: CheckContext): Promise<Row> {
  // tailscaled's socket lets in root and the service account only (tssocket.ts).
  if (c.uid !== 0 && (c.serviceUid === undefined || c.uid !== c.serviceUid)) return skip(TAILSCALE_STATUS_ONLY);
  const r = await c.sys.run(c.paths.tailscale, [`--socket=${c.paths.tailscaleSocket}`, "status", "--json"], { timeoutMs: 15_000 }).catch(() => ({ code: 1, stdout: "" }));
  let expiry: unknown;
  let backend: unknown;
  try {
    const st = JSON.parse(r.stdout) as { BackendState?: unknown; Self?: { KeyExpiry?: unknown } };
    expiry = st.Self?.KeyExpiry;
    backend = st.BackendState;
  } catch {
    return skip(status.tsStatusUnread);
  }
  if (backend !== "Running") return skip(status.tsKeyNotRunning(typeof backend === "string" && /^[A-Za-z]{1,20}$/.test(backend) ? backend : status.stateNotKnown));
  const t = typeof expiry === "string" ? Date.parse(expiry) : NaN;
  if (!Number.isFinite(t)) return ok(status.tsKeyNoExpiry);
  const days = Math.floor((t - c.sys.now()) / 86_400_000);
  return days < 30 ? fail(status.tsKeyExpiresSoon(Math.max(0, days))) : ok(status.tsKeyExpires(days));
}

export const AWAY_ONLY: [string, (c: CheckContext) => Promise<Row>][] = [
  [status.rowRestartPlan, restartPlanRow],
  [status.rowUps, upsCheck],
  [status.rowKvm, kvmRow],
  [status.rowPowerLosses, powerHistoryRow],
  [status.rowSleep, sleepRow],
  [status.rowNetwork, ethernetRow],
  [status.rowScreenSharing, screenSharingRow],
  [status.rowLoggedIn, loggedInRow],
  [status.rowImages, imagesRow],
  [status.rowLinuxProof, proofRow],
  [status.rowRoomForDownload, roomRow],
  [status.rowTailscaleKey, tailscaleKeyRow],
  [status.rowTailnetName, tailnetRow],
  [status.rowWaitingForConfirm, confirmRow],
  [status.rowJobSource, sourceRow],
];

export async function awayChecks(c: CheckContext, o: RunOpts = { rowMs: ROW_MS, totalMs: ROWS_MS }): Promise<Check[]> {
  return withGuard(await runChecks(rows("away", c), c, o));
}
export function withGuard(rows: Check[]): Check[] {
  const guard = rows.find((k) => k.name === status.rowScreenSharingGuard);
  return rows.map((k) => (k.name === status.rowScreenSharing && k.status === "FAIL" && guard?.status === "OK" ? { ...k, status: "OK", detail: status.screenSharingGuarded } : k));
}

export const waits = (k: Check) => k.status === "FAIL" && (/Nothing to do|Waits by itself/.test(`${k.detail} ${k.fix ?? ""}`) || isBug(k.detail));
export function verdict(checks: Check[]): string {
  const todo = checks.filter((k) => k.status === "FAIL" && !waits(k)).length;
  const wait = checks.filter(waits).map((k) => k.name);
  const warned = checks.filter((k) => k.status === "WARN").map((k) => k.name);
  const waitLine = wait.length ? status.waitFor(wait.join(", ")) : "";
  const warnLine = warned.length ? ` ${status.worthALook(warned.join(", "))}` : "";
  if (todo) return `${status.thingsToDo(todo, todo === 1 ? status.thing : status.things)}${waitLine ? ` ${waitLine}` : ""}${warnLine}`;
  return (wait.length ? status.readyOnceFinished(wait.join(", ")) : status.readyToLeave) + warnLine;
}

// Who reads what is answers.ts checkAnswer's rule.
export function awayAnswer(checks: Check[], reader: CheckReader | boolean, serviceHome = "") {
  const r: CheckReader = reader === true ? "all" : reader === false ? "names" : reader;
  const t = (v: string) => (r === "agent" ? secretsOut(v, serviceHome) : v);
  return { answers: AWAY_ANSWERS, kind: "away", ready: !checks.some((k) => k.status === "FAIL"), checks: checks.map((k) => ({ name: k.name, status: k.status, ...(r !== "names" ? { detail: t(k.detail), ...(k.fix ? { fix: t(k.fix) } : {}) } : {}) })) };
}

export async function away(c: CheckContext, d: OpsDeps, json = false): Promise<number> {
  const checks = await awayChecks(c, { rowMs: ROW_MS, totalMs: ROWS_MS, ...(json ? {} : { onSlow: (n: string) => d.say(status.checkingRow(n)) }) });
  const failed = checks.filter((k) => k.status === "FAIL");
  if (json) {
    d.say(JSON.stringify(awayAnswer(checks, await checkReader(c, d), d.paths.serviceHome)));
    return failed.length ? 1 : 0;
  }
  for (const k of checks) {
    d.say(status.checkRow(k.status.padEnd(4), k.name, k.detail ? status.checkDetail(k.detail) : ""));
    if (k.fix && k.status === "FAIL") d.say(status.checkFix(k.fix));
  }
  d.say("");
  d.say(verdict(checks));
  const s = await stateNow(d);
  const first = failed.find((k) => !waits(k)) ?? failed[0];
  if (first) d.say(status.awayFixFirst(first.name, first.detail));
  for (const l of footer(s, status.awayRan(checks.length), first ? jsonOnly(status.awayFixAbove(first.name)) : undefined)) d.say(l);
  return failed.length ? 1 : 0;
}
