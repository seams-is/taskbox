// Runs beside the pf tick, which never waits for it. It and the request handlers change the state only
// through write.ts's lock, and every step re-checks the state it is given.
import { randomBytes } from "node:crypto";
import { chownSync, lstatSync, mkdirSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAgentRole, readRecord, uidOf } from "../accounts.ts";
import { type Budget, budgetOf, type Config, type Paths, sizeOf } from "../config.ts";
import type { EventLog } from "../core/events.ts";
import { begin, end as endOp, listOps, type Op, toPhase, writeOp } from "../core/ops.ts";
import { rootStateOf } from "../core/paths.ts";
import { heldSlotsEmpty } from "../held.ts";
import { keepScreens } from "./screenkey.ts";
import { readOwnedJson } from "../loopwatch.ts";
import { readLogicalCpus, readMemory } from "../memory.ts";
import { opType } from "../optypes/index.ts";
import { readPoolRecord } from "../pin.ts";
import type { Sys } from "../sys.ts";
import { loopFrom, runningJobs, type SlotView } from "../watch.ts";
import { type PoolAccount, poolAccounts, workspacesOn } from "./box.ts";
import { anchorsInOrder, bootOut, bridgesAbove, BRIDGES, fenceExpected, fenceMatches, fenceRules, killAllAs, killVMs, lanAddresses, ownPrefixes, PFCTL, PGREP, PREFIX_MAX, removeCrontab, SCREEN_SHARING_ANCHOR, stopAll, vmsOf, WS_ANCHOR } from "./fence.ts";
import { deleteMoved, type HandoverDeps, launchAgentsPlaceholder, moveAside } from "./handover.ts";
import { trustWaiting } from "../trust.ts";
import { assign, boxPause, cleared, emptyState, ended, failed, held, NOTE_MAX, onBoot, OPEN, parseBoot, ready, type Rules, seen, start, type Step, tick, whyNotStart, type Workspace, type WsNotes, type WsState } from "./model.ts";
import { flowsTick } from "./flows.ts";
import { type ProbeDeps, proveFence, realListen } from "./probe.ts";
import { clearAsked } from "./signedclear.ts";
import { readStateFile } from "./read.ts";
import { rulesOf } from "./rules.ts";
import { failMode, type StateRead } from "./store.ts";
import { change, current, moveBadState } from "./write.ts";

export { readStateFile };
export { writeStateFile, writeWithNotes, moveBadState } from "./write.ts";

export const BEAT_MS = 60_000;
export const PROOF_RETRY_MS = 60_000;
// One hiccup never kills a workspace. A fence known to be wrong kills at once.
export const FENCE_TRIES = 3;
export const DISK_TRIES = 2;
export const BOOT_TRIES = 2;

export interface WsDeps {
  sys: Sys;
  cfg: Config;
  p: Paths;
  rootUid?: number;
  chown?: (path: string, uid: number, gid: number) => void;
  probe?: ProbeDeps;
  freeBytes?: () => number | undefined;
  budget?: () => Promise<Budget>;
  events?: EventLog;
  usersDir?: string;
}

export interface WsMemory {
  cleared: Set<number>;
  proofTriedAt: Map<string, number>;
  fenceUnsure: number;
  diskUnread: number;
  bootUnread: number;
  lastBoot: string | undefined;
  deleting: Map<string, Promise<void>>;
}
export const newWsMemory = (): WsMemory => ({ cleared: new Set(), proofTriedAt: new Map(), fenceUnsure: 0, diskUnread: 0, bootUnread: 0, lastBoot: undefined, deleting: new Map() });

export interface PassReport {
  did: string[];
  problems: string[];
}

