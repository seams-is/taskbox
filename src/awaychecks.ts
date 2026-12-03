// Away-ready check rows, run by `taskbox check` (CHECK_EXTRA) and `taskbox check --away`, never before a VM.
// Rows that need ci or root show, for anyone else, the loop's last recorded result, and never name a user.
import { lstatSync, readFileSync } from "node:fs";
import { beatState } from "./beat.ts";
import { bootId, monoNow } from "./core/boot.ts";
import { rootStateOf } from "./core/paths.ts";
import { lapse, readPending } from "./core/pending.ts";
import { BROKER_ACCOUNT, BROKER_LABEL, keeperNeeded, beatState as beatNowOf, RESTARTS_PER_HOUR, STALE_MS, watchPaths } from "./guardwatch.ts";
import type { Check, CheckContext } from "./checks.ts";
import { awayOf, GUARD_LABEL, sourceOf } from "./config.ts";
import { sourceNext } from "./sourcefail.ts";
import { CLOCK_LIMIT_S, GitHubError, githubLine, githubState } from "./ghfail.ts";
import { GitHub } from "./github.ts";
import { Log } from "./log.ts";
import { UPDATE_FIX } from "./state.ts";
import { readLoop } from "./watch.ts";
import { hhmm } from "./clock.ts";
import { KEEPER_FIX, keeperDown } from "./keeperback.ts";
import { brokerPathsOf } from "./keys.ts";
import { status } from "./copy/index.ts";

type Row = Omit<Check, "name">;
const ok = (detail = ""): Row => ({ status: "OK", detail });
const fail = (detail: string, fix?: string): Row => ({ status: "FAIL", detail, ...(fix ? { fix } : {}) });
const skip = (detail: string): Row => ({ status: "SKIP", detail });

const ago = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 2 ? status.sinceAMinute : m < 120 ? status.sinceMinutes(m) : status.sinceHours(Math.round(m / 60));
};

// Anyone else, who can't read the key, gets the loop's last recorded runner request and its age.
// A key keeper that is gone or stopped is said first: every GitHub call goes through it, and fails as network without it.
const unanswered = (kind: string | null | undefined) => kind === "network" || kind === "timeout";
export async function githubRow(c: CheckContext, gh?: GitHub): Promise<Row> {
  const mayReadKey = c.uid === 0 || (c.serviceUid !== undefined && c.uid === c.serviceUid);
  const keeper = await keeperDown(c).catch(() => undefined);
  if (!mayReadKey) {
    const loop = readLoop(c.paths.loopState);
    const r = loop.github;
    if (keeper) return fail(keeper, KEEPER_FIX);
    if (!r) return skip(status.githubNotAsked);
    const st = githubState(r, c.sys.now());
    if (st?.word === "Failing") return fail(st.detail, unanswered(r.last) && !r.keeper ? status.githubUnansweredFix : st.next);
    if (r.failures > 0) return ok(status.githubRequestFailed(r.last, ago(c.sys.now() - r.at)));
    return ok(status.githubRequestWorked(ago(c.sys.now() - r.at)));
  }
  if (keeper) return fail(keeper, KEEPER_FIX);
  try {
    let client = gh;
    if (!client) {
      const pem = readFileSync(c.paths.key, "utf8");
      client = new GitHub(c.sys, c.cfg, pem, new Log());
    }
    const { offsetS } = await client.appCheck();
    if (offsetS !== null && Math.abs(offsetS) > CLOCK_LIMIT_S) {
      const m = Math.max(1, Math.round(Math.abs(offsetS) / 60));
      return fail(status.githubClock(m, offsetS > 0 ? status.clockFast : status.clockSlow, UPDATE_FIX));
    }
    return ok(status.githubKeyWorks(offsetS !== null ? status.githubClockWithin(Math.max(1, Math.abs(offsetS))) : ""));
  } catch (e) {
    if (!(e instanceof GitHubError)) return fail(status.githubKeyUnread);
    const line = githubLine(e.kind, e.status, e.offsetS);
    return fail(line.detail, unanswered(e.kind) ? status.githubUnansweredFix : line.next);
  }
}

