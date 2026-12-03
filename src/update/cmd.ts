// taskbox update, rollback, release list and show at the box. An admin's update or rollback runs as root through sudo with a typed yes, then follows the op. Signed: handlers/update.ts.
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { BoxCtx, Outcome } from "../command.ts";
import { duration, EXIT } from "../command.ts";
import { err, typedYes } from "../cmdkit.ts";
import { argsOf } from "../core/statement.ts";
import { rootStateOf } from "../core/paths.ts";
import { loadConfig } from "../config.ts";
import { publicRelease } from "../hop.ts";
import { askGuard, followOp, onInterrupt, WATCH_MS } from "../opcmd.ts";
import { bare, describeStatement, parseStatement, verifySigned } from "../release.ts";
import { updateOf } from "../settings/update.ts";
import { keptBesides, readSigners, runningOf, updateFiles } from "./box.ts";
import { listedReleases, type Listed, offChannel, pick } from "./pick.ts";
import { frozenLine, isBad, keptInstalls, readMarks, statementOf } from "./records.ts";
import { rollbackTarget } from "./run.ts";
import { stillProving, type UpdateKind, updateArgsProblem } from "./start.ts";
import { moveUnderWay } from "../migrate/status.ts";
import { hhmm } from "../clock.ts";
import { dirname } from "node:path";
import { update } from "../copy/index.ts";

const clean = (t: string, n = 120) => t.replace(/[^\x20-\x7e]/g, " ").slice(0, n);

async function listed(c: BoxCtx): Promise<Listed[] | string> {
  const cfg = loadConfig(c.p.app, c.p.boxSettings);
  if (!cfg.publicRepo) return update.noPublicRepoList;
  try {
    const res = await c.ops.sys.fetch(`https://api.github.com/repos/${cfg.publicRepo}/releases?per_page=100`, { redirect: "error", signal: c.ops.sys.timeout(30_000), headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "taskbox" } });
    if (!res.ok) return update.cmdGithubAnswered(res.status);
    return listedReleases(await res.json());
  } catch {
    return update.cmdGithubUnreachable;
  }
}

const rootOf = (c: BoxCtx) => c.deps.rootUid ?? 0;

async function check(c: BoxCtx, args: Record<string, unknown>): Promise<Outcome> {
  const cfg = loadConfig(c.p.app, c.p.boxSettings);
  let installed: string;
  try {
    installed = runningOf(c.own, rootOf(c)).version;
  } catch (e) {
    c.say(`${clean((e as Error).message)}.`);
    return { exit: EXIT.failed, error: err("failed", (e as Error).message) };
  }
  const u = updateOf(cfg, installed);
  if (stillProving(c.own)) {
    c.say(update.checkRunsProving(installed, moveUnderWay(c.deps.root) ? update.checkUpgradeUnderWay : update.checkLastUpdateProving));
    return { exit: EXIT.ok, result: { installed, channel: u.channel, available: null, proving: true }, did: update.didNothingInstalled, next: update.nextStatusFollows };
  }
  const l = await listed(c);
  if (typeof l === "string") {
    c.say(`${l}.`);
    return { exit: EXIT.failed, error: err("unreachable", l) };
  }
  const marks = readMarks(updateFiles(rootStateOf(c.own)).marks, rootOf(c));
  const p = pick({ listed: l, installed, channel: u.channel, marks, ...(typeof args.to === "string" ? { to: args.to } : {}), ...(args.repair ? { repair: true } : {}) });
  c.say(update.checkRuns(installed, u.channel, u.auto ? update.checkSelfUpdates(u.window) : update.checkAutoOff));
  const frozen = frozenLine(marks, c.ops.sys.now());
  if (frozen) c.say(update.checkWarn(frozen));
  const next = p.kind === "take" ? p.version : null;
  c.say(p.kind === "take" ? update.checkWouldTake(p.version) : `${p.why[0]!.toUpperCase()}${p.why.slice(1)}.`);
  if (p.kind === "take" && offChannel(p.version, u.channel)) c.say(update.offChannel(p.version));
  let settingsRead: boolean | undefined;
  if (c.uid === 0 || c.uid === rootOf(c)) {
    const { settingsFiles } = await import("../settings/inforce.ts");
    const { settingsReadNow } = await import("../settings/check.ts");
    const r = await settingsReadNow(c.ops.sys, settingsFiles(rootStateOf(c.own).dir), { rootUid: rootOf(c), chown: c.chown });
    for (const l of r.lines) c.say(l);
    settingsRead = r.read;
  }
  return { exit: p.kind === "refuse" ? EXIT.failed : EXIT.ok, result: { installed, channel: u.channel, available: next, ...(settingsRead !== undefined ? { settingsRead } : {}) }, did: update.didNothingInstalled, next: next ? update.nextUpdate : update.nextNothing };
}

