import type { Config } from "./core.ts";
import { settings } from "../copy/index.ts";

export interface RunnerAppSettings {
  appId: number;
  app: string;
}

export function checkRunnerApp(c: Config): void {
  if (!("runnerApp" in c)) return;
  const r = c.runnerApp as unknown;
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(settings.runnerAppShape);
  const o = r as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "appId" && k !== "app") throw new Error(settings.runnerAppNoSetting(k.slice(0, 30)));
  if (!Number.isSafeInteger(o.appId) || (o.appId as number) <= 0) throw new Error(settings.runnerAppId);
  if (typeof o.app !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.app)) throw new Error(settings.runnerAppSlug);
  const s = (c.sources ?? [])[0];
  if (s?.type === "github-actions" && s.appId === o.appId) throw new Error(settings.runnerAppTwoApps);
}

export const runnerAppId = (cfg: Pick<Config, "appId" | "runnerApp">): number => cfg.runnerApp?.appId ?? cfg.appId;

export const settingsRepoOf = (cfg: Pick<Config, "org" | "repo"> & { settingsRepo?: unknown }): string => (typeof cfg.settingsRepo === "string" && cfg.settingsRepo.includes("/") ? cfg.settingsRepo : `${cfg.org}/${cfg.repo}`);
