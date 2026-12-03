// Housekeeping of root's shared state, one writer: lasting changes past 24 hours lapse with confirm.lapsed; event log and op records keep within caps by write order, never the clock; outcomes keep an hour; crash temporaries are swept.
// It also keeps what an upgrade or a rollback can leave undone: the agent account the settings name, taken as v3's with its spool,
// and the GitHub key keeper's daemon while the box holds App keys.
import { lchownSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { bundleDir, listBundles } from "../diagnose.ts";
import { join } from "node:path";
import { pidAlive } from "../core/child.ts";
import { bootId, monoNow } from "../core/boot.ts";
import { eventLog, flushEvents, keepEvents } from "../core/events.ts";
import { sweepTemps } from "../core/rootfile.ts";
import { keepOutcomes } from "../core/spool.ts";
import { keepOps } from "../core/ops.ts";
import { everyPass, type PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { GUARD_FULL_MS } from "../guard.ts";
import { tidyRetired } from "../retired.ts";
import { rollbackWatchState } from "../hop.ts";
import { agentUid } from "../workspace/pass.ts";
import { keeperBack } from "../keeperback.ts";
import { update } from "../copy/index.ts";

export function unproved(p: Parameters<typeof rollbackWatchState>[0]): boolean {
  const s = rollbackWatchState(p);
  return s.kind === "unreadable" || (s.kind === "read" && s.w.proved !== true);
}

export const keepingPass: PlacedMaker = {
  name: "keeping",
  order: 500,
  make(c) {
    if (!c.writer) return undefined;
    const s = rootStateOf(c.p);
    const root = c.rootUid ?? 0;
    const events = eventLog("guard", { dir: s.events, owner: root }, c.sys);
    let said = "";
    let boot: string | undefined;
    let tidied = false;
    let unloaded = false;
    let agentRowAt = -Infinity;
    return everyPass("keeping", "after", GUARD_FULL_MS, async () => {
      const problems: string[] = [];
      const now = c.sys.now();
      // The keeper first, so it beats within the guard's first minute: an updater proving this release waits on its beat.
      const k = await keeperBack({ sys: c.sys, p: c.p, rootUid: root, ...(c.chown ? { chown: c.chown } : {}) }, unloaded).catch((e: Error) => ({ problem: String(e?.message ?? e).slice(0, 160) }) as Awaited<ReturnType<typeof keeperBack>>);
      unloaded = k.unloaded === true;
      if (k.did) c.log.write(k.did);
      if (k.problem) problems.push(k.problem);
      // Taking the agent changes account records, so it waits until this release is proved, as the tidy does.
      const agent = c.cfg?.accounts?.agent;
      if (agent !== undefined && !unproved(c.p) && (await agentUid({ sys: c.sys, cfg: c.cfg, p: c.p, rootUid: root })) === undefined) {
        // By dynamic import: install.ts reaches the guard, which reaches this pass.
        const { keepAgent } = await import("../install.ts");
        const why = await keepAgent({ sys: c.sys, paths: c.p, chown: c.chown ?? lchownSync, rootUid: root }, agent);
        if (why) problems.push(why);
        else if ((await agentUid({ sys: c.sys, cfg: c.cfg, p: c.p, rootUid: root })) !== undefined) c.log.write(update.logKeepingAgentTaken(agent));
      }
      // Root's view of the agent row, which every other reader of taskbox check reads (checks.ts agentRow).
      // By dynamic import: checks.ts reaches the guard, which reaches this pass.
      const rowNow = agent === undefined ? undefined : await import("../checks.ts");
      if (rowNow && now - agentRowAt >= rowNow.AGENT_ROW_EVERY_MS) {
        agentRowAt = now;
        try {
          const { writeAgentRow } = rowNow;
          await writeAgentRow({ sys: c.sys, cfg: c.cfg, paths: c.p, uid: 0, serviceUid: undefined, rootUid: root }, c.chown ?? lchownSync);
        } catch (e) {
          problems.push(update.keepingAgentRowNotWritten(String((e as Error)?.message ?? e).slice(0, 160)));
        }
      }
      // A tidy deletes, so it waits until this release is proved: while a rollback watch is placed and unproved,
      // the release it can go back to may still need what the tidy would take away.
      if (!tidied && !unproved(c.p)) {
        tidied = true;
        for (const what of await tidyRetired({ sys: c.sys, paths: c.p, rootUid: root }).catch(() => [] as string[])) c.log.write(update.logKeepingRemoved(what));
      }
      boot ??= await bootId(c.sys);
      const mono = await monoNow(c.sys);
      const at = { wall: now, mono, boot };
      // Under pending.json's lock, so a confirm answered at the same time is never undone (rootfile.ts).
      try {
        // By dynamic import: confirmapply.ts reaches the op types, which reach the pass list.
        const { lapseWaiting } = await import("../confirmapply.ts");
        await lapseWaiting({ sys: c.sys, p: c.p, rootUid: root, events }, at);
      } catch (e) {
        problems.push(update.keepingConfirmUnreadable(String((e as Error).message).replace(/^.*can't be read: /, "")));
      }
      flushEvents();
      keepEvents({ dir: s.events, owner: root });
      keepOps({ dir: s.ops, owner: root });
      let spools: string[] = [];
      try {
        spools = readdirSync(join(s.dir, "outcomes"));
      } catch {}
      for (const sp of spools) {
        if (!/^(agent|service|admin|pool-[1-9][0-9]?)$/.test(sp)) continue;
        keepOutcomes(s.outcomes(sp), at);
        sweepTemps(s.outcomes(sp), pidAlive);
      }
      // A diagnose bundle its asker never read goes after an hour: it carries the guard log.
      for (const n of listBundles(c.p)) {
        const f = join(bundleDir(c.p), n);
        try {
          if (now - lstatSync(f).mtimeMs > 3_600_000) rmSync(f, { force: true });
        } catch {}
      }
      sweepTemps(s.dir, pidAlive);
      sweepTemps(s.ops, pidAlive);
      const now2 = problems.join("; ");
      if (now2 !== said) c.log.write(now2 ? update.logKeepingProblem(now2) : update.logKeepingClear);
      said = now2;
    });
  },
};
