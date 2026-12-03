// The old release's settings as the new one reads them while the box moves: before step 1 only root can read the kept install (700); step 1 writes the converted file once to root's state, 0644.
// Nothing here writes the old release's files.
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isObj, readOwnedJson, safeParse, writeOwnedText, type WriteRules } from "../core/rootfile.ts";
import { update } from "../copy/index.ts";

export const V2_SERVICE = "ci";
export const V2_AGENT = "remote";
export const V2_SETTINGS_MAX = 256 * 1024;

const stateDirOf = (app: string) => join(dirname(dirname(app)), "taskbox-state");
export const v2SettingsPath = (app: string) => join(stateDirOf(app), "settings", "v2.json");
export const keptAppOf = (app: string) => join(`${dirname(app)}.prev`, "app");

export function convertV2(doc: Record<string, unknown>): Record<string, unknown> {
  const { remoteUser, screenSharingUsers, accounts, ...rest } = doc;
  if (isObj(accounts)) return { ...rest, accounts };
  const agent = typeof remoteUser === "string" ? remoteUser : V2_AGENT;
  const people = Array.isArray(screenSharingUsers) ? screenSharingUsers.filter((n): n is string => typeof n === "string") : [];
  return { ...rest, accounts: { service: V2_SERVICE, agent, people } };
}

export function keptIsV2(app: string): boolean {
  const kept = dirname(keptAppOf(app));
  try {
    lstatSync(join(kept, "install.json"));
    return false;
  } catch {}
  try {
    const tag = (safeParse(readFileSync(join(kept, "installed.json"), "utf8")) as { tag?: unknown } | undefined)?.tag;
    return typeof tag === "string" && /^v2\.\d{1,4}\.\d{1,4}$/.test(tag);
  } catch {
    return false;
  }
}

export function readKeptV2(app: string): Record<string, unknown> | undefined {
  if (!keptIsV2(app)) return undefined;
  try {
    const st = lstatSync(join(keptAppOf(app), "taskbox.json"));
    if (!st.isFile() || st.size > V2_SETTINGS_MAX) return undefined;
    const v = safeParse(readFileSync(join(keptAppOf(app), "taskbox.json"), "utf8"));
    return isObj(v) ? convertV2(v) : undefined;
  } catch {
    return undefined;
  }
}

export function readV2Copy(app: string, rootUid = 0): Record<string, unknown> | undefined {
  const r = readOwnedJson(v2SettingsPath(app), { owner: rootUid, max: V2_SETTINGS_MAX }, (v) => (isObj(v) ? v : update.stateNotObject));
  return r.kind === "ok" ? r.value : undefined;
}

export function hopSettings(app: string, rootUid = 0): Record<string, unknown> | undefined {
  return readV2Copy(app, rootUid) ?? readKeptV2(app);
}

export function writeV2Copy(app: string, doc: Record<string, unknown>, w: Pick<WriteRules, "chown" | "owner">): void {
  writeOwnedText(v2SettingsPath(app), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644, ...w });
}
