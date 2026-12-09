// Taskbox.app as the background process sees it: where it is, and which version it holds. Apple's own tools by
// full path, read only. Sparkle, inside the app, replaces it with a new release (app/Sources/Updates.swift).
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../run.ts";

// The pkg places the app here, owned by the user it was installed for, so Sparkle can replace it.
export const APP = "/Applications/Taskbox.app";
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
