import type { CommandSpec } from "../command.ts";
import { availability } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["start"],
    summary: availability.startSummary,
    who: ["owner", "service"],
    flags: ["json", "signed"],
    shell: true,
    run: async (c) => (await import("../availabilitycmd.ts")).availabilityRun(c, "start"),
  },
];
