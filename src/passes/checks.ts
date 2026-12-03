// The last full taskbox check, kept for taskbox status (checkcache.ts): at the guard's start, so after each update,
// then every CHECKS_EVERY_MS. It runs beside the other passes, and never two at once.
import { lchownSync } from "node:fs";
import { everyPass, type PlacedMaker } from "../core/passes.ts";

export const CHECKS_EVERY_MS = 5 * 60_000;

export const checksPass: PlacedMaker = {
  name: "checks",
  order: 1500,
  make(c) {
    if (!c.writer) return undefined;
    const root = c.rootUid ?? 0;
    return everyPass("checks", "after", CHECKS_EVERY_MS, async () => {
      // By dynamic import: checks.ts reaches the guard, which reaches this pass.
      const { writeCachedChecks } = await import("../checkcache.ts");
      const { withSourceKey } = await import("../config.ts");
      const { uidOf } = await import("../accounts.ts");
      const serviceUid = await uidOf(c.sys, c.p.service).catch(() => undefined);
      await writeCachedChecks({ sys: c.sys, cfg: c.cfg, paths: withSourceKey(c.p, c.cfg), uid: 0, serviceUid, rootUid: root }, c.chown ?? lchownSync);
    });
  },
};
