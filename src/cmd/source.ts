import type { CommandSpec } from "../command.ts";
import { cli, jobs } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["connect", "status"],
    summary: cli.summaryConnectStatus,
    who: ["anyone"],
    flags: ["json"],
    shell: true,
    did: jobs.connectStatusDid,
    async run(c) {
      const { dirname, join } = await import("node:path");
      const { loadConfig } = await import("../config.ts");
      const { connectStatus } = await import("../connectflow.ts");
      const { brokerPathsOf } = await import("../keys.ts");
      const { ROLE_NAME } = await import("../connect.ts");
      const cfg = loadConfig(c.p.app, c.p.boxSettings);
      // The keys folder is the keeper's alone: anyone else sees which Apps the settings name, and
      // "missing" for a key they can't list.
      const s = connectStatus({ cfg, sys: c.ops.sys, keys: { dir: brokerPathsOf(c.p).keys, ownerUid: -1, ownerGid: -1 }, pendingFile: join(dirname(c.p.boxSettings), "connect-pending.json") });
      for (const a of s.apps) {
        const name = ROLE_NAME[a.role];
        if (!a.appId) c.say(jobs.connectAppNone(name));
        else c.say(jobs.connectAppLine(name, a.slug ?? jobs.connectAppId(a.appId), a.appId, a.key === "unseen" ? jobs.connectKeyUnseen : a.key, a.keyAgeDays !== undefined ? jobs.connectKeyAge(a.keyAgeDays) : ""));
        if (a.pending) c.say(jobs.connectAppUnfinished(a.pending.slug, a.pending.appId));
      }
      return { exit: 0, result: { apps: s.apps, unfinished: s.unfinished, org: cfg.org, jobsFrom: cfg.jobsFrom } };
    },
  },
];
