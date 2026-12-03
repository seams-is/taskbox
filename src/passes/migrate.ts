// The guard's migrate pass, one writer: begins the upgrade (migrate/run.ts) once as an op with a child and restarts the child after a crash, resuming from the journal.
// At most RESTARTS_PER_HOUR starts an hour: past that the upgrade waits and the old watcher takes the box back.
import { rmSync } from "node:fs";
import { bootId } from "../core/boot.ts";
import { CHILD_BUN, progressPath, reportsPath, runChild } from "../core/child.ts";
import { eventLog } from "../core/events.ts";
import { begin, listOps, type Op, writeOp } from "../core/ops.ts";
import { isObj } from "../core/rootfile.ts";
import type { PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { readRollbackWatch } from "../hop.ts";
import { linkTarget } from "../layout.ts";
import { MIGRATE_CHILD, MIGRATE_EVENTS } from "../migrate/child.ts";
import { asideJournal, finished, type Journal, readJournal, writeJournal } from "../migrate/journal.ts";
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

export type Move = { kind: "none" } | { kind: "wait"; why: string } | { kind: "restart"; op: Op } | { kind: "start" };

export function nextMove(o: { journal: Journal; here: string | undefined; ops: readonly Op[]; boot: string; now: number }): Move {
  if (finished(o.journal) || o.here !== o.journal.to) return { kind: "none" };
  const running = o.ops.find((x) => x.state === "running");
  if (running) {
    const child = isObj(running.child) ? (running.child as { boot?: unknown }) : undefined;
    return child && child.boot !== o.boot ? { kind: "restart", op: running } : { kind: "none" };
  }
  if (o.journal.failed) return { kind: "wait", why: `the upgrade gave up (${o.journal.failed}); v2.6.1's watcher takes the box back` };
  if (o.ops.filter((x) => o.now - x.startedAt < 3_600_000).length >= RESTARTS_PER_HOUR) return { kind: "wait", why: `the upgrade was started ${RESTARTS_PER_HOUR} times in the last hour, so it waits; v2.6.1's watcher acts at its deadline` };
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
    const once = (l: string) => {
      if (l !== said) log(l);
      said = l;
    };
    const job = async () => {
      let j = readJournal(s.dir, root);
      if (j.kind === "bad") return once(`the upgrade's journal can't be read (${j.why}), so the upgrade waits; v2.6.1's watcher acts at its deadline`);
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
      const boot = await bootId(c.sys);
      if (!boot) return once("this boot's time can't be read, so the upgrade waits");
      const all = listOps(ops).ops.filter((o) => o.type === "migrate-v3");
      const next = nextMove({ journal: j.value, here: linkTarget(c.p.opt), ops: all, boot, now: c.sys.now() });
      if (next.kind === "none") return;
      if (next.kind === "wait") return once(next.why);
      if (next.kind === "restart") {
        const op = next.op;
        rmSync(reportsPath(ops, op.id), { force: true });
        rmSync(progressPath(ops, op.id), { force: true });
        const { child: _, ...bare } = op;
        await runChild({ sys: c.sys, ops, events, log, boot }, bare as typeof op, CHILD_BUN, [MIGRATE_CHILD], { events: MIGRATE_EVENTS }).catch((e: Error) => log(`${op.id} couldn't start again: ${e.message.slice(0, 120)}`));
        return log(`${op.id}: the upgrade carries on after the restart`);
      }
      const b = begin(listOps(ops).ops, opType("migrate-v3"), { subject: "box", params: { tag: j.value.tag }, actor: "taskbox" }, c.sys.now());
      if (b.kind === "busy") return once(`the upgrade waits: ${b.why}`);
      if (b.kind === "start") writeOp(ops, b.op);
      await runChild({ sys: c.sys, ops, events, log, boot }, b.op, CHILD_BUN, [MIGRATE_CHILD], { events: MIGRATE_EVENTS }).catch((e: Error) => log(`the upgrade couldn't start: ${e.message.slice(0, 120)}`));
      said = "";
    };
    return { name: "migrate", at: "after", start: () => job, next: () => job };
  },
};
