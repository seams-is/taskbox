import type { CommandSpec } from "../command.ts";
import { VERSION_WORD } from "./update.ts";
import { update } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["release", "list"],
    summary: update.helpReleaseList,
    who: ["anyone"],
    flags: ["json"],
    options: [{ name: "--all" }],
    shell: true,
    run: async (c) => (await import("../update/cmd.ts")).releaseList(c),
  },
  {
    path: ["release", "show"],
    summary: update.helpReleaseShow,
    who: ["anyone"],
    flags: ["json"],
    args: { name: "VERSION", min: 1, max: 1, check: VERSION_WORD },
    shell: true,
    run: async (c) => (await import("../update/cmd.ts")).releaseShow(c),
  },
];