export async function agentUid(d: Pick<WsDeps, "sys" | "cfg" | "p" | "rootUid">): Promise<number | undefined> {
  const name = d.cfg.accounts.agent;
  if (name === undefined) return undefined;
  try {
    const st = lstatSync(d.p.accountsRecord);
    if (!st.isFile() || st.uid !== (d.rootUid ?? 0) || (st.mode & 0o022) !== 0) return undefined;
  } catch {
    return undefined;
  }
  const m = readRecord(d.p.accountsRecord).made[name];
  if (!m || !isAgentRole(m.role)) return undefined;
  return (await uidOf(d.sys, name).catch(() => undefined)) === m.uid ? m.uid : undefined;
}

function statfsFree(path: string): number | undefined {
  try {
    const st = statfsSync(path);
    const n = Number(st.bavail) * Number(st.bsize);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

export type FenceRead = { ok: boolean; known: boolean; why: string };

// The anchor must come before the Screen Sharing anchor. An interfaces read that fails changes nothing in pf.
export async function keepAnchor(sys: Sys, uids: readonly number[], on: boolean): Promise<FenceRead> {
  const sure = (ok: boolean, why: string): FenceRead => ({ ok, known: true, why });
  const unsure = (why: string): FenceRead => ({ ok: false, known: false, why });
  let prefixes: string[] = [];
  let above: string[] = [];
  if (uids.length || on) {
    const ifc = await sys.run("/sbin/ifconfig", [], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
    if (ifc.code !== 0) return unsure("the box's interfaces couldn't be read, so the workspaces' pf rules weren't checked");
    prefixes = ownPrefixes(ifc.stdout);
    above = bridgesAbove(ifc.stdout);
  }
  const input = { uids, prefixes: prefixes.slice(0, PREFIX_MAX), on };
  const want = fenceExpected(input);
  const shown = await sys.run(PFCTL, ["-a", WS_ANCHOR, "-s", "rules"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (shown.code !== 0) return unsure("pf's workspaces rules couldn't be read");
  if (!fenceMatches(shown.stdout, want)) {
    // -o none: pf's optimizer would merge the ranges into tables and reorder the rules, so the
    // read-back would never match and the anchor would load on every pass.
    const load = await sys.run(PFCTL, ["-o", "none", "-a", WS_ANCHOR, "-f", "-"], { stdin: fenceRules(input), timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (load.code !== 0) return sure(false, "the workspaces' pf rules didn't load");
    const again = await sys.run(PFCTL, ["-a", WS_ANCHOR, "-s", "rules"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
    if (again.code !== 0) return unsure("pf's workspaces rules couldn't be read back");
    if (!fenceMatches(again.stdout, want)) return sure(false, "the workspaces' pf rules read back differently from the ones loaded");
  }
  if (!uids.length) return sure(true, "no pool account to fence");
  if (above.length) return sure(false, `${above.join(", ")} ${above.length === 1 ? "is" : "are"} above ${BRIDGES.at(-1)}, so the fence's bridge rules don't cover ${above.length === 1 ? "it" : "them"}`);
  if (prefixes.length > PREFIX_MAX) return sure(false, `the box has ${prefixes.length} prefixes of its own, more than the ${PREFIX_MAX} the fence holds`);
  const info = await sys.run(PFCTL, ["-s", "info"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (info.code !== 0) return unsure("pf's status couldn't be read");
  if (!/^Status:\s*Enabled/m.test(info.stdout)) return sure(false, "pf is off, so the workspaces' rules do nothing");
  const anchors = await sys.run(PFCTL, ["-a", "com.apple", "-s", "Anchors"], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (anchors.code !== 0) return unsure("pf's anchors couldn't be listed");
  if (!anchorsInOrder(anchors.stdout, WS_ANCHOR, SCREEN_SHARING_ANCHOR)) return sure(false, "pf doesn't list the workspaces' anchor before the Screen Sharing anchor");
  return sure(true, `pf fences ${uids.length === 1 ? "the pool account" : `${uids.length} pool accounts`} from the LAN, the tailnet and the box's service ports, read back as loaded`);
}

// Its launchd domains go first, so nothing restarts it, then kill -9 -1 as the account, then STOP and
// KILL rounds as a backstop.
async function closeAccount(d: WsDeps, mem: WsMemory, a: PoolAccount, r: PassReport): Promise<boolean> {
  const found = (await d.sys.run(PGREP, ["-U", String(a.uid)], { timeoutMs: 5_000 }).catch(() => ({ code: 2 }))).code !== 1;
  const clear = found || !mem.cleared.has(a.uid);
  if (clear) await bootOut(d.sys, a.uid);
  let left = false;
  if (found) {
    await killAllAs(d.sys, a.name);
    left = (await stopAll(d.sys, a.uid)) === "left";
    if (left) r.problems.push(`${a.name}'s processes didn't all stop`);
    else r.did.push(`stopped ${a.name}'s processes`);
  }
  if (clear) {
    await removeCrontab(d.sys, a.name);
    mem.cleared.add(a.uid);
  }
  await killVMs(d.sys, a.uid);
  return !left;
}

function loopVMs(loop: ReturnType<typeof loopFrom>): { kind: string; size?: string }[] {
  const slots: SlotView[] = loop.slots ? Object.values(loop.slots) : [loop];
  return slots.filter((x) => x.vmKind === "macos" || x.vmKind === "linux").map((x) => ({ kind: x.vmKind!, ...((x.size ?? x.vmSize) ? { size: x.size ?? x.vmSize } : {}) }));
}

function jobsText(d: WsDeps, loop: ReturnType<typeof loopFrom>, now: number): string | undefined {
  const jobs = runningJobs(loop)
    .slice(0, 6)
    .map((j) => {
      const name = (j.job ?? "a job").replace(/[^\x20-\x7e]/g, "").slice(0, 60) || "a job";
      const left = typeof j.slotAt === "number" ? Math.max(1, Math.round(Math.max(0, j.slotAt + d.cfg.jobTimeoutMinutes * 60_000 - now) / 60_000)) : undefined;
      return left === undefined ? name : `${name} (at most ${left} m)`;
    });
  return jobs.length ? `waiting for ${jobs.join(", ")}` : undefined;
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;

// The loop's state file and pgrep's VM count must agree: a VM the loop doesn't list keeps every workspace starting.
export async function roomWhy(d: WsDeps, s: WsState, w: Workspace, budget: Budget, now: number): Promise<string | undefined> {
  const service = await uidOf(d.sys, d.p.service).catch(() => undefined);
  if (service === undefined) return "the service account's user ID can't be read";
  const raw = readOwnedJson(d.p.loopState, service);
  const loop = loopFrom(raw);
  const listed = loopVMs(loop);
  const vms = await vmsOf(d.sys, service);
  const jobs = jobsText(d, loop, now);
  if (vms > listed.length) return jobs ?? "a VM the loop doesn't list is still running";
  if (w.size === "whole" || budget.memoryMB === undefined) {
    if (vms > 0 || listed.length > 0) return jobs ?? "the last VM to stop";
    if (w.size === "whole" && raw !== undefined) {
      const n = typeof (raw as { slotCount?: unknown }).slotCount === "number" ? ((raw as { slotCount: number }).slotCount) : 1;
      if (!heldSlotsEmpty(loopSlots(raw), n)) return "the loop to say every slot is empty";
    }
    return undefined;
  }
  const used = listed.reduce((n, v) => n + sizeOf(d.cfg, v.kind as "macos" | "linux", v.size).vmMemoryMB, 0);
  const h = held(s).memoryMB;
  if (used + h > budget.memoryMB) return `${jobs ?? "CI's VMs to stop"}: they use ${gb(used)}, and the box's ${gb(budget.memoryMB)} holds ${gb(h)} for workspaces`;
  return undefined;
}

function loopSlots(raw: unknown): { slots?: Record<string, { heldEmpty?: unknown }>; slotCount?: number } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const v = raw as Record<string, unknown>;
  const slots: Record<string, { heldEmpty?: unknown }> = {};
  if (v.slots && typeof v.slots === "object" && !Array.isArray(v.slots)) {
    for (const [k, x] of Object.entries(v.slots as Record<string, unknown>)) if (/^[1-9]$/.test(k) && x && typeof x === "object") slots[k] = { heldEmpty: (x as Record<string, unknown>).heldEmpty };
  }
  return { slots, ...(Number.isInteger(v.slotCount) && (v.slotCount as number) >= 1 && (v.slotCount as number) <= 9 ? { slotCount: v.slotCount as number } : {}) };
}

export function realProbe(d: WsDeps): ProbeDeps {
  return {
    listen: realListen,
    // env -i HOME=/var/empty, from /, with taskbox's own bunfig: nothing in the account's home runs.
    // The token goes on stdin, so another account can't read it from ps and send it first.
    runAs: async (user, args) =>
      (await d.sys.run("/usr/bin/sudo", ["-n", "-u", user, "--", "/usr/bin/env", "-i", "HOME=/var/empty", "PATH=/usr/bin:/bin", d.p.bun, "--no-install", "--no-env-file", "--cwd=/", `--config=${join(d.p.app, "bunfig.run.toml")}`, join(d.p.app, "src/workspace/probe.ts"), ...args.slice(0, 3), "-"], { timeoutMs: 15_000, stdin: `${args[3] ?? ""}\n` }).catch(() => ({ code: 1 }))).code,
    token: () => randomBytes(16).toString("hex"),
  };
}

async function budgetNow(d: WsDeps): Promise<Budget> {
  if (d.budget) return d.budget();
  const m = await readMemory(d.sys).catch(() => ({ totalGB: undefined }));
  return budgetOf(d.cfg, m.totalGB, await readLogicalCpus(d.sys).catch(() => undefined));
}

const handoverDeps = (d: WsDeps, now: number): HandoverDeps => ({ sys: d.sys, usersDir: d.usersDir ?? "/Users", rootUid: d.rootUid ?? 0, chown: d.chown ?? chownSync, now: () => now });

export const RESET_AGENT = "taskbox";
export function afterReset(s: WsState, pool: readonly string[], now: number): WsState {
  const accounts = Object.fromEntries(pool.slice(0, 8).map((u) => [u, { agent: RESET_AGENT, usedAt: 1 }]));
  return { ...s, accounts: { ...accounts, ...s.accounts }, nameSeq: Math.max(s.nameSeq, Math.floor((now - Date.UTC(2020, 0, 1)) / 60_000)) };
}

export const OWN_BUSY_CPU = 10;
export async function ownActivity(sys: WsDeps["sys"], user: string): Promise<string | undefined> {
  const n = await sys.run("/usr/sbin/netstat", ["-an", "-p", "tcp"], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  if (n.code === 0 && n.stdout.split("\n").some((l) => /\.5900\s+\S+\s+ESTABLISHED/.test(l))) return "Screen Sharing connected";
  const p = await sys.run("/bin/ps", ["-U", user, "-o", "%cpu="], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  const cpu = p.stdout.split("\n").reduce((t, l) => t + (Number(l.trim()) || 0), 0);
  return cpu >= OWN_BUSY_CPU ? `busy, ${Math.round(cpu)}% CPU` : undefined;
}

export async function workspacePass(d: WsDeps, mem: WsMemory): Promise<PassReport> {
  const { sys, cfg, p } = d;
  const root = d.rootUid ?? 0;
  const r: PassReport = { did: [], problems: [] };
  const now = sys.now();
  const wd = { rootUid: root, ...(d.chown ? { chown: d.chown } : {}) };
  const tell = (steps: readonly Step[]) => {
    for (const s of steps) {
      r.did.push(s.text);
      try {
        d.events?.write({ type: `workspace.${s.type}`, subject: s.name, actor: "taskbox", text: s.text });
      } catch {}
    }
  };
  const apply = async (fn: (s: WsState) => { state: WsState; steps: Step[] }): Promise<WsState | undefined> => {
    let steps: Step[] = [];
    const c = await change(wd, p.workspaces, (s) => {
      const o = fn(s);
      steps = o.steps;
      return { state: o.state, value: undefined };
    });
    if (!c.ok) {
      r.problems.push(c.why);
      return undefined;
    }
    if (c.unsaved) r.problems.push(c.unsaved);
    tell(steps);
    return c.state;
  };

  const pool = await poolAccounts(d);
  const on = workspacesOn(d, pool.sure ? pool.list.map((a) => a.name) : undefined);
  const uids = pool.list.map((a) => a.uid);
  const closeAll = async () => {
    for (const a of pool.list) await closeAccount(d, mem, a, r);
  };
  const bootRun = await sys.run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  // A boot stamp read that fails once uses the last good one: only two in a row pause what is open.
  const read0 = bootRun.code === 0 ? parseBoot(bootRun.stdout) : undefined;
  mem.bootUnread = read0 === undefined ? mem.bootUnread + 1 : 0;
  if (read0) mem.lastBoot = read0;
  const boot = read0 ?? (mem.bootUnread < BOOT_TRIES ? mem.lastBoot : undefined);
  let read: StateRead = current(p.workspaces, root);
  if (read.kind === "bad" && read.torn) {
    const to = moveBadState(p.workspaces, now, root);
    if (to) {
      r.did.push(`moved the workspaces state, which couldn't be read (${read.why}), to ${to}, and started again with every workspace closed`);
      read = { kind: "missing" };
      // Who used each pool account is lost with it: every one is cleared before its next agent, and
      // ids go on past any the lost state could have given, so none is reused.
      await apply((x) => ({ state: afterReset(x, pool.list.map((a) => a.name), now), steps: [] }));
      try {
        d.events?.write({ type: "workspace.state-reset", subject: "workspaces", actor: "taskbox", text: `The workspaces state couldn't be read, so it was moved aside and started again: every workspace is closed, and each pool account's files are cleared before its next agent.` });
      } catch {}
      read = current(p.workspaces, root);
    }
  }
  const fm = failMode(read);

  // With no boot stamp or workspaces off, what was open or waiting is paused, so an old approval never comes back by itself.
  const screens = async (st: WsState | undefined) => {
    const k = await keepScreens(sys, st, pool.list.map((a) => a.name));
    r.did.push(...k.did);
    r.problems.push(...k.failed);
  };
  if (!boot || fm.stopPool || !on.on) {
    await closeAll();
    await screens(undefined);
    const f = await keepAnchor(sys, uids, on.on);
    if (!f.ok) r.problems.push(f.why);
    if (!boot) r.problems.push("the boot stamp can't be read, so every workspace stays closed");
    if (fm.check) r.problems.push(fm.check);
    if (!on.on && boot) r.problems.push(on.why);
    if (read.kind === "ok")
      await apply((s) => {
        const b = boxPause(s, boot ? "off" : "noboot", now);
        return { state: b.state === s && s.beat !== null && now - s.beat < BEAT_MS && now >= s.beat ? s : { ...b.state, beat: now }, steps: b.steps };
      });
    return r;
  }

  // A new boot: every pool process stops first. Until this pass writes, the gate stays shut.
  const s0 = read.kind === "ok" ? read.state : emptyState();
  if (s0.boot !== boot) {
    await closeAll();
    await apply((s) => onBoot(s, boot, now));
  }

  const free = (d.freeBytes ?? (() => statfsFree(dirname(p.workspaces))))();
  mem.diskUnread = free === undefined ? mem.diskUnread + 1 : 0;
  const low = free === undefined ? mem.diskUnread >= DISK_TRIES : free / 1e9 < cfg.minFreeDiskGB;
  if (low) {
    await closeAll();
    await apply((s) => boxPause(s, "disk", now));
    r.problems.push("free disk is below the box's floor, so no workspace opens");
  }

  const snap = (): WsState => {
    const c = current(p.workspaces, root);
    return c.kind === "ok" ? c.state : emptyState();
  };
  const emptyNow = new Map<string, boolean>();
  const f = await keepAnchor(sys, uids, on.on);
  mem.fenceUnsure = f.ok || f.known ? 0 : mem.fenceUnsure + 1;
  const holds = f.ok || (!f.known && mem.fenceUnsure < FENCE_TRIES);
  if (!f.ok) r.problems.push(f.why);
  {
    const s = snap();
    for (const a of pool.list) {
      const open = s.workspaces.some((w) => w.user === a.name && OPEN.includes(w.state));
      // Stopped for memory: its processes stay stopped for resume to continue. Its VMs still go.
      const frozen = holds && s.workspaces.some((w) => w.user === a.name && w.state === "paused" && w.frozen);
      if (frozen) {
        emptyNow.set(a.name, false);
        await killVMs(sys, a.uid);
      } else if (!open || !holds) emptyNow.set(a.name, await closeAccount(d, mem, a, r));
      else {
        mem.cleared.delete(a.uid);
        await killVMs(sys, a.uid);
      }
    }
    await screens(holds ? s : undefined);
  }

  const pre = snap();
  const needsBudget = pre.workspaces.some((w) => w.state === "approved" || w.state === "starting");
  const budget = needsBudget ? await budgetNow(d).catch(() => ({}) as Budget) : {};
  const rules: Rules = rulesOf(cfg, budget);
  // A fresh box starts no workspace until an admin at its screen checked the release keys (trust.ts).
  const untrusted = trustWaiting(p, root);
  await apply((s) => {
    const f = flowsTick(s, rules, now);
    const t0 = tick(f.state, rules, now);
    const t = { state: t0.state, steps: [...f.steps, ...t0.steps] };
    const a = assign(t.state, on.pool, now);
    const st = low || untrusted ? { state: a.state, steps: [] } : start(a.state, rules, now);
    return { state: st.state, steps: [...t.steps, ...a.steps, ...st.steps] };
  });

  for (const w of snap().workspaces.filter((x) => x.state === "ending")) {
    if (!w.user || emptyNow.get(w.user) === true || !pool.list.some((a) => a.name === w.user)) await apply((s) => ended(s, w.name, now));
  }

  await clearHanded(d, mem, pool.list, emptyNow, apply, r, now);
  await clearAsked({ h: handoverDeps(d, now), poolRecord: p.poolRecord, pool: pool.list, emptyNow, state: snap(), apply, problems: r.problems });

  const notes: WsNotes = { waiting: [] };
  const note = (name: string, why: string) => notes.waiting.push({ name, why: why.replace(/[^\x20-\x7e]/g, "").slice(0, NOTE_MAX) || "start" });
  for (const w of snap().workspaces.filter((x) => x.state === "starting")) {
    const why = await readyWhy(d, mem, snap(), w, { boot, low, fence: f, emptyNow, budget, pool: pool.list, now });
    if (why) {
      note(w.name, why);
      continue;
    }
    await apply((s) => {
      const res = ready(s, w.name, boot, now);
      return res.ok ? { state: res.state, steps: res.steps } : { state: s, steps: [] };
    });
  }
  for (const w of snap().workspaces.filter((x) => x.state === "approved")) note(w.name, untrusted ?? whyNotStart(snap(), w, rules) ?? "starting on the next pass");

  for (const w of snap().workspaces.filter((x) => x.own && x.user && OPEN.includes(x.state))) {
    const text = await ownActivity(sys, w.user!);
    if (text) await apply((s) => ({ state: seen(s, w.name, text, now), steps: [] }));
  }

  await apply((s) => {
    const next: WsState = { ...s, fence: { ok: f.ok, why: f.why.slice(0, 240) }, notes };
    const changed = JSON.stringify({ ...next, beat: null }) !== JSON.stringify({ ...s, beat: null });
    if (!changed && s.beat !== null && now - s.beat < BEAT_MS && now >= s.beat && read.kind !== "missing") return { state: s, steps: [] };
    return { state: { ...next, beat: now }, steps: [] };
  });
  return r;
}

async function readyWhy(d: WsDeps, mem: WsMemory, s: WsState, w: Workspace, o: { boot: string; low: boolean; fence: FenceRead; emptyNow: Map<string, boolean>; budget: Budget; pool: readonly PoolAccount[]; now: number }): Promise<string | undefined> {
  if (w.own) {
    if (!w.user || !d.cfg.accounts.people.includes(w.user)) return `${w.user ?? "its account"} isn't one of the box's people`;
    if (o.low) return "free disk above the box's floor";
    return roomWhy(d, s, w, o.budget, o.now);
  }
  if (!w.user || !o.pool.some((a) => a.name === w.user)) return `${w.user ?? "its account"} isn't one of the box's pool accounts`;
  if (w.clear) return `clearing ${w.user}'s last agent's files`;
  if (o.low) return "free disk above the box's floor";
  if (o.emptyNow.get(w.user) !== true) return `${w.user}'s processes to stop`;
  const room = await roomWhy(d, s, w, o.budget, o.now);
  if (room) return room;
  if (!o.fence.ok) return `the fence: ${o.fence.why}`;
  const last = s.proof?.user === w.user ? s.proof : undefined;
  const tried = mem.proofTriedAt.get(w.user);
  if (last && !last.ok && tried !== undefined && o.now - tried < PROOF_RETRY_MS && o.now >= tried) return `the fence for ${w.user} isn't proved: ${last.why}`;
  mem.proofTriedAt.set(w.user, o.now);
  const ifc = await d.sys.run("/sbin/ifconfig", [], { timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: "" }));
  let proof;
  try {
    proof = await proveFence(d.probe ?? realProbe(d), { user: w.user, lan: ifc.code === 0 ? lanAddresses(ifc.stdout) : {} });
  } catch {
    proof = { ok: false as const, why: "the proof couldn't run" };
  }
  const note = { user: w.user, at: o.now, ok: proof.ok, why: (proof.ok ? "proved: the box's own addresses refused it, and the internet answered" : proof.why).slice(0, 240) };
  await change({ rootUid: d.rootUid ?? 0, ...(d.chown ? { chown: d.chown } : {}) }, d.p.workspaces, (st) => ({ state: { ...st, proof: note }, value: undefined }));
  return proof.ok ? undefined : `the fence for ${w.user} isn't proved: ${proof.why}`;
}

// The old files are deleted beside the passes, as an op a restart carries on.
async function clearHanded(d: WsDeps, mem: WsMemory, pool: readonly PoolAccount[], emptyNow: Map<string, boolean>, apply: (fn: (s: WsState) => { state: WsState; steps: Step[] }) => Promise<WsState | undefined>, r: PassReport, now: number): Promise<void> {
  const root = d.rootUid ?? 0;
  const ops = { dir: rootStateOf(d.p).ops, owner: root, ...(d.chown ? { chown: d.chown } : {}) };
  const h = handoverDeps(d, now);
  const rec = readPoolRecord(d.p.poolRecord, root);
  const s = current(d.p.workspaces, root);
  if (s.kind !== "ok") return;
  let running: Op[] = [];
  try {
    running = listOps(ops).ops.filter((o) => o.state === "running" && o.type === "workspace-clear");
  } catch {}
  for (const w of s.state.workspaces.filter((x) => x.state === "starting" && !x.clear && x.user)) {
    const a = pool.find((x) => x.name === w.user);
    const gid = rec !== "bad" ? rec.groups[w.user!]?.gid : undefined;
    if (!a || gid === undefined) continue;
    if (!launchAgentsPlaceholder(h, { user: a.name, uid: a.uid, gid }, join(h.usersDir, a.name))) r.problems.push(`${a.name}'s ~/Library/LaunchAgents placeholder couldn't be made`);
  }
  for (const w of s.state.workspaces.filter((x) => x.state === "starting" && x.clear && x.user)) {
    const a = pool.find((x) => x.name === w.user);
    const gid = rec !== "bad" ? rec.groups[w.user!]?.gid : undefined;
    if (!a || gid === undefined || emptyNow.get(a.name) !== true) continue;
    if (running.some((o) => o.subject === a.name)) continue;
    let op: Op;
    try {
      const b = begin(running, opType("workspace-clear"), { subject: a.name, params: { workspace: w.name }, actor: "taskbox" }, now);
      if (b.kind !== "start") continue;
      op = b.op;
      mkdirSync(ops.dir, { recursive: true, mode: 0o755 });
      writeOp(ops, op);
    } catch (e) {
      r.problems.push(`the clear of ${a.name} couldn't start: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      continue;
    }
    const why = moveAside(h, { user: a.name, uid: a.uid, gid });
    if (why) {
      try {
        writeOp(ops, endOp(op, "failed", now, { why }));
      } catch {}
      await apply((st) => failed(st, w.name, `its account's files couldn't be cleared: ${why}`, now));
      continue;
    }
    op = toPhase(op, "deleting");
    try {
      writeOp(ops, op);
    } catch {}
    await apply((st) => ({ state: cleared(st, w.name), steps: [{ name: w.name, type: "cleared", text: `${a.name}'s last agent's files moved where only root reads them; ${w.name} may start` }] }));
    running.push(op);
  }
  for (const op of running) {
    const user = op.subject;
    if (mem.deleting.has(user)) continue;
    const job = (async () => {
      const left = await deleteMoved(h, user);
      const at = d.sys.now();
      const done = left.length ? endOp(op, "failed", at, { why: `${left.length} folder${left.length === 1 ? "" : "s"} couldn't be deleted; the next clear tries again` }) : endOp(op, "succeeded", at, { result: { account: user } });
      try {
        writeOp(ops, done);
      } catch {}
      try {
        d.events?.write({ type: "workspace.cleared", subject: user, op: op.id, actor: "taskbox", text: left.length ? `${user}'s old files: ${left.length} folder(s) couldn't be deleted` : `${user}'s old files deleted` });
      } catch {}
    })().finally(() => mem.deleting.delete(user));
    mem.deleting.set(user, job);
  }
}

// The fence only, with no write. With a state that can't be read, every pool account is stopped.
export async function fencePass(d: WsDeps, mem: WsMemory): Promise<PassReport> {
  const r: PassReport = { did: [], problems: [] };
  const pool = await poolAccounts(d);
  const on = workspacesOn(d, pool.sure ? pool.list.map((a) => a.name) : undefined);
  const read = readStateFile(d.p.workspaces, d.rootUid ?? 0);
  const f = await keepAnchor(d.sys, pool.list.map((a) => a.uid), on.on);
  if (!f.ok) r.problems.push(f.why);
  for (const a of pool.list) {
    const open = on.on && f.ok && read.kind === "ok" && read.state.workspaces.some((w) => w.user === a.name && OPEN.includes(w.state));
    if (open) await killVMs(d.sys, a.uid);
    else await closeAccount(d, mem, a, r);
  }
  const k = await keepScreens(d.sys, on.on && f.ok && read.kind === "ok" ? read.state : undefined, pool.list.map((a) => a.name));
  r.did.push(...k.did);
  r.problems.push(...k.failed);
  return r;
}
