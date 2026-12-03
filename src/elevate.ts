// A root command typed by an admin re-runs itself through sudo; anyone else is told to switch users,
// since sudo asks for the typing user's password. Both paths are fixed: nothing looks up PATH, and
// no environment passes through.
import { common } from "./copy/index.ts";
import type { Sys } from "./sys.ts";

export const TASKBOX = "/opt/taskbox/bin/taskbox";
export const SUDO = "/usr/bin/sudo";

export type Elevation = { say: string; argv?: string[] };

// Root parses the line again after the re-run.
export function elevation(path: string, rest: string[], admin: boolean): Elevation {
  if (!admin) return { say: common.switchToAdmin(path) };
  return { say: common.needsAdminPassword(path), argv: [SUDO, "-p", common.sudoPasswordPrompt, "--", TASKBOX, ...path.split(" "), ...rest] };
}

// dseditgroup says 0 for a member and 67 for a non-member. Anything else is "unknown", so checks fail closed.
export async function adminState(sys: Sys, user: string): Promise<"admin" | "standard" | "unknown"> {
  if (!/^[A-Za-z_][A-Za-z0-9._-]{0,31}$/.test(user)) return "unknown";
  const r = await sys.run("/usr/sbin/dseditgroup", ["-o", "checkmember", "-m", user, "admin"], { timeoutMs: 5_000 }).catch(() => ({ code: -1 }));
  return r.code === 0 ? "admin" : r.code === 67 ? "standard" : "unknown";
}

export async function isAdmin(sys: Sys, user: string): Promise<boolean> {
  if (!/^[A-Za-z_][A-Za-z0-9._-]{0,31}$/.test(user)) return false;
  const r = await sys.run("/usr/sbin/dseditgroup", ["-o", "checkmember", "-m", user, "admin"], { timeoutMs: 5_000 }).catch(() => ({ code: -1 }));
  return r.code === 0;
}

// No root needed: dscl reads the local directory as any user.
export async function adminsOf(sys: Sys): Promise<string[] | undefined> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", "/Groups/admin", "GroupMembership"], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "" }));
  if (r.code !== 0) return undefined;
  const m = /^GroupMembership:(.*)$/m.exec(r.stdout);
  return (m?.[1] ?? "").trim().split(/\s+/).filter((n) => /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/.test(n));
}
