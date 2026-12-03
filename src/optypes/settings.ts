// settings: the guard's read of a new settings commit, applied as far as it may be; the rest waits for the signed settings apply and confirm.
// A cancel passes the commit over: what applied stays, and held changes stay held until a newer commit.
import type { OpDecl } from "./decl.ts";
import { settings as settingsText } from "../copy/index.ts";

export const SETTINGS_PHASES = ["fetching", "validating", "needs-owner", "needs-confirm", "waiting", "draining", "applying"];

export const optypes: OpDecl[] = [
  {
    type: "settings",
    phases: SETTINGS_PHASES,
    onBoot: (op) => (op.phase === "needs-owner" || op.phase === "needs-confirm" ? "resume" : "fail"),
    who: ["owner", "admin"],
    wayBack: settingsText.settingsRevertHint,
    async cancel(c, op, actor) {
      const { endAsCancelled } = await import("../opcancel.ts");
      const ended = await endAsCancelled(c, op, actor);
      if (!ended.ok) return ended;
      const { settingsDepsOf } = await import("../settings/repo.ts");
      const { passOver } = await import("../settings/op.ts");
      await passOver(settingsDepsOf(c), settingsText.settingsOpCancelledBy(actor)).catch(() => undefined);
      return ended;
    },
  },
];
