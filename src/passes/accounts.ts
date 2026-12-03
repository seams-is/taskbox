// With no account for accounts.service the loop can't run or write state: the guard says so in root's event log, once until it is back.
import { eventLog } from "../core/events.ts";
import { everyPass, type PlacedMaker } from "../core/passes.ts";
import { rootStateOf } from "../core/paths.ts";
import { GUARD_FULL_MS } from "../guard.ts";
import { guard as guardText } from "../copy/index.ts";

export const accountsPass: PlacedMaker = {
  name: "accounts",
  order: 700,
  make(c) {
    if (!c.writer) return undefined;
    const events = eventLog("guard", { dir: rootStateOf(c.p).events, owner: c.rootUid ?? 0 }, c.sys);
    let missing = false;
    return everyPass("accounts", "after", GUARD_FULL_MS, async () => {
      const name = c.cfg.accounts.service;
      const r = await c.sys.run("/usr/bin/id", ["-u", name], { timeoutMs: 5_000 });
      // Only a plain "no such user" counts as missing; anything else is a lookup that failed.
      const gone = r.code !== 0 && /no such user/i.test(r.stderr);
      if (gone && !missing) {
        events.write({ type: "guard.service-missing", subject: name, actor: "guard", text: guardText.serviceAccountMissing(name) });
        c.log.write(guardText.serviceAccountMissingLog(name));
      }
      if (!gone && r.code === 0 && missing) c.log.write(guardText.serviceAccountBack(name));
      if (gone || r.code === 0) missing = gone;
    });
  },
};
