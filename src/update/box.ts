// The box's UpdateEnv: every effect of an update or rollback, run as root under the op child's rules (core/child.ts).
// ssh-keygen -Y verify runs as nobody with PATH only, tar never restores ownership, and the tree must match the statement.
import { chownSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { uidOf } from "../accounts.ts";
import { monotonicMs } from "../clock.ts";
import { changeControl, launchLoop, readControl, requestOf } from "../availability.ts";
import { bootId, monoNow } from "../core/boot.ts";
import { oneShotLabel, reloadThroughLaunchd } from "../core/child.ts";
import { eventLog } from "../core/events.ts";
import { readOp } from "../core/ops.ts";
import { type RootState } from "../core/paths.ts";
import { readOwnedJson, writeOwnedText } from "../core/rootfile.ts";
import { hashTree } from "../checks.ts";
import { type Config, GUARD_LABEL, type Installed, type Paths, readJson, readStateJson } from "../config.ts";
import { SUDO } from "../elevate.ts";
import { BROKER_LABEL, GUARDWATCH_LABEL, readBeat, watchPaths } from "../guardwatch.ts";
import { gitTreeSha, MAX_HOLD_MS, placeRollbackWatch, publicRelease, readRollbackWatch, removeRollbackWatch, ROLLBACK_AFTER_MS, TARBALL_LIMIT, unpackRelease, writeRollbackWatch } from "../hop.ts";
import { BROKER_ACCOUNT } from "../keys.ts";
import { type JobRecord, readJobs } from "../jobs.ts";
import { linkTarget, relink, withUpdateLock } from "../layout.ts";
import { installedCommit, readProof } from "../proof.ts";
import { undo } from "../ops.ts";
import { bare, NAMESPACE, PRINCIPAL, signerLines, SSH_KEYGEN, type Statement, signersProblem, verifyRelease, type VerifyDeps, verifySigned } from "../release.ts";
import { listOf, listProblem, REVOKES, REVOKES_MAX, takeList } from "../release/revokes.ts";
import { meet, parseSignerState, type SignerState, TRANSITION, TRANSITION_SIG, waitingOf } from "../release/signers.ts";
import { readInForce, settingsFiles } from "../settings/inforce.ts";
import { updateOf } from "../settings/update.ts";
import { kitFor } from "../vm.ts";
import { rollbackSettings } from "./narrow.ts";
import { readBefore, restoreAvailability, writeBefore } from "./before.ts";
import type { Sys } from "../sys.ts";
import { listedReleases } from "./pick.ts";
import type { BeatName } from "./prove.ts";
import { workspaceHold } from "./auto.ts";
import { type InstallRecord, keptInstalls, type Marks, readInstallRecord, readMarks, writeInstallRecord, writeMarks } from "./records.ts";
import type { Downloaded, RollbackEnv, Running } from "./run.ts";
import { update } from "../copy/index.ts";

export const updateFiles = (s: Pick<RootState, "dir">) => ({ dir: join(s.dir, "update"), marks: join(s.dir, "updates.json"), signers: join(s.dir, "signers.json") });
const API = "https://api.github.com";

export interface BoxEnvDeps {
  sys: Sys;
  p: Paths;
  cfg: Config;
  state: RootState;
  op: string;
  type: "update" | "rollback";
  actor: string;
  rootUid?: number;
  chown?: (path: string, uid: number, gid: number) => void;
  report: RollbackEnv["report"];
  log(line: string): void;
}

const nobody = (sys: Pick<Sys, "run">): VerifyDeps => ({ readable: true, run: (cmd, args, opts) => sys.run(SUDO, ["-n", "-u", "nobody", "--", "/usr/bin/env", "-i", "HOME=/var/empty", "PATH=/usr/bin:/bin", cmd, ...args], opts) });

export function runningOf(p: Paths, rootUid = 0): Running {
  const dir = linkTarget(p.opt);
  if (!dir) throw new Error(update.notAnInstallLink);
  const r = readInstallRecord(dir, rootUid);
  if (r.kind === "ok") return { version: r.value.version, dir, record: r.value };
  const tag = readStateJson<Installed>(join(dir, "installed.json"))?.tag;
  if (!tag || !/^v\d/.test(tag)) throw new Error(update.runningNoVersion);
  return { version: bare(tag), dir };
}

export function readSigners(path: string, fallback: string, rootUid = 0): SignerState {
  const r = readOwnedJson(path, { owner: rootUid, max: 64 * 1024 }, (v) => parseSignerState(v) ?? update.stateOutOfShape);
  return r.kind === "ok" ? r.value : { v: 1, pinned: fallback };
}

export function boxEnv(d: BoxEnvDeps): RollbackEnv {
  const root = d.rootUid ?? 0;
  const own = d.chown ? { chown: d.chown } : {};
  const f = updateFiles(d.state);
  mkdirSync(f.dir, { recursive: true, mode: 0o755 });
  const work = mkdtempSync(join(f.dir, `${d.op}-`));
  const repo = d.cfg.publicRepo;
  const actor = `${d.type} ${d.op}`;
  // The channel follows the release the box runs, unless the settings name one. It counts only before the swap.
  const u = updateOf(d.cfg, (() => {
    try {
      return runningOf(d.p, root).version;
    } catch {
      return undefined;
    }
  })());
  const events = eventLog("guard", { dir: d.state.events, owner: root, ...own }, d.sys);
  const ctl = { sys: d.sys, state: d.state, rootUid: root, ...own, events, log: d.log };
  let verifiedBy: string | undefined;
  let beatsBefore: Record<string, number | undefined> = {};
  const runningNow = () => runningOf(d.p, root);
  const pinFallback = () => readFileSync(join(runningNow().dir, "app/signers/allowed_signers"), "utf8");
  const signers = () => readSigners(f.signers, pinFallback(), root);
  const saveSigners = (s: SignerState) => writeOwnedText(f.signers, `${JSON.stringify(s)}\n`, { mode: 0o644, owner: root, ...own });
  const run = async (cmd: string, args: string[], limitMs = 120_000) => {
    const r = await d.sys.run(cmd, args, { timeoutMs: limitMs });
    if (r.code !== 0) throw new Error(update.toolCommandFailed(basename(cmd), r.stderr.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 100) || update.toolExit(r.code)));
    return r;
  };
  const kick = async () => {
    const uid = await uidOf(d.sys, d.p.service).catch(() => undefined);
    return uid === undefined ? update.serviceUidUnreadable : launchLoop({ sys: d.sys, paths: d.p, uid });
  };

  let swapWall = 0;
  const clock = monotonicMs;
  return {
    clock,
    sleep: (ms) => d.sys.sleep(ms),
    report: d.report,
    log: d.log,
    live: () => {
      const r = readOp({ dir: d.state.ops, owner: root }, d.op);
      return r.kind === "ok" && r.value.state === "running";
    },
    running: runningNow,
    channel: () => u.channel,
    marks: () => readMarks(f.marks, root),
    saveMarks: (m: Marks) => writeMarks(f.marks, m, { rootUid: root, ...own }),
    async list() {
      if (!repo) throw new Error(update.noPublicRepoList);
      const res = await d.sys.fetch(`${API}/repos/${repo}/releases?per_page=100`, { redirect: "error", signal: d.sys.timeout(30_000), headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "taskbox" } });
      if (!res.ok) throw new Error(update.githubAnswered2(res.status));
      const listed = listedReleases(await res.json());
      writeMarks(f.marks, { ...readMarks(f.marks, root), checkedAt: d.sys.now() }, { rootUid: root, ...own });
      return listed;
    },
    async download(version, progress): Promise<Downloaded> {
      if (!repo) throw new Error(update.noPublicRepo);
      const rel = await publicRelease(d.sys, repo, `v${version}`);
      const tarball = join(work, `taskbox-v${version}.tar.gz`);
      progress(0);
      const tarballSha256 = await rel.assetToFile(`taskbox-v${version}.tar.gz`, TARBALL_LIMIT, tarball);
      progress(lstatSync(tarball).size);
      // A revoke list that can't be read is refused at the stage.
      const revokes = await rel.asset(REVOKES, REVOKES_MAX).catch(() => undefined);
      return { statement: rel.statement, signature: rel.signature, tarball, tarballSha256, assets: {}, ...(revokes ? { revokes } : {}) };
    },
    async verify(dl, o) {
      const cur = runningNow();
      const v = await verifyRelease(nobody(d.sys), { statement: dl.statement, signature: dl.signature, pinned: signers().pinned, workRoot: f.dir, installed: { version: cur.version, ...(cur.record ? { sha256: cur.record.sha256 } : {}) }, repair: o.repair, want: o.want, ...(o.named ? {} : { channel: u.channel }), tarballSha256: dl.tarballSha256 });
      verifiedBy = v.ok ? v.signer : undefined;
      return v;
    },
    async stage(dl, s) {
      const dir = join(work, "app");
      const stop = await unpackRelease(d.sys, dl.tarball, dir);
      if (stop) return { why: stop.step === "size" ? update.stageTooLarge : stop.step === "list" ? (stop.why ? update.stageTarballWhy(stop.why) : update.stageNoList) : update.stageNoUnpack };
      let tree: string;
      try {
        tree = gitTreeSha(dir);
      } catch (e) {
        return { why: (e as Error).message.slice(0, 120) };
      }
      if (tree !== s.tree) return { why: update.stageTreeMismatch };
      const list = listOf(s, dl.revokes);
      if (typeof list === "string") {
        saveSigners(listProblem(signers(), list));
        return { why: list };
      }
      saveSigners(takeList(signers(), list, verifiedBy, d.sys.now()).state);
      // The release keys: ours, or a change ours signed (signers.ts).
      const st = signers();
      const carried = readFileSync(join(dir, "signers/allowed_signers"), "utf8");
      if (signersProblem(carried)) return { why: update.stageSignersUnread };
      const same = (a: string, b: string) => signerLines(a).sort().join("\n") === signerLines(b).sort().join("\n");
      if (!same(carried, st.pinned) && !waitingOf(st).some((p) => same(carried, p.newText))) {
        if (!existsSync(join(dir, TRANSITION)) || !existsSync(join(dir, TRANSITION_SIG))) return { why: update.stageNoTransition };
        const text = readFileSync(join(dir, TRANSITION), "utf8");
        const ok = await verifySigned(nobody(d.sys), { message: new TextEncoder().encode(text), signature: new Uint8Array(readFileSync(join(dir, TRANSITION_SIG))), pinned: st.pinned, workRoot: f.dir }).catch(() => undefined);
        if (!ok?.ok) return { why: update.stageTransitionUnsigned };
        const m = meet(st, text, s.version, { wall: d.sys.now(), mono: await monoNow(d.sys), boot: await bootId(d.sys) });
        if ("why" in m) return { why: m.why };
        saveSigners(m.state);
        if (m.said) d.report({ event: { type: "update.signers", text: update.signersWarn(m.said).slice(0, 240) } });
      }
      return { dir };
    },
    async plan(stage, s) {
      const lines = [update.planCarries(s.version, Object.keys(s.assets).length === 1 ? update.assetOne : update.assetMany(Object.keys(s.assets).length))];
      return existsSync(join(stage.dir, "src/cli.ts")) ? { lines } : { lines, problem: update.planNoCli };
    },
    async drain(o) {
      const c = readControl(d.state.control, root);
      const before = c.kind === "ok" ? c.value.availability : "active";
      if (before === "stopped" || before === "drained") return undefined;
      if (before === "active" || before === "paused") writeBefore(d.state, { v: 1, op: d.op, type: d.type, availability: before, ...(before === "paused" && c.kind === "ok" && c.value.reason ? { reason: c.value.reason } : {}) }, { rootUid: root, ...own });
      const r = await changeControl(ctl, requestOf("drain", { reason: `${d.type} ${d.op}`, ...(o.force && o.deadline ? { force: true, timeout: `${Math.max(1, Math.ceil((o.deadline - d.sys.now()) / 1000))}s` } : {}) }, actor));
      return r.ok ? undefined : r.said;
    },
    hold: () => workspaceHold(d.p.workspaces, root, d.sys.now()),
    drained() {
      const c = readControl(d.state.control, root);
      if (c.kind !== "ok") return "gone";
      if (c.value.availability === "drained" || c.value.availability === "stopped") return "drained";
      return c.value.availability === "draining" ? "draining" : "gone";
    },
    // From the record on disk, so a child started again after the swap puts the box back too.
    async resume() {
      const said = await restoreAvailability({ ...ctl, kick }, { id: d.op, type: d.type }).catch((e: Error) => update.logNotResumed(String(e?.message ?? e).slice(0, 160)));
      if (said) d.log(said);
    },
    async install(stage, s, dl) {
      const cur = runningNow();
      const dir = mkdtempSync(join(dirname(d.p.opt), `taskbox-${s.version}-`));
      for (const name of readdirSync(cur.dir)) {
        if (["app", "installed.json", "install.json"].includes(name)) continue;
        cpSync(join(cur.dir, name), join(dir, name), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      }
      renameSync(stage.dir, join(dir, "app"));
      const rec: InstallRecord = { v: 1, version: s.version, statement: new TextDecoder().decode(dl.statement), signature: new TextDecoder().decode(dl.signature), sha256: s.sha256, settingsCommit: settingsCommitOf(d), at: d.sys.now(), by: d.actor.slice(0, 120), from: cur.version, ended: "installing" };
      d.chown?.(dir, root, 0);
      await run("/usr/sbin/chown", ["-R", `${root}:0`, dir]);
      await run("/bin/chmod", ["-R", "go-w", dir]);
      await run("/bin/chmod", ["755", dir]);
      // The copy above keeps neither Softnet's setuid bit nor its folder's ACL entry for the service, so the install
      // is finished as a fresh one is (install.ts), and only then recorded: the service hashes what root hashed.
      await kitFor(d.cfg.engine).finish(
        dir,
        d.p.service,
        async (path) => {
          await run("/bin/chmod", ["4755", path]);
          const st = lstatSync(path);
          if (!st.isFile() || (st.mode & 0o7777) !== 0o4755 || st.uid !== root) throw new Error(update.installNotSetuid(path, (st.mode & 0o7777).toString(8)));
        },
        async (cmd, args) => void (await run(cmd, args)),
      );
      writeInstallRecord(dir, rec, { rootUid: root, ...own });
      const v2: Installed = { commit: s.commit, pr: s.pr, title: `taskbox ${s.version}`, mergedAt: s.mergedAt, tag: s.tag, installedAt: new Date(d.sys.now()).toISOString(), files: hashTree(dir), format: 2, release: { repo: repo ?? "", statement: rec.statement, signature: rec.signature, signer: "" } };
      writeOwnedText(join(dir, "installed.json"), `${JSON.stringify(v2)}\n`, { mode: 0o644, owner: root, ...own });
      return dir;
    },
    async placeWatch(o) {
      const now = d.sys.now();
      const [mono, boot] = [await monoNow(d.sys), await bootId(d.sys)];
      await placeRollbackWatch(d.sys, d.p, { v: 1, tag: `v${o.version}`, to: o.to, back: o.back, placedAt: now, deadline: now + ROLLBACK_AFTER_MS, ...(mono !== undefined && boot ? { placedMono: mono, boot } : {}) }, d.chown ?? chownSync);
    },
    async swap(to) {
      const cur = runningNow();
      const w = watchPaths(d.p);
      const keeperUid = await uidOf(d.sys, BROKER_ACCOUNT).catch(() => undefined);
      beatsBefore = { guard: readBeat(w.guardBeat, root)?.pid, keeper: keeperUid === undefined ? undefined : readBeat(w.brokerBeat, keeperUid)?.pid };
      swapWall = d.sys.now();
      await withUpdateLock(d.p, () => swapWall, () => { throw new Error(update.updateLockHeld); }, async () => {
        relink(d.p.prev, basename(cur.dir));
        relink(d.p.opt, basename(to));
      });
      // Past the links nothing throws: a daemon that doesn't reload is the rollback watcher's to judge.
      await reloadDaemons(d, to).catch((e: Error) => d.log(update.logReloadFailed(String(e?.message ?? e).slice(0, 160))));
    },
    async baseline() {
      return checkRows(d);
    },
    need() {
      const w = watchPaths(d.p);
      return ["guard", ...(existsSync(w.brokerPlist) ? (["keeper"] as const) : []), "loop"] as BeatName[];
    },
    testJob: () => {
      const jobs = jobsNow(d);
      return jobs.some((j) => isTestJob(j) && j.endedAt > d.sys.now() - 7 * 86_400_000);
    },
    // The box paused or drained: no job VM starts, so the proof waives the selftest and test job.
    paused() {
      const c = readControl(d.state.control, root);
      if (c.kind !== "ok" || c.value.availability === "active") return undefined;
      const b = readBefore(d.state, root);
      if ((b?.op === d.op && b.availability === "paused") || c.value.availability === "paused") return update.pausedBox;
      if (c.value.reason === actor) return update.pausedDrained;
      return update.proveBoxIs(c.value.availability === "draining" && c.value.stop ? update.proveStopping : c.value.availability);
    },
    async signals() {
      const w = watchPaths(d.p);
      const mono = await monoNow(d.sys);
      const fresh = (b: { pid: number; mono: number } | undefined, was: number | undefined) => !!b && b.pid !== was && mono !== undefined && mono >= b.mono && mono - b.mono < 120_000;
      const keeperUid = await uidOf(d.sys, BROKER_ACCOUNT).catch(() => undefined);
      const loop = readStateJson<{ slots?: Record<string, { beat?: { at?: number } }> }>(d.p.loopState);
      const loopBeat = Object.values(loop?.slots ?? {}).some((x) => Number.isSafeInteger(x?.beat?.at) && x.beat!.at! > swapWall);
      const beats = {
        guard: fresh(readBeat(w.guardBeat, root), beatsBefore.guard),
        keeper: keeperUid !== undefined && fresh(readBeat(w.brokerBeat, keeperUid), beatsBefore.keeper),
        loop: loopBeat,
      };
      const all = this.need().every((b) => beats[b]);
      let selftest: "passed" | "failed" | "running" | "none" = "none";
      if (d.cfg.linux) {
        const to = linkTarget(d.p.opt);
        const commit = to ? installedCommit(join(to, "installed.json")) : "";
        const pr = readProof(d.p.projectState);
        if (pr && pr.commit === commit && pr.at >= swapWall) selftest = pr.ok ? "passed" : "failed";
        else if (d.sys.now() - swapWall < SELFTEST_MS) {
          selftest = "running";
          extendWatch(d, d.sys.now() + 30 * 60_000);
        }
      }
      const since = jobsNow(d).filter((j) => j.endedAt > swapWall);
      const t = since.find(isTestJob);
      const testJob = t ? { conclusion: t.result === "passed" ? ("success" as const) : t.result === "cancelled" ? ("cancelled" as const) : t.result === "failed" || t.result === "box failure" ? ("failure" as const) : ("other" as const) } : undefined;
      const jobs = since.filter((j) => !isTestJob(j)).map((j) => ({ name: j.workflow ?? j.job ?? update.jobFallbackName, outcome: j.result === "passed" ? "succeeded" : j.result }));
      return { beats, ...(all ? await checkRead(d) : {}), selftest, ...(testJob ? { testJob } : {}), jobs };
    },
    // The watch file's deadline is wall time; put it on clock()'s scale.
    watchDeadline: () => {
      const w = readRollbackWatch(d.p);
      return w ? w.deadline - d.sys.now() + clock() : undefined;
    },
    async endWatch() {
      const w = readRollbackWatch(d.p);
      if (w) writeRollbackWatch(d.p, { ...w, proved: true });
      await removeRollbackWatch(d.sys, d.p);
    },
    async goBack(o) {
      // undo goes back to /opt/taskbox.prev: for a kept install that isn't it, prev moves first.
      if (linkTarget(d.p.prev) !== o.to) relink(d.p.prev, basename(o.to));
      const said: string[] = [];
      const code = await undo({ sys: d.sys, paths: d.p, uid: 0, serviceUid: await uidOf(d.sys, d.p.service).catch(() => undefined), say: (l) => said.push(l), ask: async () => "no", ...(d.rootUid !== undefined ? { rootUid: d.rootUid } : {}) }, { yes: true, selfOp: d.op, floorFrom: join(o.to, "app") });
      for (const l of said) d.log(l);
      if (code === 0) {
        await removeRollbackWatch(d.sys, d.p).catch(() => {});
        return undefined;
      }
      return (said.find((l) => l.startsWith("Can't go back")) ?? said[0] ?? update.undoStopped).slice(0, 160);
    },
    ended(dir, how, why) {
      const r = readInstallRecord(dir, root);
      if (r.kind === "ok") writeInstallRecord(dir, { ...r.value, ended: how, ...(why ? { why: why.replace(/[^\x20-\x7e]/g, " ").slice(0, 240) } : {}) }, { rootUid: root, ...own });
    },
    async rollbackSettings(record) {
      if (!record) return undefined;
      return rollbackSettings(settingsFiles(d.state.dir), record.settingsCommit, { rootUid: root, ...own, now: d.sys.now() }).catch((e: Error) => String(e?.message ?? e).slice(0, 160));
    },
    kept: () => keptBesides(d.p, root),
  };
}