export async function heartbeatRow(c: CheckContext): Promise<Row> {
  const loop = readLoop(c.paths.loopState);
  const running = Object.entries(loop.slots ?? {}).filter(([n]) => Number(n) <= (loop.slotCount ?? 1)).map(([, s]) => s);
  const beats = running.filter((s) => s.beat).length;
  if (!beats) return skip(status.noHeartbeat);
  const st = beatState(loop, c.sys.now());
  if (st) return fail(status.detailThenNext(st.detail, st.next));
  const oldest = Math.min(...running.flatMap((s) => (s.beat ? [s.beat.at] : [])));
  return ok(status.heartbeatOk(beats === 1 ? status.theLoopsBeat : status.everySlotsBeat(beats), ago(c.sys.now() - oldest)));
}

// macOS installing its own updates restarts the box to the FileVault screen. A profile's managed file wins over the box's setting.
const SU = "com.apple.SoftwareUpdate";
async function suKey(c: CheckContext, key: string): Promise<{ on: boolean; managed: boolean } | undefined> {
  for (const managed of [true, false]) {
    const dom = `/Library/${managed ? "Managed Preferences" : "Preferences"}/${SU}`;
    const r = await c.sys.run("/usr/bin/defaults", ["read", dom, key], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (r.code === 0 && /^[01]$/.test(r.stdout.trim())) return { on: r.stdout.trim() === "1", managed };
  }
  return undefined;
}
export const PROFILE_FIX = status.profileFix;
export async function macosUpdatesRow(c: CheckContext): Promise<Row> {
  const macos = await suKey(c, "AutomaticallyInstallMacOSUpdates");
  const responses = (await suKey(c, "CriticalUpdateInstall"))?.on !== false || (await suKey(c, "ConfigDataInstall"))?.on !== false;
  const plan = awayOf(c.cfg).restartPlan;
  if (macos?.on !== false && (plan === "kvm" || plan === "filevault-off")) return ok(status.macosUpdatesPlanned);
  if (macos === undefined) return fail(status.macosUpdatesNotSet(UPDATE_FIX));
  if (macos.on) return fail(macos.managed ? PROFILE_FIX : status.macosUpdatesOn(UPDATE_FIX));
  return ok(status.macosUpdatesOff(responses ? status.securityResponses : ""));
}

// Restart after power loss: pmset's autorestart. With FileVault on, it brings the box only to the unlock screen.
export async function powerRestartRow(c: CheckContext): Promise<Row> {
  const r = await c.sys.run("/usr/bin/pmset", ["-g"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const v = /^\s*autorestart\s+(\d)/m.exec(r.stdout)?.[1];
  if (r.code !== 0) return skip(status.pmsetUnread);
  if (v === undefined) return skip(status.noSuchSetting);
  if (v !== "1") return fail(status.staysOffAfterPowerCut(UPDATE_FIX));
  const plan = awayOf(c.cfg).restartPlan;
  return ok(plan === "kvm" || plan === "filevault-off" ? status.startsAfterPowerCut : status.startsAfterPowerCutToFileVault);
}

export const PLAN_STEP = status.planStep(status.settingRestartPlan);
export async function restartPlanRow(c: CheckContext): Promise<Row> {
  const plan = awayOf(c.cfg).restartPlan;
  if (!plan) return fail(status.noRestartPlan(PLAN_STEP));
  if (plan === "kvm") return ok(status.planKvm);
  if (plan === "accept") return ok(status.planAccept);
  // filevault-off: FileVault must be off, and ci must log in by itself, or a restart stops at the login window.
  const fv = await c.sys.run("/usr/bin/fdesetup", ["isactive"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (fv.stdout.trim() === "true") return fail(status.planFileVaultIsOn);
  const auto = await c.sys.run("/usr/bin/defaults", ["read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (auto.code !== 0 || auto.stdout.trim() !== c.paths.service) return fail(status.planNoAutoLogin(c.paths.service));
  return ok(status.planFileVaultOff(c.paths.service));
}

export const AWAY_ROWS: [string, (c: CheckContext) => Promise<Row>][] = [
  [status.rowGithub, (c) => githubRow(c)],
  [status.rowLoopHeartbeat, heartbeatRow],
  [status.rowMacosUpdates, macosUpdatesRow],
  [status.rowRestartAfterPowerLoss, powerRestartRow],
];


// guardwatch restarts a stalled or never-beating process up to its hourly limit; past it, someone at the box does.
const AT_BOX_UPDATE = status.atBoxUpdate;
const lowerFirst = (s: string) => `${s[0]!.toLowerCase()}${s.slice(1)}`;
async function beatRow(c: CheckContext, what: string, label: string, file: string, owner: number | undefined, plistMissing?: string): Promise<Row> {
  const w = watchPaths(c.paths);
  const s = await beatNowOf(c.sys, file, owner, w.record, label, c.rootUid ?? 0);
  if (s.gaveUp) return fail(status.beatGaveUp(what, RESTARTS_PER_HOUR, AT_BOX_UPDATE));
  if ("none" in s) return fail(status.beatNone(what, s.none, lowerFirst(AT_BOX_UPDATE)));
  if (s.age > STALE_MS) return fail(status.beatStale(what, hhmm(s.at), lowerFirst(AT_BOX_UPDATE)));
  if (plistMissing && !isFile(plistMissing)) return fail(status.beatNoGuardwatch(what, UPDATE_FIX));
  return ok(status.beatOk(what, Math.round(s.age / 1000)));
}

export const guardBeatRow = (c: CheckContext) => beatRow(c, status.theGuard, GUARD_LABEL, watchPaths(c.paths).guardBeat, c.rootUid ?? 0, watchPaths(c.paths).plist);

export async function brokerBeatRow(c: CheckContext): Promise<Row> {
  const w = watchPaths(c.paths);
  const needed = keeperNeeded(brokerPathsOf(c.paths).keys, c.paths.boxSettings, c.rootUid ?? 0);
  if (!isFile(w.brokerPlist)) return needed ? fail(status.keeperPlistGone, KEEPER_FIX) : skip(status.noKeyBroker);
  const r = await c.sys.run("/usr/bin/id", ["-u", BROKER_ACCOUNT], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (r.code !== 0 || !/^\d+$/.test(r.stdout.trim())) return fail(status.brokerNoAccount(UPDATE_FIX));
  return beatRow(c, status.theKeyBroker, BROKER_LABEL, w.brokerBeat, Number(r.stdout.trim()));
}

export async function confirmRow(c: CheckContext): Promise<Row> {
  const r = readPending(rootStateOf(c.paths).pending, c.rootUid ?? 0);
  if (r.kind === "missing") return ok(status.confirmNone);
  if (r.kind !== "ok") return skip(status.confirmUnreadable);
  const boot = await bootId(c.sys);
  const mono = await monoNow(c.sys);
  const items = lapse(r.value, { wall: c.sys.now(), mono, boot }).state.items;
  if (!items.length) return ok(status.confirmNone);
  return fail(status.confirmWaiting(items.length, items.length === 1 ? status.changeWaits : status.changesWait, items.length === 1 ? status.itLapses : status.eachLapses));
}

// tailscaled's status through its socket, which lets in root and the service account only.
type TsStatus = { BackendState?: unknown; Self?: { DNSName?: unknown }; CurrentTailnet?: { Name?: unknown }; Peer?: Record<string, { HostName?: unknown; DNSName?: unknown; Online?: unknown; Tags?: unknown }> };
async function tsStatus(c: CheckContext): Promise<TsStatus | string> {
  if (c.uid !== 0 && (c.serviceUid === undefined || c.uid !== c.serviceUid)) return status.tsStatusOnlyService;
  const r = await c.sys.run(c.paths.tailscale, [`--socket=${c.paths.tailscaleSocket}`, "status", "--json"], { timeoutMs: 15_000 }).catch(() => ({ code: 1, stdout: "" }));
  try {
    return JSON.parse(r.stdout) as TsStatus;
  } catch {
    return status.tsStatusUnread;
  }
}
const word = (v: unknown, max = 100) => (typeof v === "string" && /^[A-Za-z0-9.-]{1,253}$/.test(v) ? v.replace(/\.$/, "").slice(0, max) : undefined);

export async function tailnetRow(c: CheckContext): Promise<Row> {
  const st = await tsStatus(c);
  if (typeof st === "string") return skip(st);
  if (st.BackendState !== "Running") return skip(status.tailnetNotRunning);
  const name = word(st.Self?.DNSName);
  const tailnet = word(st.CurrentTailnet?.Name);
  const want = String(c.cfg.runnerNamePrefix ?? "").toLowerCase();
  if (!name) return fail(status.tailnetNoName(want));
  if (name.split(".")[0]!.toLowerCase() !== want) return fail(status.tailnetWrongName(name.split(".")[0]!, want, UPDATE_FIX));
  return ok(status.tailnetOk(name, tailnet ? status.inTheTailnet(tailnet) : ""));
}

// 5 is a shutdown asked for, 3 a held power button; 0 and the negative causes are a power cut or a crash. The last 30 days' unexpected ones are a warning.
export const POWER_DAYS = 30;
export function powerLosses(log: string, now: number): number[] {
  const out: number[] = [];
  for (const m of log.matchAll(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}) .*Shutdown Cause:?\s*(-?\d+)/gm)) {
    const at = Date.parse(m[1]!.replace(" ", "T").replace(/ ([+-]\d\d)(\d\d)$/, "$1:$2"));
    if (!Number.isFinite(at) || now - at > POWER_DAYS * 86_400_000 || at > now) continue;
    if (m[2] === "5" || m[2] === "3") continue;
    out.push(at);
  }
  return out;
}
export async function powerHistoryRow(c: CheckContext): Promise<Row> {
  const r = await c.sys.run("/usr/bin/pmset", ["-g", "log"], { timeoutMs: 60_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (r.code !== 0) return skip(status.powerLogUnread);
  const lost = powerLosses(r.stdout, c.sys.now());
  if (!lost.length) return ok(status.noUnexpectedShutdown(POWER_DAYS));
  const days = lost.map((t) => new Date(t).toDateString().slice(4, 10)).slice(-5);
  return { status: "WARN", detail: status.unexpectedShutdowns(lost.length, lost.length === 1 ? status.shutdown : status.shutdowns, POWER_DAYS, days.join(", ")) };
}

export async function kvmRow(c: CheckContext): Promise<Row> {
  const a = awayOf(c.cfg);
  if (a.restartPlan !== "kvm") return skip(status.kvmNotUsed);
  if (!a.kvm) return fail(status.kvmNotNamed(status.planStep(status.settingKvm)));
  const st = await tsStatus(c);
  if (typeof st === "string") return skip(st);
  const peer = Object.values(st.Peer ?? {}).find((p) => word(p.HostName)?.toLowerCase() === a.kvm!.tailnetName || word(p.DNSName)?.split(".")[0]?.toLowerCase() === a.kvm!.tailnetName);
  if (!peer) return fail(status.kvmNotInTailnet(a.kvm.tailnetName));
  if (!Array.isArray(peer.Tags) || !peer.Tags.includes(a.kvm.tag)) return fail(status.kvmNoTag(a.kvm.tailnetName, a.kvm.tag));
  if (peer.Online !== true) return fail(status.kvmOffline(a.kvm.tailnetName));
  return ok(status.kvmOk(a.kvm.tailnetName, a.kvm.tag));
}

const isFile = (p: string) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

export async function sourceRow(c: CheckContext): Promise<Row> {
  if (sourceOf(c.cfg).type === "none") return skip(status.sourceNone);
  const loop = readLoop(c.paths.loopState);
  const n = loop.sourceFailures ?? 0;
  const why = loop.sourceWhy ?? status.noReasonGiven;
  if (n >= awayOf(c.cfg).sourceFailures) return fail(status.sourceUnread(n, loop.sourceKind ? status.sourceKindIs(loop.sourceKind) : "", why, sourceNext(loop)));
  return ok(n ? status.sourceLastFailed(why) : status.sourceSawQueue);
}
