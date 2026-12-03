import { hostname } from "node:os";
import { join } from "node:path";
import { askerFor, type Asker } from "../broker.ts";
import { readBoxFile } from "../boxsettings.ts";
import type { Paths } from "../config.ts";
import { bootId, monoNow } from "../core/boot.ts";
import type { EventLog } from "../core/events.ts";
import type { RootState } from "../core/paths.ts";
import { settingsHold } from "../update/gate.ts";
import { safeParse, type WriteRules } from "../core/rootfile.ts";
import { brokerPathsOf } from "../keys.ts";
import type { Sys } from "../sys.ts";
import { hopSettings } from "../migrate/v2settings.ts";
import { settingsFiles } from "./inforce.ts";
import type { SettingsDeps } from "./op.ts";
import { readFileSync } from "node:fs";
import { settings } from "../copy/index.ts";

export const BOX_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export function thisBox(name: string = hostname()): string {
  const n = name.split(".")[0]!.toLowerCase();
  if (!BOX_NAME.test(n)) throw new Error(settings.macNameNotTailnet);
  return n;
}

export interface SettingsCtx {
  sys: Pick<Sys, "now" | "run">;
  p: Paths;
  state: RootState;
  rootUid: number;
  chown?: WriteRules["chown"];
  events: Pick<EventLog, "write">;
  log(line: string): void;
}

export function settingsDepsOf(c: SettingsCtx, o: { ask?: Asker; box?: string } = {}): SettingsDeps {
  const files = settingsFiles(c.state.dir);
  return {
    now: () => c.sys.now(),
    files,
    state: c.state,
    rootUid: c.rootUid,
    ...(c.chown ? { chown: c.chown } : {}),
    events: c.events,
    log: (l) => c.log(l),
    ask: o.ask ?? askerFor(brokerPathsOf(c.p).guardSocket),
    box: o.box ?? thisBox(),
    boxKeys: () => readBoxFile(c.p.boxSettings, c.rootUid).settings,
    async setBoxKeys(set) {
      const { writeBoxKeys } = await import("../connectflow.ts");
      writeBoxKeys({ boxFile: c.p.boxSettings, rootUid: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) }, set);
    },
    v2() {
      const hop = hopSettings(c.p.app, c.rootUid);
      if (hop) return hop;
      try {
        const v = safeParse(readFileSync(join(c.p.app, "taskbox.json"), "utf8"));
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
      } catch {
        return undefined;
      }
    },
    async moment() {
      const [boot, mono] = [await bootId(c.sys), await monoNow(c.sys)];
      return { wall: c.sys.now(), mono, boot };
    },
    hold: settingsHold(c),
  };
}
