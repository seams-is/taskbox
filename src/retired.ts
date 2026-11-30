// What a feature taskbox no longer has left on a box, and the tidy that takes it away. Network
// capture ran netwatch, a root LaunchDaemon, which started a capture and a parser for each VM
// bridge. It kept bridge jobs and FIFOs in a folder under /var/run, a record beside it, rings in
// _taskboxnet's own folder and a file per job in the service's, and ran as the _taskboxnet account,
// which goes too once nothing runs as it. The logins display kept a record of
// Tailscale SSH logins, root's, in two files. Each install, the guard's keeping
// pass after an update, the move from v2.6.1 and remove call tidyRetired. Once the box is clean it
// does nothing. root never walks a folder another account owns: that account empties it.
import { chownSync, existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { NET_USER } from "./access.ts";
import { LABEL_PREFIX } from "./settings/core.ts";
import type { Sys } from "./sys.ts";

export const NETWATCH_LABEL = `${LABEL_PREFIX}.netwatch`;
const BRIDGE_JOB = /^(local\.[a-z0-9.-]+\.netwatch\.bridge[0-9]{1,4}(\.capture)?)\.plist$/;
const SUDO = "/usr/bin/sudo";

export function retiredPaths(p: { guardState: string; guardPlist: string; projectState: string; loginsRecord: string; loginsSeen: string }) {
  const run = dirname(p.guardState); // .../private/var/run
  return {
    logins: [p.loginsRecord, `${p.loginsRecord}.new`, p.loginsSeen, `${p.loginsSeen}.new`], // root's
    plist: join(dirname(p.guardPlist), `${NETWATCH_LABEL}.plist`),
    jobs: join(run, "taskbox-net"), // root's: each bridge's two plists and its FIFO
    record: join(run, "taskbox-netwatch.json"), // root's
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

// What it took away, for a log line. Nothing throws: what is left is tried again next time.
export async function tidyRetired(d: TidyDeps): Promise<string[]> {
  const r = retiredPaths(d.paths);
  const done: string[] = [];
  const bootout = (label: string) => d.sys.run("/bin/launchctl", ["bootout", `system/${label}`], { timeoutMs: 15_000 }).catch(() => undefined);
  if (existsSync(r.plist)) {
    await bootout(NETWATCH_LABEL);
    rmSync(r.plist, { force: true });
    done.push("network capture's daemon");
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
    done.push("network capture's bridge jobs");
  }
  if (existsSync(r.record)) {
    rmSync(r.record, { force: true });
    done.push("network capture's record");
  }
  if (r.logins.some((f) => existsSync(f))) {
    for (const f of r.logins) rmSync(f, { force: true });
    done.push("the record of Tailscale SSH logins");
  }
  // Each folder is emptied by its own account, then root takes the empty folder.
  for (const [dir, user, what] of [
    [r.rings, NET_USER, "network capture's rings"],
    [r.details, d.paths.service, "jobs' network records"],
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

// _taskboxnet and its group, once nothing runs as it: only the account the record names as
// taskbox's, with the IDs it was made with, and only the group the record names. Each leaves the
// record once it is gone. An account someone else made under that name is left alone.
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
      done.push(`the account ${NET_USER}`);
    }
    delete rec.made[NET_USER];
    changed = true;
  }
  if (g && !(await a.removeGroup(d.sys, { made: {}, groups: { [NET_USER]: g } }, NET_USER))) {
    delete rec.groups![NET_USER];
    changed = true;
    done.push(`the group ${NET_USER}`);
  }
  const chown = d.chown ?? ((p: string, u: number, gid: number) => void (process.getuid?.() === 0 && chownSync(p, u, gid)));
  if (changed) a.writeRecord({ chown, ...(d.rootUid !== undefined ? { rootUid: d.rootUid } : {}) }, d.paths.accountsRecord, rec);
  return done;
}
