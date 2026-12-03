// Every op with a child, every tick, whichever guard started it (core/child.ts follow): reports are taken to the end, a child whose lease is free fails its op, and an ended op's job is booted out.
import { eventLog } from "../core/events.ts";
import { follow } from "../core/child.ts";
import type { PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { bootId } from "../core/boot.ts";
import { guard as guardText } from "../copy/index.ts";

export const opsPass: PlacedMaker = {
  name: "ops",
  order: 600,
  make(c) {
    if (!c.writer) return undefined;
    const s = rootStateOf(c.p);
    const root = c.rootUid ?? 0;
    const events = eventLog("guard", { dir: s.events, owner: root }, c.sys);
    let boot: string | undefined;
    const said = new Set<string>();
    const job = async () => {
      boot ??= await bootId(c.sys);
      // Without this boot's time a restart can't be told, so nothing is followed yet and the pass fails.
      if (!boot) throw new Error(guardText.opsNoClock);
      for (const op of await follow({ sys: c.sys, ops: { dir: s.ops, owner: root }, events, log: (l: string) => c.log.write(l), boot, said })) c.log.write(guardText.opEndedLog(op.id, op.type, op.state, op.why ? guardText.opEndedWhy(op.why) : ""));
    };
    return { name: "ops", at: "after", start: () => job, next: () => job };
  },
};