export async function updateRun(c: BoxCtx, kind: UpdateKind): Promise<Outcome> {
  const args = argsOf(c) as Record<string, unknown>;
  if (typeof c.args[0] === "string" && args.to === undefined) args.to = bare(c.args[0]);
  delete args.words;
  if (typeof args.to === "string") args.to = bare(args.to);
  const checking = c.opts.check === true || c.flags.dryRun !== undefined;
  delete args.check;
  delete args.dryRun;
  const bad = updateArgsProblem(kind, args);
  if (bad) {
    c.say(`${bad[0]!.toUpperCase()}${bad.slice(1)}.`);
    return { exit: EXIT.usage, error: err("usage", bad) };
  }
  if (checking && kind === "update") return check(c, args);
  const admin = c.uid === 0 || c.uid === rootOf(c);
  const name = c.env.SUDO_USER;
  const { isAdmin } = await import("../elevate.ts");
  if (!admin || !name || name === "root" || !/^[a-z_][a-z0-9_.-]{0,31}$/.test(name) || !(await isAdmin(c.ops.sys, name).catch(() => false))) {
    const line = update.needsAdmin(kind);
    c.say(line);
    return { exit: EXIT.failed, error: err("denied", line, "at-the-box") };
  }
  // The proof runs through the loop in the service's login session; without one the update refuses before its yes.
  if (kind === "update") {
    const { serviceAway, updateAwayLine } = await import("../checks.ts");
    if (await serviceAway(c.ops.sys, c.own.service)) {
      const line = updateAwayLine(c.own.service);
      for (const l of line.split("\n")) c.say(l);
      return { exit: EXIT.failed, error: err("failed", line, "at-the-box") };
    }
  }
  let installed: string;
  try {
    installed = runningOf(c.own, rootOf(c)).version;
  } catch (e) {
    c.say(`${clean((e as Error).message)}.`);
    return { exit: EXIT.failed, error: err("failed", (e as Error).message) };
  }
  if (kind === "update") {
    const l = await listed(c);
    if (typeof l === "string") {
      c.say(update.cmdUnreachableNothing(l));
      return { exit: EXIT.failed, error: err("unreachable", l) };
    }
    const cfg = loadConfig(c.p.app, c.p.boxSettings);
    const channel = updateOf(cfg, installed).channel;
    const p = pick({ listed: l, installed, channel, marks: readMarks(updateFiles(rootStateOf(c.own)).marks, rootOf(c)), ...(typeof args.to === "string" ? { to: args.to } : {}), ...(args.repair ? { repair: true } : {}) });
    if (p.kind !== "take") {
      c.say(update.cmdUnreachableNothing(`${p.why[0]!.toUpperCase()}${p.why.slice(1)}`));
      return { exit: p.kind === "refuse" ? EXIT.failed : EXIT.ok, changed: false, did: update.didNothingInstalled };
    }
    args.to = p.version;
    if (offChannel(p.version, channel)) c.say(update.offChannel(p.version));
    c.say(update.cmdWillUpdate(installed, p.version));
  } else {
    const w = moveUnderWay(c.deps.root);
    const moving = w && update.cmdRollbackDuringUpgrade(hhmm(w.deadline));
    const t = moving || stillProving(c.own) || rollbackTarget(keptBesides(c.own, rootOf(c)), installed, typeof args.to === "string" ? args.to : undefined);
    if (typeof t === "string") {
      c.say(update.cmdNoRollback(installed, `${t[0]!.toLowerCase()}${t.slice(1).replace(/\.?$/, ".")}`));
      return { exit: EXIT.failed, result: { installed, to: null }, error: err("failed", t), did: update.didNothingChanged };
    }
    c.say(update.cmdWillRollback(installed, t.version));
    if (checking) return { exit: EXIT.ok, result: { installed, to: t.version }, did: update.didNothingChanged, next: update.nextRollback };
  }
  const no = await typedYes(c, kind, "");
  if (no) return no;
  const r = await askGuard(c, "admin", kind, args);
  if (!r.ok) return r.out;
  const o = r.outcome;
  c.say(o.said);
  if (!o.ok) return { exit: o.code === "expired" || o.code === "denied" ? EXIT.denied : EXIT.failed, result: { request: r.id, ...(o.op ? { op: o.op } : {}) }, error: err(o.code ?? "failed", o.said) };
  if (!o.op || c.flags.detach !== undefined) {
    if (o.op) c.say(update.cmdItsOp(o.op));
    return { exit: EXIT.ok, changed: true, result: { request: r.id, ...(o.op ? { op: o.op } : {}) } };
  }
  const limit = typeof c.flags.timeout === "string" ? duration(c.flags.timeout)! : 0;
  c.say(update.cmdFollowing(kind, o.op));
  const interrupt = onInterrupt();
  try {
    const f = await followOp(c, o.op, { polls: limit ? Math.ceil(limit / WATCH_MS) : 0, interrupt, again: update.cmdOpShowAgain(o.op), undo: update.cmdOpCancel(o.op), done: kind === "update" ? update.doneInstalled : update.doneRolledBack });
    return { ...f, changed: true };
  } finally {
    interrupt.off();
  }
}

