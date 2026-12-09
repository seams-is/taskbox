// Taskbox.app as the updater sees it: where it is, which version a copy of its Contents holds, and who signed
// it. Apple's own tools by full path, read only.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../run.ts";
import { BUG } from "../report.ts";

// The pkg places the app here, owned by the user it was installed for, so the user can replace it.
export const APP = "/Applications/Taskbox.app";
export const PLUTIL = "/usr/bin/plutil";
export const CODESIGN = "/usr/bin/codesign";
export const PKGUTIL = "/usr/sbin/pkgutil";

const out = async (run: Runner, argv: string[]) => {
  const r = await run(argv, { limitMs: 60_000, maxBytes: 256_000 });
  return { ok: r.code === 0, text: `${r.stdout}\n${r.stderr}` };
};

// The version a Contents folder holds, from its Info.plist.
export async function versionIn(run: Runner, contents: string): Promise<string | undefined> {
  if (!existsSync(join(contents, "Info.plist"))) return undefined;
  const r = await run([PLUTIL, "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(contents, "Info.plist")], { limitMs: 10_000, maxBytes: 4_096 });
  const v = r.stdout.trim();
  return r.code === 0 && /^[0-9][0-9A-Za-z.-]{0,40}$/.test(v) ? v : undefined;
}

// The Developer ID team that signs taskbox's releases: pinned here, never read from an app. Blank in a build
// that isn't a release (a test's, the VM self-test's): those are signed ad hoc and take only ad hoc builds. The
// release run refuses a Developer ID of any other team (release/ci-keychain.sh), so a release never takes an ad hoc build.
export const TEAM = "SY8YRQ698D";
export const SPCTL = "/usr/sbin/spctl";
const TEAM_ID = /^[A-Z0-9]{10}$/;
// Apple's requirement for a Developer ID application, of this team.
export const requirement = (team: string) =>
  `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`;

// Why a bundle isn't signed by team, or undefined when it is: sealed, signed with team's Developer ID, and
// accepted by Gatekeeper. With team "" only an ad hoc signature, sealed, passes.
export async function signatureProblem(run: Runner, bundle: string, team: string): Promise<string | undefined> {
  if (team) {
    if (!TEAM_ID.test(team)) return `taskbox pins the team "${team}", which isn't a Developer ID team. This is ${BUG}.`;
    if (!(await out(run, [CODESIGN, "--verify", "--deep", "--strict", "-R", `=${requirement(team)}`, bundle])).ok) return `its signature isn't sound, or isn't taskbox's Developer ID (team ${team})`;
    const g = await out(run, [SPCTL, "--assess", "--type", "execute", bundle]);
    return g.ok ? undefined : `Gatekeeper refuses it (${g.text.trim().replace(/\s+/g, " ").slice(0, 120)})`;
  }
  if (!(await out(run, [CODESIGN, "--verify", "--deep", "--strict", bundle])).ok) return "its signature isn't sound";
  const d = await out(run, [CODESIGN, "-dv", "--verbose=2", bundle]);
  const t = /^TeamIdentifier=(.+)$/m.exec(d.text)?.[1]?.trim();
  return d.ok && /^Signature=adhoc$/m.test(d.text) && (!t || t === "not set") ? undefined : "it isn't signed ad hoc, as a build that isn't a release is";
}

// The team that signed a pkg, "" when it isn't signed.
export async function pkgSignedBy(run: Runner, pkg: string): Promise<string | undefined> {
  const r = await out(run, [PKGUTIL, "--check-signature", pkg]);
  if (/Status: no signature/.test(r.text)) return "";
  if (!r.ok) return undefined;
  return /Developer ID Installer: .*\(([A-Z0-9]{10})\)/.exec(r.text)?.[1];
}

// A kept copy's Contents folder is named this, never "Contents": a folder holding Contents/Info.plist is an app
// to macOS, and SMAppService would start the agent from whichever copy of is.seams.taskbox it found.
export const KEPT = "Kept";

export interface Copy {
  dir: string; // the folder that holds it: dir/Kept
  version: string;
}

// The copies of the app's Contents kept beside it: the one swapped out by the last update, and any staged one.
// A folder's name says nothing: after a swap it holds the other version, so each is read for its version.
export async function copies(run: Runner, root: string): Promise<Copy[]> {
  if (!existsSync(root)) return [];
  const found: Copy[] = [];
  for (const n of readdirSync(root)) {
    if (n.startsWith(".")) continue;
    const v = await versionIn(run, join(root, n, KEPT));
    if (v) found.push({ dir: join(root, n), version: v });
  }
  return found;
}
