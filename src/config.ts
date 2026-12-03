// Paths, pins, launchd's names and the safe state readers, and the settings from src/settings/ under
// the names every caller imports. Paths take a root so tests run in a temp folder.
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { POOL_USER, validateAccounts } from "./access.ts";
import { LABEL_PREFIX, PROJECT_NAME } from "./settings/core.ts";
import { readInForce, settingsFilesForApp } from "./settings/inforce.ts";
import { hopSettings } from "./migrate/v2settings.ts";
import { settings as settingsText } from "./copy/index.ts";

export { type AwaySettings, awayOf, checkAway, DEFAULT_AWAY, PUBLIC_ADDRESS_SOURCES, type PublicAddressSource, RESTART_PLANS, type RestartPlan } from "./settings/away.ts";
export { DEFAULT_WORKSPACES, type WorkspaceSettings, workspacesOf } from "./settings/workspaces.ts";
export { assetUrl, checkConfig, type Config, LABEL_PREFIX, PROJECT_NAME, releaseRepoOf } from "./settings/core.ts";
export { TAILNET_TAG_SHAPE } from "./settings/accounts.ts";
export { allLabelsFor, ANY_LABEL, type Budget, budgetOf, bySize, capOf, DEFAULT_QUIET_TURN_MINUTES, DEFAULT_SIZE, DEFAULT_TURN_IDLE_MINUTES, forKind, forSize, keepsOf, type Kind, kindCapOf, KIND_WORD, kindOfLabel, type KindSettings, kindsOf, labelsFor, MACOS_MAX, MAX_SLOTS, mergeLabels, pathsForKind, RUNNER_DEFAULT_LABELS, runnerDefaults, type Size, sizeOf, sizesOf, sizeWord, smallestSize, vmsAtMostOf, warmSizeOf } from "./settings/kinds.ts";
export { loadConfig, loadConfigFrom } from "./settings/layers.ts";
export { CLASS_NAME, checkScheduling, type ClassRule, DEFAULT_TIMINGS, type LabelMatch, type ServedRepo, servedRepos, sourceAppId, sourceKeyPath, sourceOf, type SourceSettings, type Timings, timingsOf, withSourceKey } from "./settings/scheduling.ts";

export const DEFAULT_TUN = "utun99";
export const REMOTE_SHELL = "/opt/taskbox/bin/taskbox-shell";
export const GATE_SHELL = "/opt/taskbox/bin/taskbox-gate";
export const TAILNET_TAG = "tag:taskbox";
export const tagOf = (c: { tailnetTag?: string }): string => c.tailnetTag ?? TAILNET_TAG;

export interface Pin {
  version: string;
  url: string;
  sha256: string;
}

export interface Versions {
  bun: Pin;
  tart: Pin;
  softnet: Pin;
  runner: Pin;
  runnerLinux?: Pin;
  // A .tar.gz of tailscale and tailscaled attached to a release of taskbox's own repo as the asset with this ID, with each binary's SHA-256 checked after it is unpacked.
  // A missing asset stops the install. url is the same asset's address; when present it must match.
  tailscale?: { version: string; asset: number; url?: string; sha256: string; files?: { tailscale?: string; tailscaled?: string } };
}

// A state file the service (or a job that reached it) could have replaced, read by root during update and undo: no symlink followed,
// no blocking on a pipe, capped in size, only a JSON object. oneLink false is for a file in a folder only root writes, where a second name gives nobody more.
export function readStateJson<T extends object>(path: string, maxBytes = 1_000_000, oneLink = true): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    // One link only: the service can't hard-link a file it can't read into its own folder for root to parse.
    if (!st.isFile() || (oneLink && st.nlink !== 1) || st.size > maxBytes) return undefined;
    const v: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function readStateTail(path: string, maxBytes = 2_000_000): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return "";
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return "";
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, st.size - len);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export type BoxNames = { project: string; service: string; agent?: string };

