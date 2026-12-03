// Takes only an account pool.json records, by user ID, while it has that ID. Refuses while a workspace
// holds room in it or is ending, or any of its processes is left, and checks again after the yes.
import { BUG } from "../bug.ts";
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { uidOf } from "../accounts.ts";
import { readPoolRecord } from "../pin.ts";
import type { Sys } from "../sys.ts";
import { deleteMoved, moveAside, movedFor, type HandoverDeps } from "./handover.ts";
import { AGENT, type State } from "./model.ts";
import { readStateFile } from "./read.ts";
import { gb } from "./show.ts";
import { realClock } from "../clock.ts";
import { workspaces } from "../copy/index.ts";

const BUSY: readonly State[] = ["starting", "ready", "saving", "ending"];

export interface ClearDeps {
  sys: Sys;
  say(line: string): void;
  ask(prompt: string): Promise<string>;
  chown(path: string, uid: number, gid: number): void;
  state: string;
  poolRecord: string;
  usersDir: string;
  rootUid?: number;
  now?: () => number;
  lstat?: (path: string) => Stats;
}

type Target = { agent: string; user: string; uid: number; gid: number; home: string };

async function target(d: ClearDeps, agent: string): Promise<Target | { no: string }> {
  const root = d.rootUid ?? 0;
  if (!AGENT.test(agent)) return { no: workspaces.clearTypeAgent };
  const r = readStateFile(d.state, root);
  if (r.kind === "missing") return { no: workspaces.clearNoWorkspaces };
  if (r.kind !== "ok") return { no: workspaces.clearStateUnreadable(r.why) };
  const user = Object.entries(r.state.accounts).find(([, a]) => a.agent === agent)?.[0];
  if (user === undefined) return { no: workspaces.clearNoAccount(agent) };
  const rec = readPoolRecord(d.poolRecord, root);
  if (rec === "bad") return { no: workspaces.clearRecordUnreadable };
  const made = rec.made[user];
  if (!made) return { no: workspaces.clearNotMade(user) };
  // Each workspace account is in a group of its own, by its own name.
  const gid = rec.groups[user]?.gid;
  if (gid === undefined) return { no: workspaces.clearNoGroup(user) };
  const now = await uidOf(d.sys, user).catch(() => undefined);
  if (now !== made.uid) return { no: workspaces.clearUidDiffers(user) };
  const busy = r.state.workspaces.find((w) => w.user === user && BUSY.includes(w.state));
  if (busy) return { no: workspaces.clearBusy(busy.name, busy.state, user) };
  const procs = await d.sys.run("/usr/bin/pgrep", ["-U", String(made.uid)], { timeoutMs: 5_000 }).catch(() => ({ code: 2, stdout: "" }));
  if (procs.code === 0) return { no: workspaces.clearProcesses(user, procs.stdout.trim().split("\n").filter(Boolean).length || "some") };
  if (procs.code !== 1) return { no: workspaces.clearProcessesUnknown(user) };
  return { agent, user, uid: made.uid, gid, home: join(d.usersDir, user) };
}

// du follows no link.
async function sizeOf(d: ClearDeps, dir: string): Promise<number | undefined> {
  const r = await d.sys.run("/usr/bin/du", ["-s", "-k", "-x", dir], { timeoutMs: 120_000 }).catch(() => ({ code: 1, stdout: "" }));
  const m = /^(\d+)\s/.exec(r.stdout);
  return r.code === 0 && m ? Number(m[1]) * 1024 : undefined;
}

const typed = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

export async function clear(d: ClearDeps, agent: string): Promise<number> {
  const t = await target(d, agent);
  if ("no" in t) {
    d.say(t.no);
    return 1;
  }
  const h: HandoverDeps = { sys: d.sys, usersDir: d.usersDir, rootUid: d.rootUid ?? 0, chown: d.chown, now: d.now ?? (() => realClock.now()), ...(d.lstat ? { lstat: d.lstat } : {}) };
  let home = true;
  try {
    const st = (d.lstat ?? lstatSync)(t.home);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== t.uid) {
      d.say(workspaces.clearHomeNotOwn(t.home, t.user, BUG));
      return 1;
    }
  } catch {
    home = false;
  }
  let bytes: number | undefined = 0;
  for (const dir of [...(home ? [t.home] : []), ...movedFor(h, t.user)]) {
    const b = await sizeOf(d, dir);
    bytes = b === undefined || bytes === undefined ? undefined : bytes + b;
  }
  if (bytes === undefined) {
    d.say(workspaces.clearSizeUnreadable(t.home));
    return 1;
  }
  const size = gb(bytes);
  d.say(workspaces.clearWarning(size, t.agent, t.home));
  if (typed(await d.ask(workspaces.clearAsk(size))) !== typed(`yes ${size}`)) {
    d.say(workspaces.clearNothingCleared);
    return 1;
  }
  // Again after the yes: the workspace may have been resumed meanwhile.
  const again = await target(d, agent);
  if ("no" in again || again.uid !== t.uid) {
    d.say("no" in again ? again.no : workspaces.clearAccountChanged);
    return 1;
  }
  const why = moveAside(h, { user: t.user, uid: t.uid, gid: t.gid });
  if (why) {
    d.say(workspaces.clearFailed(why, BUG));
    return 1;
  }
  const left = await deleteMoved(h, t.user);
  if (left.length) {
    d.say(workspaces.clearLeftOver(t.home, left.join(", "), t.agent));
    return 1;
  }
  d.say(workspaces.clearDone(size, t.home, t.user));
  return 0;
}
