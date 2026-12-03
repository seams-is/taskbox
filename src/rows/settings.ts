// The settings repo's rows: "Settings", "Box overlay" and "Settings repo rules" (whether the default branch takes direct pushes).
import { type Asker, askerFor, brokerHere } from "../broker.ts";
import type { Check, CheckContext } from "../checks.ts";
import type { Row, RowFn } from "../core/rows.ts";
import { rootStateOf } from "../core/paths.ts";
import { brokerPathsOf } from "../keys.ts";
import { readInForce, readState, type SettingsFiles, settingsFiles } from "../settings/inforce.ts";
import { KEEPER_FIX, keeperDown } from "../keeperback.ts";
import { settings as settingsText } from "../copy/index.ts";

type Out = Omit<Check, "name">;
export const STALE_READ_MS = 3 * 60 * 60_000;
const filesOf = (c: CheckContext): SettingsFiles => settingsFiles(rootStateOf(c.paths).dir);
const short = (sha: string) => sha.slice(0, 12);
export const readsRepo = (c: CheckContext) => !!c?.paths && (readState(filesOf(c), c.rootUid ?? 0).kind !== "missing" || readInForce(filesOf(c), c.rootUid ?? 0).kind !== "missing");

export async function settingsRow(c: CheckContext): Promise<Out> {
  const f = filesOf(c);
  const root = c.rootUid ?? 0;
  const st = readState(f, root);
  const inf = readInForce(f, root);
  if (st.kind === "bad") return { status: "FAIL", detail: settingsText.settingsOpUnreadable(st.why), fix: settingsText.settingsFixUpdate };
  if (inf.kind === "bad") return { status: "FAIL", detail: settingsText.settingsInForceUnreadable(inf.why), fix: settingsText.settingsFixUpdate };
  const s = st.kind === "ok" ? st.value : { v: 1 as const };
  const now = inf.kind === "ok" ? settingsText.settingsRowCommit(short(inf.value.sha), s.repo ? settingsText.settingsCommitOfRepo(s.repo) : "") : settingsText.settingsRowNoCommit;
  if (s.problem?.sha) return { status: "FAIL", detail: settingsText.settingsRowNotUsed(short(s.problem.sha), s.problem.why, now[0]!.toUpperCase(), now.slice(1)), fix: settingsText.settingsFixPr };
  // The repo is read through the GitHub key keeper: with it gone or stopped, its fix comes first.
  if (s.problem) {
    const keeper = await keeperDown(c).catch(() => undefined);
    return { status: "FAIL", detail: settingsText.settingsRowProblem(keeper ?? s.problem.why, now[0]!.toUpperCase(), now.slice(1)), fix: keeper ? KEEPER_FIX : settingsText.settingsFixRead };
  }
  if (s.waiting) {
    const n = s.waiting.changes.length;
    const next = s.waiting.phase === "needs-confirm" ? settingsText.settingsRowNextConfirm : settingsText.settingsRowNextApply(s.waiting.sha);
    return { status: "WARN", detail: settingsText.settingsRowWaits(short(s.waiting.sha), n, n === 1 ? "" : "s", s.waiting.changes.map((x) => x.path).join(", "), next).slice(0, 300) };
  }
  if (inf.kind !== "ok") return { status: "SKIP", detail: settingsText.settingsRowNoneRead };
  if (s.head && c.sys.now() - s.head.readAt > STALE_READ_MS) return { status: "WARN", detail: settingsText.settingsRowStale(now, Math.floor((c.sys.now() - s.head.readAt) / 3_600_000)) };
  if (inf.value.unknown.length) return { status: "WARN", detail: settingsText.settingsRowUnknownKeys(now, inf.value.unknown.join(", ")).slice(0, 300) };
  return { status: "OK", detail: now };
}