export async function releaseList(c: BoxCtx): Promise<Outcome> {
  const cfg = loadConfig(c.p.app, c.p.boxSettings);
  let installed: string | undefined;
  try {
    installed = runningOf(c.own, rootOf(c)).version;
  } catch {}
  const u = updateOf(cfg, installed);
  const l = await listed(c);
  if (typeof l === "string") {
    c.say(`${l}.`);
    return { exit: EXIT.ok, result: { releases: [] }, error: err("unreachable", l) };
  }
  const kept = new Set(keptInstalls(dirname(c.own.opt), rootOf(c)).map((k) => k.record.version));
  const marks = readMarks(updateFiles(rootStateOf(c.own)).marks, rootOf(c));
  const all = c.opts.all === true;
  const rows = l
    .filter((r) => all || u.channel === "beta" || !r.version.includes("-rc."))
    .map((r) => ({ version: r.version, publishedAt: new Date(r.publishedAt).toISOString(), installed: r.version === installed, kept: kept.has(r.version), bad: isBad(marks, r.version) }));
  for (const r of rows) c.say(`${r.version.padEnd(14)} ${r.publishedAt.slice(0, 10)}${r.installed ? update.listInstalled : ""}${r.kept && !r.installed ? update.listKept : ""}${r.bad ? update.listBad : ""}`);
  if (!rows.length) c.say(update.listNone(u.channel));
  return { exit: EXIT.ok, result: { channel: u.channel, releases: rows } };
}

// release show VERSION: a kept install's statement comes from its record; any other is read from the public repo and its signature checked first.
export async function releaseShow(c: BoxCtx): Promise<Outcome> {
  const version = bare(c.args[0]!);
  const k = keptInstalls(dirname(c.own.opt), rootOf(c)).find((x) => x.record.version === version);
  let text: string | undefined;
  if (k) text = k.record.statement;
  else {
    const cfg = loadConfig(c.p.app, c.p.boxSettings);
    if (!cfg.publicRepo) {
      c.say(`${update.noPublicRepoList}.`);
      return { exit: EXIT.failed, error: err("failed", update.errNoPublicRepo) };
    }
    const work = mkdtempSync(join(tmpdir(), "taskbox-show-"));
    try {
      const rel = await publicRelease(c.ops.sys, cfg.publicRepo, `v${version}`);
      let pinned: string;
      try {
        pinned = readSigners(updateFiles(rootStateOf(c.own)).signers, "", rootOf(c)).pinned || readFileSync(join(c.own.app, "signers/allowed_signers"), "utf8");
      } catch {
        pinned = "";
      }
      const v = await verifySigned({ run: (cmd, a, o) => c.ops.sys.run(cmd, a, o) }, { message: rel.statement, signature: rel.signature, pinned, workRoot: work });
      if (!v.ok) {
        c.say(update.showNotShown(version, v.why));
        return { exit: EXIT.failed, error: err("signature", v.why) };
      }
      text = new TextDecoder().decode(rel.statement);
    } catch (e) {
      c.say(update.showCantRead(version, clean((e as Error).message)));
      return { exit: EXIT.failed, error: err("not-found", (e as Error).message) };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  const s = parseStatement(text);
  if (!s) {
    c.say(update.showUnreadable(version));
    return { exit: EXIT.failed, error: err("failed", update.errUnreadableStatement) };
  }
  for (const l of describeStatement(s)) c.say(l);
  return { exit: EXIT.ok, result: { statement: s as unknown as Record<string, unknown>, kept: !!k } };
}

export { statementOf };
