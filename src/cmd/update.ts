import type { CommandSpec } from "../command.ts";
import { update } from "../copy/index.ts";

export const VERSION_WORD = (v: string) => /^v?(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-rc\.([1-9]\d{0,3}))?$/.test(v);

export const commands: CommandSpec[] = [
  {
    path: ["update"],
    summary: update.helpUpdate,
    who: ["owner", "admin"],
    flags: ["json", "timeout", "force", "detach", "yes", "dryRun", "signed"],
    options: [{ name: "--to", value: "VERSION", check: VERSION_WORD }, { name: "--repair" }, { name: "--check" }],
    args: { name: "VERSION", min: 0, max: 1, check: VERSION_WORD },
    shell: true,
    check: ({ args, opts }) => (args.length && opts.to !== undefined ? update.nameReleaseOnce : undefined),
    run: async (c) => (await import("../update/cmd.ts")).updateRun(c, "update"),
  },
];
