// taskbox stop: drains, then stops the loop. --force stops running jobs after a typed yes, and works with the guard down (availability.ts).
import type { CommandSpec } from "../command.ts";
import { cli } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["stop"],
    summary: cli.summaryStop,
    who: ["owner", "service"],
    flags: ["json", "timeout", "force", "detach", "yes", "signed"],
    shell: true,
    run: async (c) => (await import("../availabilitycmd.ts")).availabilityRun(c, "stop"),
  },
];