export function boxNames(dir: string, rootUid = 0): BoxNames {
  let c: unknown;
  const f = readInForce(settingsFilesForApp(dir), rootUid);
  if (f.kind === "ok") c = f.value.doc;
  else {
    try {
      c = readJson<unknown>(join(dir, "taskbox.json"));
    } catch {
      c = existsSync(join(dir, "taskbox.json")) ? undefined : hopSettings(dir, rootUid);
      if (!c) throw new Error(settingsText.taskboxJsonUnreadable);
    }
  }
  const o = c && typeof c === "object" ? (c as { project?: unknown; accounts?: unknown }) : {};
  if (typeof o.project !== "string" || !PROJECT_NAME.test(o.project)) throw new Error(settingsText.taskboxJsonNoProject);
  if (o.accounts === undefined) throw new Error(settingsText.taskboxJsonNoService);
  const a = validateAccounts(o.accounts);
  return { project: o.project, service: a.service, ...(a.agent !== undefined ? { agent: a.agent } : {}) };
}

export function loadVersions(dir: string): Versions {
  return readJson<Versions>(join(dir, "versions.json"));
}

// A bootout returns at once and the job stays listed while its process exits; a minute covers a hung launchctl.
export const LAUNCHCTL_MS = 60_000;
export const AGENT_LABEL = `${LABEL_PREFIX}.loop`;
export const TAILSCALED_LABEL = `${LABEL_PREFIX}.tailscaled`;
export const GUARD_LABEL = `${LABEL_PREFIX}.guard`;
// Root's folder that only root and the service account may enter, so no other account, a workspace's pool account included, reaches tailscaled's local API.
export const TAILSCALE_SOCKET = "/var/run/taskbox-tailscale/tailscaled.socket";
export const OLD_TAILSCALE_SOCKET = "/var/run/taskbox-tailscaled.socket";

export function previousLabels(prefix: string): { loop: string; guard: string; tailscaled: string } {
  return { loop: `${prefix}.loop`, guard: `${prefix}.guard`, tailscaled: `${prefix}.tailscaled` };
}

export interface Paths {
  opt: string;
  app: string;
  bin: string;
  bun: string;
  tart: string;
  softnet: string;
  runnerTarball: string;
  runnerTarballLinux: string;
  installed: string;
  pathsD: string;
  commandLink: string;
  agentPlist: string;
  guardPlist: string;
  tailscaledPlist: string;
  tailscaledEnvFile: string;  // tailscaled reads its switches from it, so it must not exist
  tailscale: string;
  tailscaleSocket: string;
  tailscaleSocketDir: string;  // root's, 700, with an access entry for the service account
  oldTailscaleSocket: string;
  tailscaleState: string;  // root's alone
  guardState: string;
  loopWatchState: string;
  guardLog: string;  // root writes, anyone reads
  tailscaledLog: string;  // root's, group admin, 640, kept under 2 MB by the guard
  loginsRecord: string;
  loginsSeen: string;
  shared: string;
  installId: string;  // root's, read-only, made once
  accountsRecord: string;
  boxSettings: string;
  agentHome?: string;  // root's and empty
  approverPin: string;  // root's, the approver key the box trusts
  poolRecord: string;
  poolHome: string;  // mode 700
  workspaces: string;  // root's, 644, the guard its only writer
  verifyTmp: string;  // root's, 755, where ssh-keygen as nobody reads a signature
  cronDeny: string;
  atDeny: string;
  cronAllow: string;
  atAllow: string;
  jobsFile: string;
  rmPlist: string;
  vncPassword: string;
  service: string;
  agent?: string;
  serviceHome: string;
  state: string;
  project: string;
  projectState: string;
  prev: string;  // root's link to the old install, kept for rollback
  key: string;  // oldKey while runner.pem is missing
  oldKey: string;
  actionsKeyDir: string;  // root's, 755, outside every install folder
  actionsKey: string;  // the service's, mode 600, Actions read on jobsFrom only
  log: string;
  loopState: string;
  pull: string;
  pullLinux: string;
  tartHome: string;
}

