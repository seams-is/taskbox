// Tidies what a removed feature left on a box: the netwatch LaunchDaemon, its jobs, records and rings, the _taskboxnet account and the logins record.
// root never walks a folder another account owns: that account empties it.
import { chownSync, existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { NET_USER } from "./access.ts";
import { LABEL_PREFIX } from "./settings/core.ts";
import type { Sys } from "./sys.ts";
import { update } from "./copy/index.ts";

export const NETWATCH_LABEL = `${LABEL_PREFIX}.netwatch`;
const BRIDGE_JOB = /^(local\.[a-z0-9.-]+\.netwatch\.bridge[0-9]{1,4}(\.capture)?)\.plist$/;
const SUDO = "/usr/bin/sudo";

export function retiredPaths(p: { guardState: string; guardPlist: string; projectState: string; loginsRecord: string; loginsSeen: string }) {
  const run = dirname(p.guardState);
  return {
    logins: [p.loginsRecord, `${p.loginsRecord}.new`, p.loginsSeen, `${p.loginsSeen}.new`],
    plist: join(dirname(p.guardPlist), `${NETWATCH_LABEL}.plist`),
    jobs: join(run, "taskbox-net"),
    record: join(run, "taskbox-netwatch.json"),
    rings: join(dirname(run), "taskbox-net"), // _taskboxnet's
    details: join(p.projectState, "net"), // the service's: a file per job
  };
}

const isDir = (path: string) => {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

export interface TidyDeps {
  sys: Sys;
  paths: { guardState: string; guardPlist: string; projectState: string; loginsRecord: string; loginsSeen: string; service: string; accountsRecord: string };
  chown?: (path: string, uid: number, gid: number) => void;
  rootUid?: number;
}

export async function tidyRetired(d: TidyDeps): Promise<string[]> {
  const r = retiredPaths(d.paths);
  const done: string[] = [];
  const bootout = (label: string) => d.sys.run("/bin/launchctl", ["bootout", `system/${label}`], { timeoutMs: 15_000 }).catch(() => undefined);
  if (existsSync(r.plist)) {
    await bootout(NETWATCH_LABEL);
    rmSync(r.plist, { force: true });
    done.push(update.retiredDaemon);
  }
  if (isDir(r.jobs)) {
    let names: string[] = [];
    try {
      names = readdirSync(r.jobs);
    } catch {}
    for (const n of names) {
      const label = BRIDGE_JOB.exec(n)?.[1];
      if (label) await bootout(label);
    }
    rmSync(r.jobs, { recursive: true, force: true });
    done.push(update.retiredBridgeJobs);
  }
  if (existsSync(r.record)) {
    rmSync(r.record, { force: true });
    done.push(update.retiredRecord);
  }
  if (r.logins.some((f) => existsSync(f))) {
    for (const f of r.logins) rmSync(f, { force: true });
    done.push(update.retiredLogins);
  }
  for (const [dir, user, what] of [
    [r.rings, NET_USER, update.retiredRings],
    [r.details, d.paths.service, update.retiredDetails],
  ] as const) {
    if (!isDir(dir)) continue;
    await d.sys.run(SUDO, ["-n", "-u", user, "--", "/usr/bin/find", dir, "-mindepth", "1", "-delete"], { timeoutMs: 60_000 }).catch(() => undefined);
    try {
      rmdirSync(dir);
      done.push(what);
    } catch {}
  }
  if (!isDir(r.rings)) done.push(...(await dropNetAccount(d)));
  return done;
}

// _taskboxnet and its group, once nothing runs as it: only the account the record names as taskbox's, with the IDs it was made with, and only the group the record names.
// An account someone else made under that name is left alone.
async function dropNetAccount(d: TidyDeps): Promise<string[]> {
  const a = await import("./accounts.ts");
  const rec = a.readRecord(d.paths.accountsRecord);
  const m = rec.made[NET_USER];
  const g = rec.groups?.[NET_USER];
  if (m?.role !== "net" && !(g && !m)) return [];
  const done: string[] = [];
  let changed = false;
  if (m?.role === "net") {
    const running = await d.sys.run("/usr/bin/pgrep", ["-U", String(m.uid)], { timeoutMs: 5_000 }).catch(() => ({ code: -1 }));
    if (running.code !== 1) return [];
    const now = await a.lookup(d.sys, NET_USER);
    if (now === "unknown") return [];
    if (now !== "gone") {
      if (!(await a.stillMade(d.sys, NET_USER, m))) return [];
      await d.sys.run("/usr/bin/dscl", [".", "-delete", `/Users/${NET_USER}`], { timeoutMs: 10_000 }).catch(() => undefined);
      if ((await a.lookup(d.sys, NET_USER)) !== "gone") return [];
      done.push(update.retiredAccount(NET_USER));
    }
    delete rec.made[NET_USER];
    changed = true;
  }
  if (g && !(await a.removeGroup(d.sys, { made: {}, groups: { [NET_USER]: g } }, NET_USER))) {
    delete rec.groups![NET_USER];
    changed = true;
    done.push(update.retiredGroup(NET_USER));
  }
  const chown = d.chown ?? ((p: string, u: number, gid: number) => void (process.getuid?.() === 0 && chownSync(p, u, gid)));
  if (changed) a.writeRecord({ chown, ...(d.rootUid !== undefined ? { rootUid: d.rootUid } : {}) }, d.paths.accountsRecord, rec);
  return done;
}
