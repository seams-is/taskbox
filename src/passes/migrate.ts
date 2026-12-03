// The guard's migrate pass, one writer: begins the upgrade (migrate/run.ts) once as an op with a child and restarts the child after a crash, resuming from the journal.
// At most RESTARTS_PER_HOUR starts an hour: past that the upgrade waits and the old watcher takes the box back.
import { rmSync } from "node:fs";
import { bootId } from "../core/boot.ts";
import { applyReport, CHILD_BUN, progressPath, reportsPath, runChild } from "../core/child.ts";
import { eventLog } from "../core/events.ts";
import { begin, listOps, type Op, writeOp } from "../core/ops.ts";
import { isObj } from "../core/rootfile.ts";
import type { PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { readRollbackWatch } from "../hop.ts";
import { linkTarget } from "../layout.ts";
import { MIGRATE_CHILD, MIGRATE_EVENTS } from "../migrate/child.ts";
import { asideJournal, finished, type Journal, readJournal, writeHeld, writeJournal } from "../migrate/journal.ts";
import { keptIsV2 } from "../migrate/v2settings.ts";
import { opType } from "../optypes/index.ts";
import type { Paths } from "../config.ts";

export const RESTARTS_PER_HOUR = 6;

export function hopOf(p: Pick<Paths, "opt" | "prev" | "app" | "guardPlist" | "tailscaleState">): { tag: string; to: string; back: string } | undefined {
  const w = readRollbackWatch(p);
  if (!w || w.proved) return undefined;
  if (linkTarget(p.opt) !== w.to || linkTarget(p.prev) !== w.back || !keptIsV2(p.app)) return undefined;
  return { tag: w.tag, to: w.to, back: w.back };
}

export type Move = { kind: "none" } | { kind: "runs"; op: Op } | { kind: "wait"; why: string } | { kind: "restart"; op: Op } | { kind: "start" };

// Only this journal's tag counts: an op left by a rolled-back try never holds up the next.
export function nextMove(o: { journal: Journal; here: string | undefined; ops: readonly Op[]; boot: string; now: number }): Move {
  if (finished(o.journal) || o.here !== o.journal.to) return { kind: "none" };
  const ours = o.ops.filter((x) => x.params.tag === o.journal.tag);
  const running = ours.find((x) => x.state === "running");
  if (running) {
    const child = isObj(running.child) ? (running.child as { boot?: unknown }) : undefined;
    return child && child.boot !== o.boot ? { kind: "restart", op: running } : { kind: "runs", op: running };
  }
  if (o.journal.failed) return { kind: "wait", why: `the upgrade gave up (${o.journal.failed}); v2.6.1's watcher takes the box back` };
  if (ours.filter((x) => o.now - x.startedAt < 3_600_000).length >= RESTARTS_PER_HOUR) return { kind: "wait", why: `the upgrade was started ${RESTARTS_PER_HOUR} times in the last hour, so it waits; v2.6.1's watcher acts at its deadline` };
  return { kind: "start" };
}

export const migratePass: PlacedMaker = {
  name: "migrate",
  order: 540,
  make(c) {
    if (!c.writer) return undefined;
    const s = rootStateOf(c.p);
    const root = c.rootUid ?? 0;
    const events = eventLog("guard", { dir: s.events, owner: root }, c.sys);
    const log = (l: string) => c.log.write(`migrate: ${l}`);
    const ops = { dir: s.ops, owner: root };
    let said = "";
    let tag = "";
    const hold = (why: string, waits = true) => {
      if (why === said) return;
      if (waits) log(why);
      said = why;
      if (tag) writeHeld(s.dir, { tag, why, waits }, { owner: root });
    };
    const go = () => {
      said = "";
      writeHeld(s.dir, undefined, { owner: root });
    };
    const supersede = (j: Journal) => {
      for (const op of listOps(ops).ops) {
        if (op.type !== "migrate-v3" || op.state !== "running" || op.params.tag === j.tag) continue;
        applyReport({ sys: c.sys, ops, events, log }, op, { end: { state: "failed", why: `superseded by the upgrade to ${j.tag}` } });
        log(`${op.id}: superseded by the upgrade to ${j.tag}; its files are kept`);
      }
    };
    const step = async () => {
      let j = readJournal(s.dir, root);
      if (j.kind === "bad") return hold(`the upgrade's journal can't be read (${j.why}), so the upgrade waits; v2.6.1's watcher acts at its deadline`);
      // A journal for another install is a rolled-back try's; v2.6.1's rollback leaves it in place.
      const stale = j.kind === "ok" && j.value.to !== linkTarget(c.p.opt) ? j.value : undefined;
      if (j.kind === "missing" || stale) {
        const hop = hopOf(c.p);
        if (!hop) return;
        const aside = stale && asideJournal(s.dir, stale, { owner: root });
        writeJournal(s.dir, { v: 1, ...hop, startedAt: c.sys.now(), done: {} }, { owner: root });
        j = readJournal(s.dir, root);
        if (j.kind !== "ok") return;
        if (stale) {
          log(`the upgrade to ${stale.tag} was rolled back; its journal is kept at ${aside}`);
          events.write({ type: "takeover.again", actor: "taskbox", subject: "box", text: `The upgrade to ${hop.tag} starts afresh. The rolled-back try at ${stale.tag} is kept beside it.`.slice(0, 240), data: { tag: hop.tag, was: stale.tag } });
        }
        log(`the box upgrades from v2.6.1 to ${hop.tag}`);
      }
      if (finished(j.value) || linkTarget(c.p.opt) !== j.value.to) return;
      tag = j.value.tag;
      supersede(j.value);
      const boot = await bootId(c.sys);
      if (!boot) return hold("this boot's time can't be read, so the upgrade waits");
      const all = listOps(ops).ops.filter((o) => o.type === "migrate-v3");
      const next = nextMove({ journal: j.value, here: linkTarget(c.p.opt), ops: all, boot, now: c.sys.now() });
      if (next.kind === "none") return;
      if (next.kind === "runs") return hold(`its child ${next.op.id} runs`, false);
      if (next.kind === "wait") return hold(next.why);
      if (next.kind === "restart") {
        const op = next.op;
        rmSync(reportsPath(ops, op.id), { force: true });
        rmSync(progressPath(ops, op.id), { force: true });
        const { child: _, ...bare } = op;
        go();
        await runChild({ sys: c.sys, ops, events, log, boot }, bare as typeof op, CHILD_BUN, [MIGRATE_CHILD], { events: MIGRATE_EVENTS }).catch((e: Error) => hold(`${op.id} couldn't start again: ${e.message.slice(0, 120)}. It tries again each minute`));
        return log(`${op.id}: the upgrade carries on after the restart`);
      }
      const b = begin(listOps(ops).ops, opType("migrate-v3"), { subject: "box", params: { tag: j.value.tag }, actor: "taskbox" }, c.sys.now());
      if (b.kind === "busy") return hold(`another op runs first: ${b.why}`);
      if (b.kind === "start") writeOp(ops, b.op);
      go();
      await runChild({ sys: c.sys, ops, events, log, boot }, b.op, CHILD_BUN, [MIGRATE_CHILD], { events: MIGRATE_EVENTS }).catch((e: Error) => hold(`the upgrade couldn't start: ${e.message.slice(0, 120)}. It tries again each minute`));
    };
    // A throw here would reach only the guard's log; status shows it too.
    const job = async () => {
      try {
        await step();
      } catch (e) {
        hold(`the upgrade couldn't start: ${String((e as Error)?.message ?? e).slice(0, 120)}. It tries again each minute`);
        throw e;
      }
    };
    return { name: "migrate", at: "after", start: () => job, next: () => job };
  },
};