export function paths(root: string, box: BoxNames): Paths {
  const { project, service, agent } = box;
  if (!PROJECT_NAME.test(project)) throw new Error(settingsText.projectNameBad(project.replace(/[^\x20-\x7e]/g, "").slice(0, 30)));
  validateAccounts({ service, ...(agent !== undefined ? { agent } : {}) });
  const opt = join(root, "opt/taskbox");
  const serviceHome = join(root, "Users", service);
  const state = join(serviceHome, ".taskbox");
  const proj = join(state, project);
  return {
    opt,
    app: join(opt, "app"),
    bin: join(opt, "bin"),
    bun: join(opt, "bin/bun"),
    tart: join(opt, "bin/tart.app/Contents/MacOS/tart"),
    softnet: join(opt, "softnet/softnet"),
    runnerTarball: join(opt, "runner/actions-runner.tar.gz"),
    runnerTarballLinux: join(opt, "runner/actions-runner-linux.tar.gz"),
    installed: join(opt, "installed.json"),
    pathsD: join(root, "etc/paths.d/taskbox"),
    commandLink: join(root, "usr/local/bin/taskbox"),
    agentPlist: join(root, "Library/LaunchAgents", `${AGENT_LABEL}.plist`),
    guardPlist: join(root, "Library/LaunchDaemons", `${GUARD_LABEL}.plist`),
    tailscaledPlist: join(root, "Library/LaunchDaemons", `${TAILSCALED_LABEL}.plist`),
    tailscaledEnvFile: join(root, "private/etc/tailscale/tailscaled-env.txt"),
    tailscale: join(opt, "bin/tailscale"),
    tailscaleSocket: join(root, "private", TAILSCALE_SOCKET),
    tailscaleSocketDir: join(root, "private", dirname(TAILSCALE_SOCKET)),
    oldTailscaleSocket: join(root, "private", OLD_TAILSCALE_SOCKET),
    tailscaleState: join(root, "private/var/db/taskbox-tailscale"),
    guardState: join(root, "private/var/run/taskbox-guard.json"),
    loopWatchState: join(root, "private/var/run/taskbox-loopwatch.json"),
    guardLog: join(root, "private/var/log/taskbox-guard.log"),
    tailscaledLog: join(root, "private/var/log/taskbox-tailscaled.log"),
    loginsRecord: join(root, "private/var/log/taskbox-logins.json"),
    loginsSeen: join(root, "private/var/db/taskbox-logins.json"),
    shared: join(root, "opt/taskbox-state", project),
    installId: join(root, "opt/taskbox-state/install-id"),
    accountsRecord: join(root, "opt/taskbox-state/accounts.json"),
    boxSettings: join(root, "opt/taskbox-state/box.json"),
    approverPin: join(root, "opt/taskbox-state/approver.json"),
    poolRecord: join(root, "opt/taskbox-state/pool.json"),
    poolHome: join(root, "Users", POOL_USER),
    workspaces: join(root, "opt/taskbox-state/workspaces.json"),
    verifyTmp: join(root, "private/var/run/taskbox-verify"),
    cronDeny: join(root, "usr/lib/cron/cron.deny"),
    atDeny: join(root, "usr/lib/cron/at.deny"),
    cronAllow: join(root, "usr/lib/cron/cron.allow"),
    atAllow: join(root, "usr/lib/cron/at.allow"),
    ...(agent !== undefined ? { agent, agentHome: join(root, "private/var", `taskbox-${agent}`) } : {}),
    jobsFile: join(root, "opt/taskbox-state", project, "jobs.jsonl"),
    rmPlist: join(root, "Library/Preferences/com.apple.RemoteManagement.plist"),
    vncPassword: join(root, "Library/Preferences/com.apple.VNCSettings.txt"),
    service,
    serviceHome,
    state,
    project,
    projectState: proj,
    prev: `${opt}.prev`,
    // An update run by the old release leaves the key in the service's home, so it is read there until runner.pem is written.
    get key() {
      const runner = join(root, "opt/taskbox-keys/runner.pem");
      return !existsSync(runner) && existsSync(this.oldKey) ? this.oldKey : runner;
    },
    oldKey: join(state, "app-key.pem"),
    actionsKeyDir: join(root, "opt/taskbox-keys"),
    actionsKey: join(root, "opt/taskbox-keys/actions-key.pem"),
    log: join(proj, "loop.log"),
    loopState: join(proj, "loop-state.json"),
    pull: join(proj, "pull.json"),
    pullLinux: join(proj, "pull-linux.json"),
    tartHome: join(serviceHome, ".tart"),
  };
}

export interface Installed {
  commit: string;
  pr: number;
  title: string;
  mergedAt: string;
  tag?: string;
  installedAt: string;
  files: Record<string, string>;
  format?: number;
  release?: { repo: string; statement: string; signature: string; signer: string };
  v3Since?: string;
}
