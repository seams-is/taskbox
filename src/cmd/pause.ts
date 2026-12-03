import type { CommandSpec } from "../command.ts";
import { REASON } from "./resume.ts";
import { cli } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["pause"],
    summary: cli.summaryPause,
    who: ["owner", "service"],
    flags: ["json", "signed"],
    options: [REASON],
    shell: true,
    run: async (c) => (await import("../availabilitycmd.ts")).availabilityRun(c, "pause"),
  },
];
