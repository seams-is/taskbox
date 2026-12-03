import type { CommandSpec } from "../command.ts";
import { cli } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["poll"],
    summary: cli.summaryPoll,
    who: ["agent"],
    flags: ["json"],
    args: { name: "CONTROLLER", min: 1, max: 1, check: (v) => /^[0-9a-f]{16}$/.test(v) },
    shell: true,
    internal: true,
    async run(c) {
      const { ask, askDeps } = await import("../core/asker.ts");
      const { EXIT } = await import("../command.ts");
      const r = await ask(askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid), "poll", { controller: c.args[0]! });
      const ok = !("no" in r) && r.outcome?.ok === true;
      c.say(ok ? cli.pollKept : cli.pollNotKept);
      return ok ? EXIT.ok : { exit: EXIT.failed, error: { code: "failed", message: cli.pollNotKept, fix: null, who: null } };
    },
  },
];
