// A box.json that fails is set aside with its reason, so it never stops the loop, check, update or rollback.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type BoxFile, readBoxFile } from "../boxsettings.ts";
import { readJson } from "../config.ts";
import { within } from "./classes.ts";
import { checkConfig, type Config } from "./core.ts";
import { readInForce, settingsFilesForApp } from "./inforce.ts";
import { hopSettings } from "../migrate/v2settings.ts";
import { settings as settingsText } from "../copy/index.ts";

type Warn = (line: string) => void;
const check = (s: Record<string, unknown>, warn: Warn) => checkConfig(structuredClone(s) as unknown as Config, warn);

export function layeredConfig(product: Record<string, unknown>, box?: BoxFile, warn: Warn = () => {}): Config {
  check(product, () => {});
  if (!box?.settings) return Object.assign(check(product, warn), box?.problem ? { boxProblem: box.problem } : {});
  const { kept, ignored } = within(box.settings, "local");
  const said: Partial<Config> = ignored.length ? { boxIgnored: ignored } : {};
  const { actionsAppId: _a, ...rest } = product;
  const layered = { ...(kept.some(([k]) => k === "sources") ? rest : product), ...Object.fromEntries(kept) };
  try {
    check(layered, () => {});
  } catch (e) {
    return Object.assign(check(product, warn), said, { boxProblem: (e as Error).message.replace(/^taskbox\.json: /, settingsText.withBoxJson) });
  }
  return Object.assign(check(layered, warn), said, { boxKeys: kept.map(([k]) => k) });
}

// The settings repo's, as root's guard validated them (inforce.ts), when the install at dir has them; else the install's own taskbox.json.
export function loadConfig(dir: string, boxFile?: string, rootUid = 0, warn: Warn = () => {}): Config {
  const f = readInForce(settingsFilesForApp(dir), rootUid);
  if (f.kind === "ok") {
    try {
      const { sha, held, overlayKeys, overlayProblem, unknown } = f.value;
      return Object.assign(loadConfigFrom(f.value.doc, boxFile, rootUid, warn), { settingsIn: { sha, held, overlayKeys, unknown, ...(overlayProblem ? { overlayProblem } : {}) } });
    } catch {
      if (!existsSync(join(dir, "taskbox.json"))) throw new Error(settingsText.inForceNotPassing(f.value.sha.slice(0, 12)));
    }
  }
  if (!existsSync(join(dir, "taskbox.json"))) {
    const v2 = hopSettings(dir, rootUid);
    if (v2) return loadConfigFrom(v2, boxFile, rootUid, warn);
  }
  return loadConfigFrom(readJson<Record<string, unknown>>(join(dir, "taskbox.json")), boxFile, rootUid, warn);
}

export function loadConfigFrom(release: Record<string, unknown>, boxFile?: string, rootUid = 0, warn: Warn = () => {}): Config {
  return layeredConfig(release, boxFile === undefined ? undefined : readBoxFile(boxFile, rootUid), warn);
}
