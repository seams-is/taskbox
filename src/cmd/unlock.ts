// taskbox unlock: gives the service account the disk unlock after a restart. fdesetup asks at the terminal, so it runs only at one.
import type { CommandSpec } from "../command.ts";
import { cli, setup } from "../copy/index.ts";

export const commands: CommandSpec[] = [
  {
    path: ["unlock"],
    summary: cli.summaryUnlock,
    who: ["admin"],
    root: true,
    typed: true,
    did: setup.unlockDid,
    async run(c) {
      const { loadConfig } = await import("../config.ts");
      const { unlock } = await import("../ops.ts");
      return unlock(c.ops, { sys: c.ops.sys, cfg: loadConfig(c.p.app, c.p.boxSettings), paths: c.p, uid: c.uid, serviceUid: c.cu }, c.tty);
    },
  },
];
