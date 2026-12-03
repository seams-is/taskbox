import { type Accounts } from "../access.ts";
import type { KeyChange } from "../approver.ts";
import { type EngineName, ENGINES } from "../vm.ts";
import { checkAccounts } from "./accounts.ts";
import { type AdminSsh, adminSshProblem } from "./adminssh.ts";
import { type AwaySettings, checkAway } from "./away.ts";
import { type BudgetSettings, checkKind, checkLabels, checkSizes, IMAGE_PIN, type Kind, type KindSettings, type SizeSettings, V2_MAX_SLOTS, DEFAULT_TURN_IDLE_MINUTES } from "./kinds.ts";
import { checkRunnerApp, type RunnerAppSettings } from "./connect.ts";
import { checkScheduling, type ClassRule, type SourceSettings, type Timings } from "./scheduling.ts";
import { checkTools, type ToolsSettings } from "../tools/settings.ts";
import { checkKeys, type KeysSettings } from "./keys.ts";
import { checkWorkspaces, type WorkspaceSettings } from "./workspaces.ts";
import { checkUpdate, type UpdateSettings } from "./update.ts";
import { settings } from "../copy/index.ts";

export interface Config extends BudgetSettings {
  org: string;
  repo: string;
  releaseRepo?: string;
  publicRepo?: string;
  project: string;
  previousLabelPrefix?: string;
  appId: number;
  runnerGroup: string;
  jobsFrom: string; // the one repository the runner group may list
  label: string;
  mergeLabel?: string;
  labels?: string[];
  runnerNamePrefix: string;
  image: string;
  imageName?: string;
  // Always 1: an older update reads the next taskbox.json with rules that refuse anything else.
  slots: number;
  vmsAtOnce?: number;
  // A job's own time limit, and its ceiling 10 min later. The loop can't read a job's
  // timeout-minutes from GitHub, so every box job sets one at or under this.
  jobTimeoutMinutes: number;
  vmMaxHours: number;
  minFreeDiskGB: number;
  imageGB?: number;
  vmCpus: number;
  vmMemoryMB: number;
  maxAtOnce?: number;
  sizes?: SizeSettings[];
  warmSize?: string;
  // Whether a box-check job has shown that a VM start leaves the guard's pf rules in place. Until
  // then a start that took them away stops VMs while Screen Sharing is on.
  vmnetPfProven?: boolean;
  // Every account taskbox uses, by role. Tailscale SSH logs in as accounts.agent, Screen Sharing is for
  // accounts.people only, and pf keeps port 5900 to tailscaled's interface.
  accounts: Accounts;
  // The admin's approver key turns workspaces on, with one pool account. The box trusts it only once it
  // is pinned at the box (approver.ts). approverKeyChange is the old key's signed statement naming a new one.
  approverKey?: string; // shape only, not trust: approver.ts trustedKey decides
  approverKeyChange?: KeyChange;
  screenSharingUsers?: string[];
  tailscaleTun?: string; // tailscaled's --tun: a fixed utun number, so pf can name it
  adminSsh?: AdminSsh;
  tailnetTag?: string;
  linux?: KindSettings;
  turnIdleMinutes?: number;
  quietTurnMinutes?: number;
  actionsAppId?: number;
  sources?: SourceSettings[];
  runnerApp?: RunnerAppSettings;
  settingsRepo?: string;
  settingsIn?: { sha: string; held: string[]; overlayKeys: string[]; overlayProblem?: string; unknown: string[] };
  boxKeys?: string[];
  boxProblem?: string;
  boxIgnored?: string[];
  classes?: ClassRule[];
  timings?: Partial<Timings>;
  away?: Partial<AwaySettings>;
  engine?: EngineName;
  tools?: ToolsSettings;
  workspaces?: Partial<Omit<WorkspaceSettings, "sizes">> & { sizes?: Partial<Record<"light" | "heavy" | "whole", object>> };
  keys?: KeysSettings;
  update?: Partial<UpdateSettings>;
  kind?: Kind;
  base?: Config;
}

export const LABEL_PREFIX = "local.taskbox";
export const LABEL_PREFIX_SHAPE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const GITHUB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const PROJECT_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const SET_BY_TASKBOX = ["kind", "base", "boxKeys", "boxProblem", "boxIgnored", "settingsIn"];

