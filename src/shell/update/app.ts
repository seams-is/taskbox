// Workshop.app as the background process sees it: where it is, and which version it holds. Apple's own tools by
// full path, read only. Sparkle, inside the app, replaces it with a new release (app/Sources/Updates.swift).
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../run.ts";
import { say } from "../../copy/copy.ts";

// The two places a release runs from. The pkg puts the app where its account can update it, owned by that
// account: Sparkle replaces an app with no admin only when the account may write the app's folder too. So
// ~/Applications for a standard account (or one that keeps Workshop there already), else /Applications.
export const SYSTEM_APP = "/Applications/Workshop.app";
export const homeApp = (home: string): string => join(home, "Applications", "Workshop.app");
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

// The Developer ID team that signs Workshop's releases. The release run refuses a Developer ID of any other team
// (release/ci-keychain.sh), and Sparkle takes an update signed by the same team as the app it replaces.
export const TEAM = "SY8YRQ698D";

// What the agent asks of the app it takes this Mac's person key from (keys.ts appPersonKey): Workshop, signed with
// a Developer ID certificate from Apple for Workshop's team, and whole (codesign --verify --strict also checks the
// app against its own designated requirement and every file it seals). The dev build's app holds a stand-in key
// (app/Sources/PersonKey.swift), so it is said explicitly and nothing is checked.
export const RELEASE_REQUIREMENT =
  `anchor apple generic and identifier "is.seams.workshop" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${TEAM}"`; // not copy: codesign's requirement language
export type AppTrust = "release" | "stand-in";

// Why the app at app isn't the release, signed by Workshop's team; undefined when it is (or is the dev build's).
export async function appProblem(run: Runner, app: string, trust: AppTrust): Promise<string | undefined> {
  if (trust === "stand-in") return undefined;
  if (!app) return say("key.no-app");
  const r = await run([CODESIGN, "--verify", "--strict", "-R", `=${RELEASE_REQUIREMENT}`, app], { limitMs: 60_000, maxBytes: 16_000 }).catch((e: Error) => ({ code: -1, stderr: e.message }));
  return r.code === 0 ? undefined : r.stderr.trim().split("\n").pop()?.slice(0, 200) || `codesign exit ${r.code}`; // not copy: codesign's own words
}
