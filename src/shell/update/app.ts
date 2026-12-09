// Taskbox.app as the background process sees it: where it is, and which version it holds. Apple's own tools by
// full path, read only. Sparkle, inside the app, replaces it with a new release (app/Sources/Updates.swift).
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../run.ts";

// The pkg places the app here, owned by the user it was installed for, so Sparkle can replace it.
export const APP = "/Applications/Taskbox.app";
export const PLUTIL = "/usr/bin/plutil";
export const CODESIGN = "/usr/bin/codesign";

// The version a Contents folder holds, from its Info.plist.
export async function versionIn(run: Runner, contents: string): Promise<string | undefined> {
  if (!existsSync(join(contents, "Info.plist"))) return undefined;
  const r = await run([PLUTIL, "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(contents, "Info.plist")], { limitMs: 10_000, maxBytes: 4_096 });
  const v = r.stdout.trim();
  return r.code === 0 && /^[0-9][0-9A-Za-z.-]{0,40}$/.test(v) ? v : undefined;
}

// The Developer ID team that signs taskbox's releases. The release run refuses a Developer ID of any other team
// (release/ci-keychain.sh), and Sparkle takes an update signed by the same team as the app it replaces.
export const TEAM = "SY8YRQ698D";
