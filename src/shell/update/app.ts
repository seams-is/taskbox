// Taskbox.app as the background process sees it: where it is, and which version it holds. Apple's own tools by
// full path, read only. Sparkle, inside the app, replaces it with a new release (app/Sources/Updates.swift).
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../run.ts";

// The two places a release runs from. The pkg puts the app where its account can update it, owned by that
// account: Sparkle replaces an app with no admin only when the account may write the app's folder too. So
// ~/Applications for a standard account (or one that keeps Taskbox there already), else /Applications.
export const SYSTEM_APP = "/Applications/Taskbox.app";
export const homeApp = (home: string): string => join(home, "Applications", "Taskbox.app");
export const installedApps = (home: string): string[] => [homeApp(home), SYSTEM_APP];

// The installed app: the copy in ~/Applications when there is one, else the one in /Applications.
export const installedApp = (home: string, exists: (p: string) => boolean = existsSync): string => (exists(homeApp(home)) ? homeApp(home) : SYSTEM_APP);
export const APP = installedApp(homedir());
export const PLUTIL = "/usr/bin/plutil";
export const CODESIGN = "/usr/bin/codesign";

// The version a Contents folder holds, from its Info.plist.
// Asked every turn, so plutil runs only when the plist's file has changed (a Sparkle update replaces it).
const versions = new Map<string, { stamp: string; v: string | undefined }>();
export async function versionIn(run: Runner, contents: string): Promise<string | undefined> {
  const plist = join(contents, "Info.plist");
  if (!existsSync(plist)) return undefined;
  const s = statSync(plist);
  const stamp = `${s.ino}:${s.size}:${s.mtimeMs}`;
  const kept = versions.get(plist);
  if (kept?.stamp === stamp) return kept.v;
  const r = await run([PLUTIL, "-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], { limitMs: 10_000, maxBytes: 4_096 });
  const v = r.stdout.trim();
  const found = r.code === 0 && /^[0-9][0-9A-Za-z.-]{0,40}$/.test(v) ? v : undefined;
  if (found) versions.set(plist, { stamp, v: found });
  return found;
}

// The Developer ID team that signs taskbox's releases. The release run refuses a Developer ID of any other team
// (release/ci-keychain.sh), and Sparkle takes an update signed by the same team as the app it replaces.
export const TEAM = "SY8YRQ698D";