export function keptBesides(p: Paths, root: number): { version: string; dir: string; record?: InstallRecord }[] {
  const cur = linkTarget(p.opt);
  const v3 = keptInstalls(dirname(p.opt), root)
    .filter((k) => k.dir !== cur)
    .map((k) => ({ version: k.record.version, dir: k.dir, record: k.record }));
  return [...v3, ...keptV2(p, cur)];
}

function keptV2(p: Paths, cur: string | undefined): { version: string; dir: string }[] {
  const prev = linkTarget(p.prev);
  if (!prev || prev === cur || existsSync(join(prev, "install.json"))) return [];
  try {
    const tag = readJson<Installed>(join(prev, "installed.json")).tag;
    return tag && /^v2\./.test(tag) ? [{ version: bare(tag), dir: prev }] : [];
  } catch {
    return [];
  }
}

export const SELFTEST_MS = 95 * 60_000;
export const isTestJob = (j: JobRecord) => typeof j.workflow === "string" && /^taskbox test job\b/.test(j.workflow);
export function jobsNow(d: BoxEnvDeps): JobRecord[] {
  try {
    const st = lstatSync(d.p.jobsFile);
    return readJobs(d.p, st.uid) ?? [];
  } catch {
    return [];
  }
}

// The new guard may move the watch's deadline later while proving waits on the selftest, up to MAX_HOLD_MS.
function extendWatch(d: BoxEnvDeps, to: number): void {
  const w = readRollbackWatch(d.p);
  if (!w || w.proved) return;
  const deadline = Math.min(Math.max(w.deadline, to), w.placedAt + MAX_HOLD_MS);
  if (deadline !== w.deadline) writeRollbackWatch(d.p, { ...w, deadline });
}