export function checkConfig(c: Config, warn: (line: string) => void = () => {}): Config {
  if (!Number.isInteger(c.appId) || c.appId <= 0) throw new Error(settings.noAppIdYet);
  if (typeof c.org !== "string" || !GITHUB_NAME.test(c.org)) throw new Error(settings.orgName);
  if (typeof c.repo !== "string" || !GITHUB_NAME.test(c.repo)) throw new Error(settings.repoName);
  if ("releaseRepo" in c && (typeof c.releaseRepo !== "string" || !GITHUB_NAME.test(c.releaseRepo))) throw new Error(settings.releaseRepoName);
  if ("publicRepo" in c && (typeof c.publicRepo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(c.publicRepo))) throw new Error(settings.publicRepoName);
  if (typeof c.jobsFrom !== "string" || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(c.jobsFrom)) throw new Error(settings.jobsFromName);
  if (typeof c.project !== "string" || !PROJECT_NAME.test(c.project)) throw new Error(settings.projectName);
  if ("previousLabelPrefix" in c && (typeof c.previousLabelPrefix !== "string" || !LABEL_PREFIX_SHAPE.test(c.previousLabelPrefix) || c.previousLabelPrefix === LABEL_PREFIX)) {
    throw new Error(settings.previousLabelPrefix(LABEL_PREFIX));
  }
  if (c.slots !== 1) throw new Error(settings.slotsStays);
  if ("vmsAtOnce" in c && (!Number.isInteger(c.vmsAtOnce) || c.vmsAtOnce! < 1 || c.vmsAtOnce! > V2_MAX_SLOTS)) throw new Error(settings.vmsAtOnce(V2_MAX_SLOTS));
  if (typeof c.image !== "string" || !IMAGE_PIN.test(c.image)) {
    throw new Error(settings.imagePinned);
  }
  if (!Number.isInteger(c.jobTimeoutMinutes) || c.jobTimeoutMinutes < 5 || c.jobTimeoutMinutes > 300) throw new Error(settings.jobTimeoutMinutes);
  checkKind(c, "");
  if ("linux" in c) {
    if (!c.linux || typeof c.linux !== "object" || Array.isArray(c.linux)) throw new Error(settings.linuxKind);
    checkKind(c.linux, "linux.");
    if (c.linux.label === c.label) throw new Error(settings.eachKindLabel);
    if (c.linux.image === c.image) throw new Error(settings.eachKindImage);
  }
  const labels = [c.label, c.mergeLabel, c.linux?.label, c.linux?.mergeLabel].filter((l) => l !== undefined);
  if (new Set(labels).size !== labels.length) throw new Error(settings.labelsDiffer);
  checkSizes(c);
  checkLabels(c);
  checkScheduling(c, warn);
  checkRunnerApp(c);
  if ("settingsRepo" in c && (typeof c.settingsRepo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(c.settingsRepo))) throw new Error(settings.settingsRepoName);
  checkAway(c, warn);
  checkTools(c);
  checkWorkspaces(c);
  checkKeys(c);
  checkUpdate(c);
  if ("turnIdleMinutes" in c && (!Number.isInteger(c.turnIdleMinutes) || c.turnIdleMinutes! < 1 || c.turnIdleMinutes! > 60)) throw new Error(settings.turnIdleMinutes);
  if ("quietTurnMinutes" in c && (!Number.isInteger(c.quietTurnMinutes) || c.quietTurnMinutes! < (c.turnIdleMinutes ?? DEFAULT_TURN_IDLE_MINUTES) || c.quietTurnMinutes! > 240)) throw new Error(settings.quietTurnMinutes);
  if ("engine" in c && !(ENGINES as readonly unknown[]).includes(c.engine)) throw new Error(settings.engineOneOf(ENGINES.join(", ")));
  if ("actionsAppId" in c && (!Number.isInteger(c.actionsAppId) || c.actionsAppId! <= 0 || c.actionsAppId === c.appId)) throw new Error(settings.actionsAppId);
  if (SET_BY_TASKBOX.some((k) => k in c)) throw new Error(settings.kindSetByTaskbox(SET_BY_TASKBOX.slice(2).join(", ")));
  for (const k of ["holdUsers", "holdMaxHours", "remoteHoldHoursPerDay"]) if (k in c) throw new Error(settings.holdShareGone(k));
  if ("softnetBlock" in c) throw new Error(settings.softnetBlockGone);
  if ("noVMWhileLoggedIn" in c) throw new Error(settings.noVMWhileLoggedInGone);
  checkAccounts(c);
  if ("adminSsh" in c) {
    const why = adminSshProblem(c.adminSsh, c.accounts);
    if (why) throw new Error(settings.taskboxJsonWhy(why));
  }
  if ("tailscaleTun" in c && (typeof c.tailscaleTun !== "string" || !/^utun\d{1,3}$/.test(c.tailscaleTun))) {
    throw new Error(settings.tailscaleTun);
  }
  return c;
}

export function releaseRepoOf(cfg: Pick<Config, "repo" | "releaseRepo">): string {
  return cfg.releaseRepo ?? cfg.repo;
}

export function assetUrl(cfg: Pick<Config, "org" | "repo" | "releaseRepo">, id: number): string {
  return `https://api.github.com/repos/${cfg.org}/${releaseRepoOf(cfg)}/releases/assets/${id}`;
}
