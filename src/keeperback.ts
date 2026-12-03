// The GitHub key keeper's daemon, put back by the guard when the box holds App keys and the daemon is gone.
// An undo before v3.0.0-rc.8 booted out every local.taskbox.* daemon but the guard's few, the keeper too, and
// removed its plist. The loop's GitHub calls then failed as "network", and no update put it back.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { uidOf } from "./accounts.ts";
import { LAUNCHCTL_MS, type Paths } from "./config.ts";
import { writeOwnedText } from "./core/rootfile.ts";
import { type Asker, askerFor, brokerHere } from "./broker.ts";
import { BROKER_ACCOUNT, BROKER_LABEL, GUARDWATCH_LABEL, keeperNeeded, runningPid, watchPaths } from "./guardwatch.ts";
import { brokerPathsOf } from "./keys.ts";
import { BUG } from "./bug.ts";
import type { Sys } from "./sys.ts";
import { github as words } from "./copy/index.ts";

export interface KeeperDeps {
  sys: Sys;
  p: Paths;
  rootUid?: number;
  chown?: (path: string, uid: number, gid: number) => void;
}

const HELD = /^(runner|source)-[1-9][0-9]{0,11}\.pem$/;
export function holdsKeys(p: Pick<Paths, "loginsSeen">): boolean {
  try {
    return readdirSync(brokerPathsOf(p).keys).some((n) => HELD.test(n));
  } catch {
    return false;
  }
}

const isFile = (path: string) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

// { did } when it put the daemon back, { problem } when it couldn't, {} when there was nothing to do.
// A plist that is there but not loaded is left for one pass, so an update's own reload is never raced:
// unloaded says whether it was so on the pass before.
export async function keeperBack(d: KeeperDeps, unloaded = false): Promise<{ did?: string; problem?: string; unloaded?: true }> {
  if (typeof d.p.loginsSeen !== "string" || !keeperNeeded(brokerPathsOf(d.p).keys, d.p.boxSettings, d.rootUid ?? 0)) return {};
  const plist = watchPaths(d.p).brokerPlist;
  const loaded = (await d.sys.run("/bin/launchctl", ["print", `system/${BROKER_LABEL}`], { timeoutMs: LAUNCHCTL_MS }).catch(() => ({ code: 1 }))).code === 0;
  if (loaded && isFile(plist)) return {};
  // A disabled label never loads, at boot or by bootstrap: it is enabled first, at once.
  const off = await d.sys.run("/bin/launchctl", ["print-disabled", "system"], { timeoutMs: LAUNCHCTL_MS }).catch(() => ({ code: 1, stdout: "" }));
  const disabled = new RegExp(`"${BROKER_LABEL.replace(/\./g, "\\.")}" => (disabled|true)`).test(off.stdout);
  if (!loaded && isFile(plist) && !unloaded && !disabled) return { unloaded: true };
  if ((await uidOf(d.sys, BROKER_ACCOUNT).catch(() => undefined)) === undefined) return { problem: words.keeperBackNoAccount(BROKER_ACCOUNT) };
  let text: string;
  try {
    text = readFileSync(join(d.p.app, "launchd", `${BROKER_LABEL}.plist`), "utf8");
  } catch {
    return { problem: words.keeperBackNoPlist(BUG) };
  }
  writeOwnedText(plist, text, { mode: 0o644, owner: d.rootUid ?? 0, ...(d.chown ? { chown: d.chown } : {}) });
  if (disabled) await d.sys.run("/bin/launchctl", ["enable", `system/${BROKER_LABEL}`], { timeoutMs: LAUNCHCTL_MS }).catch(() => undefined);
  if (loaded) await d.sys.run("/bin/launchctl", ["bootout", `system/${BROKER_LABEL}`], { timeoutMs: LAUNCHCTL_MS }).catch(() => undefined);
  let boot = { code: -1, stderr: "" };
  for (let i = 0; i < 3 && boot.code !== 0; i++) {
    if (i) await d.sys.sleep(2000);
    boot = await d.sys.run("/bin/launchctl", ["bootstrap", "system", plist], { timeoutMs: LAUNCHCTL_MS }).catch(() => ({ code: -1, stderr: "" }));
  }
  if (boot.code !== 0) return { problem: words.keeperBackNotLoaded(boot.stderr.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 100) || String(boot.code)) };
  return { did: words.keeperBackDid };
}