export async function overlayRow(c: CheckContext): Promise<Out> {
  const inf = readInForce(filesOf(c), c.rootUid ?? 0);
  if (inf.kind !== "ok") return { status: "SKIP", detail: settingsText.settingsRowNoCommit };
  const v = inf.value;
  const passed = v.overlayIgnored.length ? settingsText.overlayPassedOver(v.overlayIgnored.join(", ")) : undefined;
  if (v.overlayProblem) return { status: "FAIL", detail: settingsText.overlaySetAside(v.overlayProblem, passed ? settingsText.overlayPassedFirst(passed[0]!.toUpperCase(), passed.slice(1)) : "").slice(0, 300) };
  if (passed) return { status: "WARN", detail: passed.slice(0, 300) };
  return { status: "OK", detail: v.overlayKeys.length ? settingsText.overlaySets(v.overlayKeys.join(", ")) : settingsText.overlayNone };
}

// The ruleset read is the guard's ask, so only root sees this row.
export async function rulesRow(c: CheckContext, ask?: Asker): Promise<Out> {
  const s = readState(filesOf(c), c.rootUid ?? 0);
  const repo = s.kind === "ok" ? s.value.repo : undefined;
  if (!repo) return { status: "SKIP", detail: settingsText.repoNone };
  const a = ask ?? (brokerHere(brokerPathsOf(c.paths).guardSocket) ? askerFor(brokerPathsOf(c.paths).guardSocket) : undefined);
  if (!a) return { status: "SKIP", detail: settingsText.repoKeeperUnreachable };
  const r = await a({ ask: "settings-rules", repo });
  if (!r.ok) return { status: "SKIP", detail: settingsText.repoRulesUnknown(r.why) };
  const x = r as { known?: boolean; pullRequest?: boolean };
  const page = `https://github.com/${repo}/settings/rules`;
  if (!x.known) return { status: "SKIP", detail: settingsText.repoRulesCantRead(page) };
  if (x.pullRequest) return { status: "OK", detail: settingsText.repoRulesPullOnly(repo) };
  return { status: "WARN", detail: settingsText.repoRulesPushes(page) };
}

export async function adminSshRow(c: CheckContext): Promise<Out> {
  const { openWindow, windowLine } = await import("../settings/adminssh.ts");
  const v = c.cfg.adminSsh;
  if (!v) return { status: "SKIP", detail: settingsText.adminSshNone };
  if (openWindow(v, c.sys.now())) return { status: "WARN", detail: settingsText.adminSshWindow(windowLine(v)) };
  if (c.uid !== 0 && (c.serviceUid === undefined || c.uid !== c.serviceUid)) return { status: "SKIP", detail: settingsText.adminSshEndedRoot(v.user, v.until) };
  const { liveSshUsers } = await import("./accounts.ts");
  const r = await c.sys.run(c.paths.tailscale, [`--socket=${c.paths.tailscaleSocket}`, "debug", "netmap"], { timeoutMs: 10_000 }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  let netmap: unknown;
  try {
    netmap = r.code === 0 ? JSON.parse(r.stdout) : undefined;
  } catch {}
  const live = liveSshUsers(netmap);
  if (!live) return { status: "SKIP", detail: settingsText.adminSshEndedCantSee(v.user, v.until) };
  if (live.has(v.user)) return { status: "FAIL", detail: settingsText.adminSshEndedStillIn(v.user, v.until) };
  return { status: "OK", detail: settingsText.adminSshEndedGone(v.user, v.until) };
}

export const SETTINGS_ROWS: Row[] = [
  { name: settingsText.adminSshRow, fn: adminSshRow as RowFn, order: 2067, in: ["check", "away"], when: (c) => !!c?.cfg?.adminSsh },
  { name: settingsText.settingsRowName, fn: settingsRow as RowFn, order: 8200, in: ["check"], when: readsRepo },
  { name: settingsText.overlayRow, fn: overlayRow as RowFn, order: 8210, in: ["check"], when: readsRepo },
  { name: settingsText.repoRulesRow, fn: rulesRow as RowFn, order: 8220, in: ["check"], when: readsRepo },
];
