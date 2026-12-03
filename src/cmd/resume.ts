import type { CommandSpec, Option } from "../command.ts";
import { cli } from "../copy/index.ts";

export const REASON: Option = { name: "--reason", value: "TEXT", check: (v) => v.trim().length > 0 && v.length <= 120 && /^[\x20-\x7e]*$/.test(v) };

export const commands: CommandSpec[] = [
  {
    path: ["resume"],
    summary: cli.summaryResume,
    who: ["owner", "service", "admin"],
    flags: ["json", "signed"],
    shell: true,
    run: async (c) => (await import("../availabilitycmd.ts")).availabilityRun(c, "resume"),
  },
];