// Undo's last steps when it goes back to a v3 install: guardwatch and the key keeper start again on the
// kept install's own plists and code, so the loop never talks to a keeper of the release it left.
// A keeper's plist that an older undo removed comes back too, while the box holds App keys.
export async function restartKept(d: KeeperDeps, kept: string, labels: readonly string[]): Promise<{ did: string[]; missed: string[] }> {
  const w = watchPaths(d.p);
  const out = { did: [] as string[], missed: [] as string[] };
  const plists: Record<string, string> = { [GUARDWATCH_LABEL]: w.plist, [BROKER_LABEL]: w.brokerPlist };
  for (const label of labels) {
    const plist = plists[label];
    if (!plist) continue;
    let text: string;
    try {
      text = readFileSync(join(kept, "app/launchd", `${label}.plist`), "utf8");
    } catch {
      continue;
    }
    if (!isFile(plist) && !(label === BROKER_LABEL && holdsKeys(d.p))) continue;
    writeOwnedText(plist, text, { mode: 0o644, owner: d.rootUid ?? 0, ...(d.chown ? { chown: d.chown } : {}) });
    await d.sys.run("/bin/launchctl", ["bootout", `system/${label}`], { timeoutMs: LAUNCHCTL_MS }).catch(() => undefined);
    let boot = { code: -1 };
    for (let i = 0; i < 3 && boot.code !== 0; i++) {
      if (i) await d.sys.sleep(2000);
      boot = await d.sys.run("/bin/launchctl", ["bootstrap", "system", plist], { timeoutMs: LAUNCHCTL_MS }).catch(() => ({ code: -1 }));
    }
    (boot.code === 0 ? out.did : out.missed).push(label === BROKER_LABEL ? words.keeperWhat : words.guardwatchWhat);
  }
  return out;
}

export const REACH_MS = 90_000;
const REACH_EVERY_MS = 3_000;

// GitHub's answer to the keeper's group-state ask, through root's socket. Any answer from GitHub, a refusal
// too, shows the box reaches it; only "network" and "timeout" don't. Nothing to ask while the box holds no keys.
export interface ReachDeps {
  sys: Pick<Sys, "sleep">;
  p: Pick<Paths, "loginsSeen">;
  ask?: Asker;
  here?: () => boolean;
  waitMs?: number;
}
export async function githubReach(d: ReachDeps): Promise<{ ok: true } | { ok: false; why: string } | undefined> {
  if (!holdsKeys(d.p)) return undefined;
  const socket = brokerPathsOf(d.p).guardSocket;
  const ask = d.ask ?? askerFor(socket);
  const here = d.here ?? (() => brokerHere(socket));
  const waitMs = d.waitMs ?? REACH_MS;
  let why: string = words.keeperSocketMissing;
  for (let waited = 0; ; waited += REACH_EVERY_MS) {
    if (here()) {
      const a = await ask({ ask: "group-state" }).catch((e: Error) => ({ ok: false as const, why: String(e?.message ?? e), class: "network" as const }));
      if (a.ok || (a.class !== "network" && a.class !== "timeout")) return { ok: true };
      why = a.why;
    }
    if (waited >= waitMs) return { ok: false, why: why.replace(/[^\x20-\x7e]/g, " ").slice(0, 120) };
    await d.sys.sleep(REACH_EVERY_MS);
  }
}

// What is wrong with the key keeper, as any user can see it, or undefined. A box with no runner App in its
// settings has no keeper. Another user's launchctl print may not read the daemon, so only root's counts there.
export async function keeperDown(c: { sys: Sys; paths: Paths; uid: number; rootUid?: number }): Promise<string | undefined> {
  if (!keeperNeeded(brokerPathsOf(c.paths).keys, c.paths.boxSettings, c.rootUid ?? 0)) return undefined;
  if (!isFile(watchPaths(c.paths).brokerPlist)) return words.keeperDaemonGone;
  const print = await c.sys.run("/bin/launchctl", ["print", `system/${BROKER_LABEL}`], { timeoutMs: LAUNCHCTL_MS }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  if (print.code === 0 ? runningPid(print.stdout) === undefined : c.uid === 0) return words.keeperStopped;
  return undefined;
}
export const KEEPER_FIX = words.keeperDownFix;
