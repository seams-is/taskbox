// The GitHub key keeper's daemon (broker.ts), run by its LaunchDaemon as _taskboxgh.
import { github } from "../copy/index.ts";
import type { CommandSpec } from "../command.ts";

export const commands: CommandSpec[] = [
  {
    path: ["broker"],
    summary: github.helpBroker,
    who: ["launchd"],
    internal: true,
    async run(c) {
      const { aclProblem, BROKER_ACCOUNT, brokerPathsOf, keysDirProblem } = await import("../keys.ts");
      const { uidOf } = await import("../accounts.ts");
      const { loadConfig } = await import("../config.ts");
      const { runBroker } = await import("../broker.ts");
      const { Log } = await import("../log.ts");
      const sys = c.ops.sys;
      if (c.uid === 0 || c.uid !== (await uidOf(sys, BROKER_ACCOUNT))) {
        c.say(github.keeperRunsByItself(BROKER_ACCOUNT));
        return 1;
      }
      const b = brokerPathsOf(c.p);
      const why = keysDirProblem(b.keys, c.uid) ?? (await aclProblem(sys, b.keys));
      if (why) {
        c.say(github.keeperCantStart(why));
        return 1;
      }
      const log = new Log();
      const { keeperBeat } = await import("../broker.ts");
      const beat = await keeperBeat(sys, brokerPathsOf(c.p).beat, c.uid, process.pid);
      await beat();
      sys.every(30_000, () => void beat());
      const { readBoxFile } = await import("../boxsettings.ts");
      runBroker({ sys, log, settings: () => loadConfig(c.p.app, c.p.boxSettings), box: () => readBoxFile(c.p.boxSettings).settings, keysDir: b.keys, ownerUid: c.uid }, { socket: b.socket, guardSocket: b.guardSocket, usedFile: b.used });
      await new Promise<never>(() => {});
      return 0;
    },
  },
];
