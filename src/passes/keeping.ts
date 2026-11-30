// v3's housekeeping of root's shared state, by the one writer only (the guard under its current
// label): lasting changes past their 24 hours lapse, with a confirm.lapsed event each;
// root's event log keeps within its share of the size cap, and op records their count and cap, both
// by write order and never by the clock; outcomes keep an hour; temporary names a crash left are swept; the event log's
// dropped counts whose minute is over are written. Every full pass. Once each start, so after each
// update: what a feature taskbox no longer has left on the box goes (retired.ts).
import { readdirSync } from "node:fs";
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
    return everyPass("keeping", "after", GUARD_FULL_MS, async () => {
      const problems: string[] = [];
      const now = c.sys.now();
      if (!tidied) {
        tidied = true;
        for (const what of await tidyRetired({ sys: c.sys, paths: c.p, rootUid: root }).catch(() => [] as string[])) c.log.write(`keeping: removed ${what}, which taskbox no longer has`);
      }
      // Lapses by wall, wall gone back, boot and monotonic clock, whichever comes first (pending.ts).
      boot ??= await bootId(c.sys);
      const mono = await monoNow(c.sys);
      // A clock the box can't read lapses every waiting change (pending.ts).
      const at = { wall: now, mono, boot };
      // Under pending.json's lock, so a confirm answered at the same time is never undone (rootfile.ts).
      try {
        // By dynamic import: confirmapply.ts reaches the op types, which reach the pass list.
        const { lapseWaiting } = await import("../confirmapply.ts");
        await lapseWaiting({ sys: c.sys, p: c.p, rootUid: root, events }, at);
      } catch (e) {
        problems.push(`the changes waiting for confirm can't be read: ${String((e as Error).message).replace(/^.*can't be read: /, "")}`);
      }
      flushEvents();
      // By write order and size, never by the clock (events.ts, ops.ts keep*).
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
      sweepTemps(s.dir, pidAlive);
      sweepTemps(s.ops, pidAlive);
      const now2 = problems.join("; ");
      if (now2 !== said) c.log.write(now2 ? `keeping: ${now2}` : "keeping: nothing is wrong now");
      said = now2;
    });
  },
};
