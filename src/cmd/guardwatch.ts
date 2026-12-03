// guardwatch: launchd runs it every minute as root and it restarts the guard or key broker when its beat stands still. It reads no settings, so a broken settings file never stops it.
import type { CommandSpec } from "../command.ts";
import { cli, guard } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["guardwatch"],
    summary: cli.summaryGuardwatch,
    who: ["launchd"],
    internal: true,
    async early(c) {
      if (c.uid !== 0) {
        c.say(guard.guardwatchByItself);
        return 1;
      }
      const { guardwatchOnce } = await import("../guardwatch.ts");
      await guardwatchOnce({ sys: c.deps.sys("/var/root"), root: c.root });
      return 0;
    },
  },
];
