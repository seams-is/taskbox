import type { CommandSpec } from "../command.ts";
import { cli } from "../copy/index.ts";

const OP_ID = (v: string) => /^op_[0-9A-HJKMNP-TV-Z]{26}$/.test(v);

export const commands: CommandSpec[] = [
  {
    path: ["op", "list"],
    summary: cli.summaryOpList,
    who: ["anyone"],
    flags: ["json", "since"],
    options: [
      { name: "--state", value: "STATE", check: (v) => v === "running" || v === "done" },
      { name: "--type", value: "TYPE", check: (v) => /^[a-z][a-z0-9-]{0,31}$/.test(v) },
    ],
    shell: true,
    run: async (c) => (await import("../opcmd.ts")).opList(c),
  },
  {
    path: ["op", "show"],
    summary: cli.summaryOpShow,
    who: ["anyone"],
    flags: ["json", "watch", "timeout"],
    streams: true,
    args: { name: "ID", min: 1, max: 1, check: OP_ID },
    check: (p) => (p.flags.timeout !== undefined && p.flags.watch === undefined ? cli.opTimeoutWithWatch : undefined),
    shell: true,
    run: async (c) => (await import("../opcmd.ts")).opShow(c),
  },
  {
    path: ["op", "cancel"],
    summary: cli.summaryOpCancel,
    who: ["owner", "service", "admin"],
    flags: ["json", "yes", "signed"],
    args: { name: "ID", min: 1, max: 1, check: OP_ID },
    shell: true,
    run: async (c) => (await import("../opcmd.ts")).opCancel(c),
  },
];
