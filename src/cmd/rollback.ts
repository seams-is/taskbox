import type { CommandSpec } from "../command.ts";
import { VERSION_WORD } from "./update.ts";
import { cli } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["rollback"],
    summary: cli.summaryRollback,
    who: ["owner", "admin"],
    flags: ["json", "timeout", "force", "detach", "yes", "dryRun", "signed"],
    options: [{ name: "--to", value: "VERSION", check: VERSION_WORD }],
    shell: true,
    run: async (c) => (await import("../update/cmd.ts")).updateRun(c, "rollback"),
  },
];