export async function checkRows(d: BoxEnvDeps): Promise<Record<string, string>> {
  return (await checkRead(d)).rows;
}

// Each row's status, and its detail, so a proof that fails names what failed as well as the row.
export async function checkRead(d: BoxEnvDeps): Promise<{ rows: Record<string, string>; details: Record<string, string> }> {
  const r = await d.sys.run(SUDO, ["-n", "-u", d.p.service, "--", join(d.p.bin, "taskbox"), "check", "--json"], { timeoutMs: 300_000 });
  for (const line of r.stdout.split("\n")) {
    try {
      const v = JSON.parse(line) as { result?: { checks?: { name?: unknown; status?: unknown; detail?: unknown }[] } };
      const rows = v?.result?.checks;
      if (!Array.isArray(rows)) continue;
      const named = rows.filter((k) => typeof k.name === "string" && typeof k.status === "string");
      return {
        rows: Object.fromEntries(named.map((k) => [k.name as string, k.status as string])),
        details: Object.fromEntries(named.filter((k) => typeof k.detail === "string" && k.detail).map((k) => [k.name as string, (k.detail as string).replace(/[^\x20-\x7e]/g, " ").slice(0, 160)])),
      };
    } catch {}
  }
  return { rows: {}, details: {} };
}

// The loop needs no reload: it exits 75 once /opt/taskbox names another install and launchd starts it again.
async function reloadDaemons(d: BoxEnvDeps, to: string): Promise<void> {
  const w = watchPaths(d.p);
  const root = d.rootUid ?? 0;
  const daemons = [
    { name: "guard", label: GUARD_LABEL, plist: d.p.guardPlist },
    { name: "guardwatch", label: GUARDWATCH_LABEL, plist: w.plist },
    { name: "broker", label: BROKER_LABEL, plist: w.brokerPlist },
  ];
  for (const x of daemons) {
    const fresh = join(to, "app/launchd", `${x.label}.plist`);
    if (!existsSync(x.plist) && x.name !== "guard") continue;
    const job = oneShotLabel(`${x.name}-update`);
    const ok = await (async () => {
      if (existsSync(fresh)) writeOwnedText(x.plist, readFileSync(fresh, "utf8"), { mode: 0o644, owner: root, ...(d.chown ? { chown: d.chown } : {}) });
      return reloadThroughLaunchd({ sys: d.sys, chown: d.chown ?? chownSync, timeoutMs: 20_000, rootUid: root }, { job, target: x.label, plist: x.plist, token: join(updateFiles(d.state).dir, `${x.name}.token`), self: join(dirname(d.p.guardPlist), `${job}.plist`), waitS: 20 });
    })().catch((e: Error) => (d.log(update.logDaemonReload(x.label, String(e?.message ?? e).slice(0, 120))), false));
    if (!ok) d.log(update.logOneShotNotTaken(x.label));
  }
}

function settingsCommitOf(d: BoxEnvDeps): string | null {
  const r = readInForce(settingsFiles(d.state.dir), d.rootUid ?? 0);
  return r.kind === "ok" ? r.value.sha : null;
}

export const cleanWork = (s: Pick<RootState, "dir">, op: string) => {
  const dir = updateFiles(s).dir;
  try {
    for (const n of readdirSync(dir)) if (n.startsWith(`${op}-`)) rmSync(join(dir, n), { recursive: true, force: true });
  } catch {}
};

export { NAMESPACE, PRINCIPAL, SSH_KEYGEN };
export type { Statement };
