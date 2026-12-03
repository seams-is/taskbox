// Accounts taskbox makes on the box, recorded by name, user ID and GeneratedUID in root's accounts.json.
// remove deletes only those, only while both IDs still match. A person's account is never changed or deleted.
import { bug, BUG, REPORT } from "./bug.ts";
import { type Stats, chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { SYSTEM_USERS, USER_NAME } from "./access.ts";
import { type PoolRecord, readPoolRecord, writePoolRecord } from "./pin.ts";
import { readStateJson } from "./config.ts";
import { adminState } from "./elevate.ts";
import type { Sys } from "./sys.ts";
import { setup } from "./copy/index.ts";

// person: never deleted. net: no longer made, but remove still deletes it. placed: an agent taskbox
// didn't make, taken after an admin's typed yes at the box: never deleted, only given its shell back.
export type MadeRole = "service" | "agent" | "pool" | "person" | "net" | "gh" | "placed";
const RECORD_ROLES: readonly MadeRole[] = ["service", "agent", "person", "net", "gh", "placed"];
export const isAgentRole = (role: unknown): boolean => role === "agent" || role === "placed";
export type Made = { role: MadeRole; uid: number; guid?: string };
export type AccountsRecord = {
  // The install refuses another service while this one's state exists.
  inUse?: { service?: string };
  made: Record<string, Made>;
  groups?: Record<string, { gid: number }>;
  // remove takes back only these.
  screenSharing?: { added: string[]; groupMade?: boolean };
  // A later release's roles: kept as they are, never acted on.
  unknown?: Record<string, unknown>;
};

export type AccountDeps = {
  sys: Sys;
  recorded?: () => number[];
  say(line: string): void;
  ask(prompt: string): Promise<string>;
  tty(argv: string[]): number;
  chown(path: string, uid: number, gid: number): void;
  rootUid?: number;
  again?: string;
};

const againOf = (d: Pick<AccountDeps, "again">) => d.again ?? setup.acctTypeUpdateAgain;

// Hidden IDs below 500 stay off the login window and out of the box's list of people.
export const FIRST_HIDDEN_UID = 470;
export const LAST_HIDDEN_UID = 499;

const GUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

export function readRecord(path: string): AccountsRecord {
  // Root's file in root's own folder: a second link to it gives nobody more.
  const r = readStateJson<Partial<AccountsRecord> & { made?: Record<string, { role?: unknown; uid?: unknown; guid?: unknown }> }>(path, 1_000_000, false);
  const made: Record<string, Made> = {};
  const unknown: Record<string, unknown> = {};
  for (const [name, m] of Object.entries(r?.made ?? {})) {
    if (!USER_NAME.test(name) || !m || typeof m !== "object") continue;
    if (typeof m.role === "string" && /^[a-z]{1,16}$/.test(m.role) && !(RECORD_ROLES as readonly string[]).includes(m.role) && m.role !== "pool") {
      unknown[name] = m;
      continue;
    }
    if (!(RECORD_ROLES as readonly unknown[]).includes(m.role) || !Number.isInteger(m.uid) || (m.uid as number) < 1) continue;
    made[name] = { role: m.role as MadeRole, uid: m.uid as number, ...(typeof m.guid === "string" && GUID.test(m.guid) ? { guid: m.guid } : {}) };
  }
  const groups: Record<string, { gid: number }> = {};
  for (const [name, g] of Object.entries((r?.groups ?? {}) as Record<string, { gid?: unknown }>)) {
    if (USER_NAME.test(name) && g && Number.isInteger(g.gid) && (g.gid as number) >= FIRST_HIDDEN_UID && (g.gid as number) <= LAST_HIDDEN_UID) groups[name] = { gid: g.gid as number };
  }
  const ss = r?.screenSharing;
  const added = Array.isArray(ss?.added) ? ss.added.filter((n): n is string => typeof n === "string" && USER_NAME.test(n)) : [];
  const service = r?.inUse?.service;
  return {
    ...(typeof service === "string" && USER_NAME.test(service) ? { inUse: { service } } : {}),
    made,
    ...(Object.keys(groups).length ? { groups } : {}),
    ...(ss && typeof ss === "object" ? { screenSharing: { added, ...(ss.groupMade === true ? { groupMade: true } : {}) } } : {}),
    ...(Object.keys(unknown).length ? { unknown } : {}),
  };
}

export function writeRecord(d: Pick<AccountDeps, "chown" | "rootUid">, path: string, rec: AccountsRecord): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const tmp = `${path}.new`;
  const { unknown, ...rest } = rec;
  const out = { ...rest, made: { ...(unknown ?? {}), ...rec.made } };
  writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o644 });
  d.chown(tmp, d.rootUid ?? 0, 0);
  chmodSync(tmp, 0o644);
  renameSync(tmp, path);
}

// Deletes act on "gone" alone, never on missing evidence.
export async function lookup(sys: Sys, user: string): Promise<number | "gone" | "unknown"> {
  const r = await sys.run("/usr/bin/id", ["-u", user], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  if (r.code === 0 && /^\d+$/.test(r.stdout.trim())) return Number(r.stdout.trim());
  return r.code !== 0 && /no such user/i.test(r.stderr) ? "gone" : "unknown";
}

export async function uidOf(sys: Sys, user: string): Promise<number | undefined> {
  const r = await sys.run("/usr/bin/id", ["-u", user], { timeoutMs: 5_000 });
  return r.code === 0 && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : undefined;
}

// macOS never gives a GeneratedUID twice, unlike a user ID.
export async function guidOf(sys: Sys, user: string): Promise<string | undefined> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", `/Users/${user}`, "GeneratedUID"], { timeoutMs: 5_000 });
  return r.code === 0 ? /GeneratedUID:\s*([0-9A-F-]{36})/i.exec(r.stdout)?.[1]?.toUpperCase() : undefined;
}

// macOS finds Pat for pat, but the login and Screen Sharing lists use the record's name.
export async function recordName(sys: Sys, user: string): Promise<string | undefined> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", `/Users/${user}`, "RecordName"], { timeoutMs: 5_000 });
  if (r.code !== 0) return undefined;
  return /^RecordName:\s*(\S+)/m.exec(r.stdout)?.[1];
}

export type ServicePlan = { make: true } | { make: false; uid: number; ask?: string };

export async function planService(d: Pick<AccountDeps, "sys">, name: string, rec: AccountsRecord, stateExists: (service: string) => boolean, stateIn: () => string[] = () => []): Promise<ServicePlan | string> {
  const was = rec.inUse?.service;
  const inUse = was ? (stateExists(was) ? [was] : []) : stateIn();
  const other = inUse.find((s) => s !== name);
  if (other !== undefined) {
    return setup.acctServiceLeftBehind(name, other);
  }
  const uid = await uidOf(d.sys, name);
  if (uid === undefined) return { make: true };
  const real = await recordName(d.sys, name);
  if (real !== undefined && real !== name) return setup.acctServiceSpelled(name, real);
  const a = await adminState(d.sys, name);
  if (a === "admin") return setup.acctServiceIsAdmin(name);
  if (a === "unknown") return `${setup.acctCantTellAdmin(name)} ${bug(setup.installNothing)}`;
  const known = rec.made[name]?.role === "service" || stateExists(name);
  return known ? { make: false, uid } : { make: false, uid, ask: setup.acctServiceUsesYours(name) };
}

// sysadminctl asks for the password itself, so it is never on a command line. guestPassword is for a
// throwaway test VM where nobody types: on the command line, seen only inside that VM.
export async function makeService(d: AccountDeps, name: string, recordPath: string, guestPassword?: string): Promise<number | string> {
  d.say(guestPassword ? setup.acctMakingServiceGuest(name) : setup.acctMakingService(name));
  const code = guestPassword ? (await d.sys.run("/usr/sbin/sysadminctl", ["-addUser", name, "-fullName", "taskbox", "-password", guestPassword], { timeoutMs: 120_000 })).code : d.tty(["/usr/sbin/sysadminctl", "-addUser", name, "-fullName", "taskbox", "-password", "-"]);
  const uid = await uidOf(d.sys, name);
  if (code !== 0 || uid === undefined) return setup.acctSysadminctlNotMade(name, code, againOf(d));
  const rec = readRecord(recordPath);
  const guid = await guidOf(d.sys, name);
  rec.made[name] = { role: "service", uid, ...(guid ? { guid } : {}) };
  rec.inUse = { service: name };
  writeRecord(d, recordPath, rec);
  // Had sysadminctl taken "-" as the password itself, "-" would now log in.
  const dash = await d.sys.run("/usr/bin/dscl", [".", "-authonly", name, "-"], { timeoutMs: 10_000 });
  if (dash.code === 0) {
    const del = await d.sys.run("/usr/sbin/sysadminctl", ["-deleteUser", name], { timeoutMs: 120_000 });
    if (del.code === 0) {
      delete rec.made[name];
      writeRecord(d, recordPath, rec);
    }
    return setup.acctDashPassword(name, del.code === 0 ? setup.acctDeleted : setup.acctCouldntDelete(name));
  }
  if (!guid) return setup.acctNoGuid(name, againOf(d));
  return uid;
}

// Read from the disk's unlock users, not -secureTokenStatus: after fdesetup the account unlocks the
// disk while that still says DISABLED (macOS 27). "unknown" is never read as "no".
export type Unlock = "yes" | "no" | "unknown";
export const UNLOCK_UNKNOWN = setup.acctUnlockUnknown;

export async function canUnlock(sys: Sys, name: string): Promise<Unlock> {
  const key = await userKey(sys, name, "GeneratedUID");
  if (key === undefined) return "no";
  const guid = key === null ? undefined : /^[0-9A-F-]{36}$/i.exec(key)?.[0]?.toUpperCase();
  if (!guid) return "unknown";
  const r = await sys.run("/usr/sbin/diskutil", ["apfs", "listCryptoUsers", "/"], { timeoutMs: 10_000 });
  if (r.code !== 0) return "unknown";
  return r.stdout.toUpperCase().includes(guid) ? "yes" : "no";
}

export async function ensureUnlock(d: AccountDeps, name: string): Promise<string | undefined> {
  const has = () => canUnlock(d.sys, name);
  const now = await has();
  if (now === "yes") return undefined;
  if (now === "unknown") return setup.acctCantTellUnlock(name, UNLOCK_UNKNOWN, againOf(d));
  d.say(setup.acctNeedsUnlock(name));
  const code = d.tty(["/usr/bin/fdesetup", "add", "-usertoadd", name]);
  if ((await has()) === "yes") return undefined;
  return setup.acctStillCantUnlock(name, code, againOf(d));
}

// Only taskbox ever set this home, with its shell, on the one agent it placed.
export const OLD_AGENT_HOME = "/private/var/taskbox-remote";

// A name deleted and made again by someone else fails this.
export async function stillMade(sys: Sys, name: string, m: Made): Promise<boolean> {
  return (await uidOf(sys, name)) === m.uid && (m.guid === undefined || (await guidOf(sys, name)) === m.guid);
}

// dscl prints "<key>: <value>", or "dsAttrTypeNative:<key>: <value>" outside Open Directory's
// standard set, a long value on the next line. "No such key" comes with exit 0. Without root, dscl
// reads ShadowHashData as No such key even when it is there.
export async function userKey(sys: Sys, name: string, key: string): Promise<string | undefined | null> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", `/Users/${name}`, key], { timeoutMs: 5_000 });
  if (/No such key/i.test(r.stdout + r.stderr)) return undefined;
  if (r.code !== 0) return null;
  const lines = r.stdout.split("\n");
  const i = lines.findIndex((l) => l.startsWith(`${key}:`) || l.startsWith(`dsAttrTypeNative:${key}:`));
  if (i < 0) return undefined;
  const line = lines[i]!;
  return line.slice(line.indexOf(`${key}:`) + key.length + 1).trim() || (lines[i + 1] ?? "").trim();
}

const NEW_AGENT = setup.acctNewAgent;

// claim: an agent taskbox placed but didn't make, taken only after an admin types its name at the box,
// and recorded as placed so nothing ever deletes it.
export async function planAgent(sys: Sys, name: string, rec: AccountsRecord, shell: string): Promise<{ line?: string; claim?: true } | { stop: string; owner: boolean }> {
  if ((await uidOf(sys, name)) === undefined) return {};
  const stop = (why: string, owner = true) => ({ stop: why, owner });
  const m = rec.made[name];
  let line: string | undefined;
  let claim = false;
  if (m && isAgentRole(m.role)) {
    if (!(await stillMade(sys, name, m))) return stop(setup.acctAgentIdChanged(name, m.role === "agent" ? setup.acctMade : setup.acctTook, NEW_AGENT));
  } else if ((await userKey(sys, name, "UserShell")) === shell && (await userKey(sys, name, "NFSHomeDirectory")) === OLD_AGENT_HOME) {
    line = setup.acctAgentOld(name);
    claim = true;
  } else {
    return stop(setup.acctAgentNotMade(name, NEW_AGENT));
  }
  const a = await adminState(sys, name);
  if (a === "admin") return stop(setup.acctAgentIsAdmin(name));
  if (a === "unknown") return stop(`${setup.acctCantTellAdmin(name)} ${bug(setup.installNothing)}`, false);
  return { ...(line ? { line } : {}), ...(claim ? { claim: true as const } : {}) };
}

// fdesetup goes first, while AuthenticationAuthority is still there to work from. Password "*" alone
// leaves ShadowHashData, which still logs in, so both go. Each step is done only when it reads back so.
export async function agentSteps(d: AccountDeps, name: string, shell: string, home: string): Promise<string | undefined> {
  const before = await canUnlock(d.sys, name);
  if (before === "unknown") return setup.acctCantTellUnlockNothing(name, UNLOCK_UNKNOWN, againOf(d));
  if (before === "yes") {
    const r = await d.sys.run("/usr/bin/fdesetup", ["remove", "-user", name], { timeoutMs: 60_000 });
    if ((await canUnlock(d.sys, name)) !== "no") return setup.acctNotOffUnlock(name, r.code);
  }
  const dscl = (args: string[]) => d.sys.run("/usr/bin/dscl", [".", ...args], { timeoutMs: 10_000 });
  for (const [k, v] of [["Password", "*"], ["IsHidden", "1"], ["UserShell", shell], ["NFSHomeDirectory", home]] as const) {
    if ((await dscl(["-create", `/Users/${name}`, k, v])).code !== 0) return setup.acctDsclNotSet(name, k, againOf(d));
  }
  for (const k of ["AuthenticationAuthority", "ShadowHashData"]) {
    await dscl(["-delete", `/Users/${name}`, k]);
    if ((await userKey(d.sys, name, k)) !== undefined) return setup.acctDsclNotDeleted(name, k, againOf(d));
  }
  return undefined;
}

// The system lookup also sees any directory the Mac is bound to; a failed lookup counts the ID as
// taken. taken: IDs an old record still names, so a new account never reuses one.
export async function freeHidden(sys: Sys, kind: "/Users" | "/Groups", taken: readonly number[] = []): Promise<number | undefined> {
  const list = async (k: string, key: string) => {
    const r = await sys.run("/usr/bin/dscl", [".", "-list", k, key], { timeoutMs: 10_000 });
    return r.code === 0 ? r.stdout.split("\n").map((l) => Number(l.trim().split(/\s+/).pop())) : undefined;
  };
  const lists = kind === "/Users" ? [await list("/Users", "UniqueID")] : [await list("/Groups", "PrimaryGroupID"), await list("/Users", "PrimaryGroupID")];
  if (lists.some((l) => l === undefined)) return undefined;
  const used = new Set([...(lists.flat() as number[]), ...taken]);
  for (let n = FIRST_HIDDEN_UID; n <= LAST_HIDDEN_UID; n++) {
    if (used.has(n)) continue;
    if (kind === "/Users") {
      const r = await sys.run("/usr/bin/id", ["-nu", String(n)], { timeoutMs: 5_000 });
      if (r.code !== 0 && /no such user/i.test(r.stderr)) return n;
    } else {
      const r = await sys.run("/usr/bin/dscacheutil", ["-q", "group", "-a", "gid", String(n)], { timeoutMs: 5_000 });
      if (r.code === 0 && r.stdout.trim() === "") return n;
    }
  }
  return undefined;
}

// No password at all, since Tailscale SSH in accept mode needs none. agentSteps comes before its
// ID, so an account left half made by a failed step can't be logged in to.
export async function makeAgent(d: AccountDeps, name: string, shell: string, home: string, recordPath: string): Promise<number | string> {
  const uid = await freeHidden(d.sys, "/Users", d.recorded?.() ?? []);
  if (uid === undefined) return `${setup.acctNoFreeUid(name)} ${bug(setup.installNothingElse)}`;
  if ((await d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${name}`], { timeoutMs: 10_000 })).code !== 0) return setup.acctDsclNotMade(name, againOf(d));
  const rec = readRecord(recordPath);
  rec.made[name] = { role: "agent", uid };
  writeRecord(d, recordPath, rec);
  const why = await agentSteps(d, name, shell, home);
  if (why) return why;
  // Not in staff with the box's people.
  const gid = await placeGroup(d, name, accountsStore(d, recordPath), "taskbox agent");
  if (typeof gid === "string") return gid;
  for (const [k, v] of [["UniqueID", String(uid)], ["PrimaryGroupID", String(gid)], ["RealName", "taskbox agent"]] as const) {
    if ((await d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${name}`, k, v], { timeoutMs: 10_000 })).code !== 0) return setup.acctDsclNotSet(name, k, againOf(d));
  }
  if ((await uidOf(d.sys, name)) !== uid) return `${setup.acctIdWrong(name)} ${bug(setup.installNothingElse)}`;
  const guid = await guidOf(d.sys, name);
  if (!guid) return setup.acctNoGuid(name, againOf(d));
  const r2 = readRecord(recordPath);
  r2.made[name] = { role: "agent", uid, guid };
  writeRecord(d, recordPath, r2);
  const shared = await idsShared(d.sys, name, uid, gid);
  if (shared) return shared;
  return uid;
}

export async function removable(sys: Sys, rec: AccountsRecord, people: readonly string[]): Promise<{ delete: { name: string; role: MadeRole }[]; left: string[] }> {
  const out: { delete: { name: string; role: MadeRole }[]; left: string[] } = { delete: [], left: [] };
  const lower = people.map((p) => p.toLowerCase());
  for (const [name, m] of Object.entries(rec.made)) {
    const now = await lookup(sys, name);
    if (now === "gone") continue;
    if (now === "unknown") {
      out.left.push(setup.acctLeftUnknown(name));
      continue;
    }
    if (m.role === "placed") continue;
    if (!(await stillMade(sys, name, m))) out.left.push(setup.acctLeftIdChanged(name));
    else if (m.role === "person" || lower.includes(name.toLowerCase())) out.left.push(setup.acctLeftPerson(name));
    else if ((await adminState(sys, name)) !== "standard") out.left.push(setup.acctLeftNotStandard(name));
    else out.delete.push({ name, role: m.role });
  }
  return out;
}

// Screen Sharing's "Only these users" list. With no group, every user may use Screen Sharing.
export const SCREEN_SHARING_GROUP = "com.apple.access_screensharing";

export type ListNow = { exists: boolean; members: string[]; nested: boolean };

export async function screenSharingList(sys: Sys): Promise<ListNow | undefined> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", `/Groups/${SCREEN_SHARING_GROUP}`, "GroupMembership", "NestedGroups"], { timeoutMs: 5_000 });
  if (r.code !== 0) return /eDSRecordNotFound|DS Error: -14136/.test(r.stdout + r.stderr) ? { exists: false, members: [], nested: false } : undefined;
  const members = (/^GroupMembership:(.*)$/m.exec(r.stdout)?.[1] ?? "").trim().split(/\s+/).filter(Boolean);
  return { exists: true, members, nested: /^NestedGroups:/m.test(r.stdout) };
}

export type ListPlan = { make: boolean; add: string[]; drop: string[]; others: string[]; nested: boolean };

// Anyone taskbox didn't add is left, and taskbox check names them.
export async function planScreenSharing(sys: Sys, people: readonly string[], rec: AccountsRecord, willMake: readonly string[] = []): Promise<ListPlan | string> {
  const now = await screenSharingList(sys);
  if (!now) return setup.acctCantReadList;
  const added = rec.screenSharing?.added ?? [];
  const add: string[] = [];
  for (const p of people) {
    if (now.members.includes(p)) continue;
    if (willMake.includes(p)) {
      add.push(p);
      continue;
    }
    if ((await uidOf(sys, p)) === undefined || (await adminState(sys, p)) !== "standard") continue;
    add.push(p);
  }
  const drop = added.filter((n) => !people.includes(n) && now.members.includes(n));
  const others = now.members.filter((m) => !people.includes(m) && !added.includes(m));
  return { make: !now.exists && add.length > 0, add, drop, others, nested: now.nested };
}

export function screenSharingLines(p: ListPlan): string[] {
  const lines: string[] = [];
  if (p.make) lines.push(setup.acctListTurnsOn);
  for (const n of p.add) lines.push(setup.acctListAdds(n));
  for (const n of p.drop) lines.push(setup.acctListDrops(n));
  // macOS puts the admins' group on the list by default. Taking it off is the admin's call.
  if (p.nested && (p.add.length || p.drop.length)) lines.push(setup.acctListGroup);
  return lines;
}

export async function applyScreenSharing(d: AccountDeps, p: ListPlan, recordPath: string): Promise<string[]> {
  const failed: string[] = [];
  const dse = (args: string[]) => d.sys.run("/usr/sbin/dseditgroup", args, { timeoutMs: 10_000 });
  const rec = readRecord(recordPath);
  const ss = { added: [...(rec.screenSharing?.added ?? [])], ...(rec.screenSharing?.groupMade ? { groupMade: true } : {}) };
  if (p.make) {
    if ((await dse(["-o", "create", "-q", SCREEN_SHARING_GROUP])).code === 0) ss.groupMade = true;
    else failed.push(setup.acctListNotMade);
  }
  for (const n of p.add) {
    if ((await uidOf(d.sys, n)) === undefined || (await adminState(d.sys, n)) !== "standard") continue;
    if ((await dse(["-o", "edit", "-a", n, "-t", "user", SCREEN_SHARING_GROUP])).code === 0) {
      if (!ss.added.includes(n)) ss.added.push(n);
    } else failed.push(setup.acctListNotAdded(n));
  }
  for (const n of p.drop) {
    if ((await dse(["-o", "edit", "-d", n, "-t", "user", SCREEN_SHARING_GROUP])).code === 0) ss.added = ss.added.filter((x) => x !== n);
    else failed.push(setup.acctListNotDropped(n));
  }
  writeRecord(d, recordPath, { ...readRecord(recordPath), screenSharing: ss });
  return failed;
}

// The list itself stays, so with nobody on it nobody may share the screen.
export async function undoScreenSharing(sys: Sys, rec: AccountsRecord): Promise<{ removed: string[]; failed: string[] }> {
  const out = { removed: [] as string[], failed: [] as string[] };
  const now = await screenSharingList(sys);
  for (const n of rec.screenSharing?.added ?? []) {
    if (!now?.members.includes(n)) continue;
    const r = await sys.run("/usr/sbin/dseditgroup", ["-o", "edit", "-d", n, "-t", "user", SCREEN_SHARING_GROUP], { timeoutMs: 10_000 });
    (r.code === 0 ? out.removed : out.failed).push(n);
  }
  return out;
}

// An account or group by the pool's names that taskbox didn't make is left alone.
export type PoolPlan = { make: boolean } | { leave: string };

export async function groupGid(sys: Sys, group: string): Promise<number | undefined | null> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", `/Groups/${group}`, "PrimaryGroupID"], { timeoutMs: 5_000 });
  if (/eDSRecordNotFound|DS Error: -14136|No such key/i.test(r.stdout + r.stderr)) return undefined;
  const m = /^PrimaryGroupID:\s*(\d+)\s*$/m.exec(r.stdout);
  return r.code === 0 && m ? Number(m[1]) : null;
}

const LEAVE = setup.acctPoolLeave;
const asMade = (m: { uid: number; guid?: string }): Made => ({ role: "pool", ...m });

export async function planPool(sys: Sys, rec: PoolRecord | "bad", name: string, group: string): Promise<PoolPlan> {
  if (rec === "bad") return { leave: setup.acctPoolRecordBad(LEAVE) };
  const gid = await groupGid(sys, group);
  if (gid === null) return { leave: setup.acctPoolGroupUnread(group, LEAVE) };
  if (gid !== undefined && rec.groups[group]?.gid !== gid) return { leave: setup.acctPoolGroupNotOurs(group, LEAVE) };
  const uid = await uidOf(sys, name);
  if (uid === undefined) return { make: true };
  const m = rec.made[name];
  if (!m || !(await stillMade(sys, name, asMade(m)))) return { leave: setup.acctPoolAccountNotOurs(name, LEAVE) };
  const a = await adminState(sys, name);
  if (a !== "standard") return { leave: setup.acctPoolAdmin(name, a === "admin" ? setup.acctIsAdmin : setup.acctMaybeAdmin, LEAVE) };
  return { make: false };
}

export type PoolPaths = { poolRecord: string; poolHome: string; cronDeny: string; atDeny: string; cronAllow: string; atAllow: string };

const poolRec = (d: Pick<AccountDeps, "rootUid">, path: string): PoolRecord | string => {
  const r = readPoolRecord(path, d.rootUid ?? 0);
  return r === "bad" ? `${setup.acctNotRootsFile(path)} ${bug(setup.installNothingElse)}` : r;
};

type GroupStore = { groups(): Record<string, { gid: number }> | string; record(group: string, gid: number): void };
const poolStore = (d: Pick<AccountDeps, "chown" | "rootUid">, path: string): GroupStore => ({
  groups: () => {
    const r = poolRec(d, path);
    return typeof r === "string" ? r : r.groups;
  },
  record: (group, gid) => {
    const r = poolRec(d, path);
    if (typeof r !== "string") writePoolRecord(d, path, { ...r, groups: { ...r.groups, [group]: { gid } } });
  },
});
const accountsStore = (d: Pick<AccountDeps, "chown" | "rootUid">, path: string): GroupStore => ({
  groups: () => readRecord(path).groups ?? {},
  record: (group, gid) => {
    const r = readRecord(path);
    writeRecord(d, path, { ...r, groups: { ...(r.groups ?? {}), [group]: { gid } } });
  },
});

async function placeGroup(d: AccountDeps, group: string, store: GroupStore, realName = "taskbox workspace"): Promise<number | string> {
  const groups = store.groups();
  if (typeof groups === "string") return groups;
  const now = await groupGid(d.sys, group);
  if (now === null) return setup.acctGroupUnread(group, againOf(d));
  if (now !== undefined) return groups[group]?.gid === now ? now : setup.acctGroupNotOurs(group, againOf(d));
  const gid = await freeHidden(d.sys, "/Groups", d.recorded?.() ?? []);
  if (gid === undefined) return `${setup.acctNoFreeGid(group)} ${bug(setup.installNothingElse)}`;
  const dscl = (args: string[]) => d.sys.run("/usr/bin/dscl", [".", ...args], { timeoutMs: 10_000 });
  if ((await dscl(["-create", `/Groups/${group}`])).code !== 0) return setup.acctDsclGroupNotMade(group, againOf(d));
  // Recorded at once, so a key that fails after this still leaves the group taskbox's.
  store.record(group, gid);
  for (const [k, v] of [["PrimaryGroupID", String(gid)], ["Password", "*"], ["RealName", realName]] as const) {
    if ((await dscl(["-create", `/Groups/${group}`, k, v])).code !== 0) return setup.acctDsclGroupNotSet(group, k, againOf(d));
  }
  return (await groupGid(d.sys, group)) === gid ? gid : `${setup.acctGroupIdWrong(group)} ${bug(setup.installNothingElse)}`;
}

// No password and hidden come first, so an account a failed step leaves half made can't be logged in to.
async function poolKeys(d: AccountDeps, name: string, shell: string, home: string, gid: number, realName = "taskbox workspace"): Promise<string | undefined> {
  const dscl = (args: string[]) => d.sys.run("/usr/bin/dscl", [".", ...args], { timeoutMs: 10_000 });
  for (const [k, v] of [["Password", "*"], ["IsHidden", "1"], ["UserShell", shell], ["NFSHomeDirectory", home], ["PrimaryGroupID", String(gid)], ["RealName", realName]] as const) {
    if ((await userKey(d.sys, name, k)) === v) continue;
    if ((await dscl(["-create", `/Users/${name}`, k, v])).code !== 0 || (await userKey(d.sys, name, k)) !== v) return setup.acctDsclNotSet(name, k, againOf(d));
  }
  for (const k of ["AuthenticationAuthority", "ShadowHashData"]) {
    if ((await userKey(d.sys, name, k)) === undefined) continue;
    await dscl(["-delete", `/Users/${name}`, k]);
    if ((await userKey(d.sys, name, k)) !== undefined) return setup.acctDsclNotDeleted(name, k, againOf(d));
  }
  return undefined;
}

export const STAFF = "staff";
export async function memberOf(sys: Sys, name: string, group: string): Promise<"yes" | "no" | "unknown"> {
  const r = await sys.run("/usr/sbin/dseditgroup", ["-o", "checkmember", "-m", name, group], { timeoutMs: 5_000 }).catch(() => ({ code: -1 }));
  return r.code === 0 ? "yes" : r.code === 67 ? "no" : "unknown";
}

async function groupList(sys: Sys, name: string): Promise<{ gid: number; name: string }[] | undefined> {
  const [ids, names] = await Promise.all([sys.run("/usr/bin/id", ["-G", name], { timeoutMs: 5_000 }), sys.run("/usr/bin/id", ["-Gn", name], { timeoutMs: 5_000 })]);
  const g = ids.stdout.trim().split(/\s+/);
  const n = names.stdout.trim().split(/\s+/);
  if (ids.code !== 0 || names.code !== 0 || !g.every((x) => /^\d+$/.test(x)) || g.length !== n.length) return undefined;
  return g.map((x, i) => ({ gid: Number(x), name: n[i]! }));
}

// Any other group must be one macOS gives every account, as nobody's groups show.
export async function groupsProblem(sys: Sys, name: string, gid: number, allowed: readonly string[] = []): Promise<string | undefined> {
  const staff = await memberOf(sys, name, STAFF);
  if (staff !== "no") return staff === "yes" ? setup.acctInStaff(name) : setup.acctCantTellStaff(name);
  const mine = await groupList(sys, name);
  const every = await groupList(sys, "nobody");
  if (!mine || !every) return setup.acctGroupsUnread(name);
  if (mine[0]?.gid !== gid) return setup.acctFirstGroup(name);
  const shared = new Set(every.slice(1).map((g) => g.gid));
  const extra = mine.slice(1).filter((g) => g.gid !== gid && !shared.has(g.gid) && !allowed.includes(g.name));
  return extra.length ? setup.acctAlsoIn(name, extra.length > 1 ? "s" : "", extra.map((g) => `${g.name} (${g.gid})`).join(", ")) : undefined;
}

function placeHome(d: AccountDeps, home: string, uid: number, gid: number): string | undefined {
  let st;
  try {
    st = lstatSync(home);
  } catch {
    mkdirSync(home, { mode: 0o700 });
    st = lstatSync(home);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return `${setup.acctHomeNotFolder(home)} ${bug(setup.installNothingElse)}`;
  if (st.uid !== uid || st.gid !== gid) d.chown(home, uid, gid);
  if ((st.mode & 0o7777) !== 0o700) chmodSync(home, 0o700);
  return (lstatSync(home).mode & 0o7777) === 0o700 ? undefined : `${setup.acctHomeNoMode(home)} ${bug(setup.installNothingElse)}`;
}

// Only root's plain file with one link, never through a link.
function readList(path: string, rootUid: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.nlink === 1 && st.uid === rootUid && st.size <= 65_536 ? readFileSync(fd, "utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}

export function listsUser(path: string, name: string, rootUid = 0): boolean | undefined {
  const t = readList(path, rootUid);
  return t === undefined ? undefined : t.split("\n").some((l) => l.trim() === name);
}

function openList(d: Pick<AccountDeps, "chown" | "rootUid">, path: string, flags: number): number | string {
  try {
    return openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | flags);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !(flags & constants.O_APPEND)) return setup.acctCantWrite(path);
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      d.chown(path, d.rootUid ?? 0, 0);
      return fd;
    } catch {
      return setup.acctCantMake(path);
    }
  }
}

export function denyIn(d: Pick<AccountDeps, "chown" | "rootUid">, path: string, name: string): string | undefined {
  const text = readList(path, d.rootUid ?? 0);
  if (text === undefined) return setup.acctNotRootsFileShort(path);
  if (text.split("\n").some((l) => l.trim() === name)) return undefined;
  const fd = openList(d, path, constants.O_APPEND);
  if (typeof fd === "string") return fd;
  try {
    if (!fstatSync(fd).isFile()) return setup.acctNotPlainFile(path);
    writeSync(fd, `${text === "" || text.endsWith("\n") ? "" : "\n"}${name}\n`);
  } finally {
    closeSync(fd);
  }
  return listsUser(path, name, d.rootUid ?? 0) ? undefined : setup.acctNotListedAfter(path, name);
}

export function undenyIn(d: Pick<AccountDeps, "chown" | "rootUid">, path: string, name: string): string | undefined {
  const text = readList(path, d.rootUid ?? 0);
  if (text === undefined) return setup.acctNotRootsFileShort(path);
  const lines = text.split("\n");
  if (!lines.some((l) => l.trim() === name)) return undefined;
  // Renamed over it, so a crash leaves the list whole. A link at the new name is removed, never followed.
  const tmp = `${path}.taskbox-new`;
  let fd: number;
  try {
    rmSync(tmp, { force: true });
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch {
    return setup.acctCantWrite(path);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error("not a plain file");
    d.chown(tmp, d.rootUid ?? 0, 0);
    fchmodSync(fd, 0o644);
    writeSync(fd, lines.filter((l) => l.trim() !== name).join("\n"));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, path);
  } catch {
    try {
      closeSync(fd);
    } catch {}
    rmSync(tmp, { force: true });
    return setup.acctNotRewritten(path);
  }
  return listsUser(path, name, d.rootUid ?? 0) === false ? undefined : setup.acctStillLists(path, name);
}

export const poolHomeOf = (p: Pick<PoolPaths, "poolHome">, name: string) => join(dirname(p.poolHome), name);

export async function placePool(d: AccountDeps, p: PoolPaths, name: string, group: string, shell: string): Promise<number | string> {
  const home = poolHomeOf(p, name);
  const gid = await placeGroup(d, group, poolStore(d, p.poolRecord));
  if (typeof gid === "string") return gid;
  const uid = await placeHidden(d, name, gid, [shell, home, "taskbox workspace"], {
    ours: () => {
      const rec = poolRec(d, p.poolRecord);
      return typeof rec === "string" ? rec : !!rec.made[name];
    },
    record: (made) => {
      const rec = poolRec(d, p.poolRecord);
      if (typeof rec !== "string") writePoolRecord(d, p.poolRecord, { ...rec, made: { ...rec.made, [name]: made } });
    },
  });
  if (typeof uid === "string") return uid;
  // A file another user left readable by staff stays out of a workspace's reach.
  const staff = await d.sys.run("/usr/bin/dscl", [".", "-read", `/Groups/${STAFF}`, "GroupMembership"], { timeoutMs: 5_000 });
  if ((/^GroupMembership:(.*)$/m.exec(staff.stdout)?.[1] ?? "").trim().split(/\s+/).includes(name)) {
    await d.sys.run("/usr/sbin/dseditgroup", ["-o", "edit", "-d", name, "-t", "user", STAFF], { timeoutMs: 10_000 });
  }
  const groups = await groupsProblem(d.sys, name, gid);
  if (groups) return setup.acctGroupsTakeOut(groups);
  const placed = placeHome(d, home, uid, gid);
  if (placed) return placed;
  // Its cron and at jobs would run after its workspace closes.
  for (const f of [p.cronDeny, p.atDeny]) {
    const w = denyIn(d, f, name);
    if (w) return `${setup.acctNotDenied(w, name)} ${bug(setup.installNothingElse)}`;
  }
  return uid;
}

// gid undefined: an account with no group of taskbox's own, so only its user ID is compared. Never -1: that is nogroup's.
async function sharing(sys: Sys, name: string, group: string, uid: number, gid: number | undefined): Promise<string[] | undefined> {
  const list = async (kind: string, key: string) => {
    const r = await sys.run("/usr/bin/dscl", [".", "-list", kind, key], { timeoutMs: 10_000 });
    return r.code === 0 ? r.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((x) => x.length === 2) : undefined;
  };
  const [uids, pgids, gids] = await Promise.all([list("/Users", "UniqueID"), list("/Users", "PrimaryGroupID"), list("/Groups", "PrimaryGroupID")]);
  if (!uids || !pgids || !gids) return undefined;
  return [
    ...uids.filter(([n, v]) => n !== name && Number(v) === uid).map(([n]) => setup.acctSharesUid(n, uid)),
    ...(gid === undefined ? [] : pgids.filter(([n, v]) => n !== name && Number(v) === gid).map(([n]) => setup.acctSharesGid(n, gid))),
    ...(gid === undefined ? [] : gids.filter(([n, v]) => n !== group && Number(v) === gid).map(([n]) => setup.acctGroupSharesGid(n, gid))),
  ];
}

// screen: under an approver's screen grant, a password and a place on Screen Sharing's list are the
// guard's own, and the guard's pass takes both away when it ends.
export async function poolProblem(sys: Sys, rec: PoolRecord | "bad", p: PoolPaths, name: string, group: string, shell: string, asRoot: boolean, rootUid = 0, homeStat: (path: string) => Stats = lstatSync, screen = false): Promise<string | undefined> {
  const fix = setup.acctFix;
  const home = poolHomeOf(p, name);
  if (rec === "bad") return `${setup.acctPoolRecordUnreadable(p.poolRecord)} ${BUG}`;
  const uid = await uidOf(sys, name);
  if (uid === undefined) return `${setup.acctPoolNotOnMac(name)} ${fix}`;
  const m = rec.made[name];
  if (!m || !(await stillMade(sys, name, asMade(m)))) return setup.acctPoolNotMade(name);
  const a = await adminState(sys, name);
  if (a !== "standard") return a === "admin" ? setup.acctPoolIsAdmin(name) : `${setup.acctCantTellAdmin(name)} ${BUG}`;
  const read = (k: string) => userKey(sys, name, k);
  if (!/^(1|YES)$/i.test((await read("IsHidden")) ?? "")) return `${setup.acctShowsOnLogin(name)} ${fix}`;
  if (!screen && (typeof (await read("AuthenticationAuthority")) === "string" || (asRoot && (await read("ShadowHashData")) !== undefined))) return `${setup.acctHasPassword(name)} ${fix}`;
  if ((await read("UserShell")) !== shell) return `${setup.acctShellNotGate(name)} ${fix}`;
  const gid = rec.groups[group]?.gid;
  if (gid === undefined || (await groupGid(sys, group)) !== gid || (await read("PrimaryGroupID")) !== String(gid)) return `${setup.acctGroupNotItsOwn(name, group)} ${fix}`;
  const shared = await sharing(sys, name, group, uid, gid);
  if (!shared) return `${setup.acctCantListIds(name)} ${BUG}`;
  if (shared.length) return sharedFix(shared, name);
  const groups = await groupsProblem(sys, name, gid, screen ? [SCREEN_SHARING_GROUP] : []);
  if (groups) return setup.acctGroupsTakeOutAdmin(groups);
  if ((await read("NFSHomeDirectory")) !== home) return `${setup.acctHomeWrong(name, home)} ${fix}`;
  let st;
  try {
    st = homeStat(home);
  } catch {
    return `${setup.acctHomeMissing(home)} ${fix}`;
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== 0o700) return `${setup.acctHomeNotOwn(home, name)} ${fix}`;
  for (const f of [p.cronDeny, p.atDeny]) if (listsUser(f, name, rootUid) !== true) return `${setup.acctCronNotListed(f, name)} ${fix}`;
  // An allow list overrides the deny list: with one, cron and at take only who it names.
  for (const f of [p.cronAllow, p.atAllow]) {
    const listed = listsUser(f, name, rootUid);
    if (listed !== false) return setup.acctAllowList(f, listed ? setup.acctAllowListed(name) : setup.acctAllowUnknown, name);
  }
  return undefined;
}

// Only a group the record names, with the same ID.
export async function removeGroup(sys: Sys, rec: PoolRecord, group: string): Promise<string | undefined> {
  const g = rec.groups[group];
  if (!g) return undefined;
  const now = await groupGid(sys, group);
  if (now === undefined) return undefined;
  if (now !== g.gid) return setup.acctGroupLeftIdChanged(group);
  const r = await sys.run("/usr/bin/dscl", [".", "-delete", `/Groups/${group}`], { timeoutMs: 10_000 });
  return r.code === 0 && (await groupGid(sys, group)) === undefined ? undefined : setup.acctGroupLeftNoDelete(group);
}

// "unknown": nothing is dropped or deleted on it.
export async function halfMadeState(sys: Sys, name: string): Promise<"half" | "none" | "unknown"> {
  const r = await sys.run("/usr/bin/dscl", [".", "-read", `/Users/${name}`, "UniqueID"], { timeoutMs: 5_000 }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  if (r.code !== 0) return /eDSRecordNotFound|DS Error: -14136/.test(r.stdout + r.stderr) ? "none" : "unknown";
  return /No such key: UniqueID/.test(r.stdout + r.stderr) ? "half" : "unknown";
}

export async function stopProcesses(sys: Sys, uid: number): Promise<boolean> {
  const left = async () => (await sys.run("/usr/bin/pgrep", ["-U", String(uid)], { timeoutMs: 5_000 })).code !== 1;
  if (!(await left())) return true;
  await sys.run("/usr/bin/pkill", ["-TERM", "-U", String(uid)], { timeoutMs: 5_000 });
  await sys.sleep(2000);
  if (!(await left())) return true;
  await sys.run("/usr/bin/pkill", ["-KILL", "-U", String(uid)], { timeoutMs: 5_000 });
  await sys.sleep(1000);
  return !(await left());
}

// One by that name that taskbox didn't make is left alone, and that part stays off.
export const SYSTEM_SHELL = "/usr/bin/false";
export const SYSTEM_HOME = "/var/empty";
export const SYSTEM_ROLE: Record<(typeof SYSTEM_USERS)[number], MadeRole> = { _taskboxgh: "gh" };
const SYSTEM_WHAT: Record<string, string> = { gh: setup.acctWhatKeeper };

export async function planSystem(sys: Sys, rec: AccountsRecord, name: (typeof SYSTEM_USERS)[number]): Promise<PoolPlan> {
  const what = SYSTEM_WHAT[SYSTEM_ROLE[name]]!;
  const leave = setup.acctSystemLeave(what);
  const gid = await groupGid(sys, name);
  if (gid === null) return { leave: setup.acctSystemGroupUnread(name, leave) };
  if (gid !== undefined && rec.groups?.[name]?.gid !== gid) return { leave: setup.acctSystemGroupNotOurs(name, leave) };
  if ((await uidOf(sys, name)) === undefined) return { make: true };
  const m = rec.made[name];
  if (!m || m.role !== SYSTEM_ROLE[name] || !(await stillMade(sys, name, m))) return { leave: setup.acctSystemAccountNotOurs(name, leave) };
  const a = await adminState(sys, name);
  if (a !== "standard") return { leave: setup.acctSystemAdmin(name, a === "admin" ? setup.acctIsAdmin : setup.acctMaybeAdmin, leave) };
  return { make: false };
}

export async function placeSystem(d: AccountDeps, name: (typeof SYSTEM_USERS)[number], recordPath: string): Promise<number | string> {
  const role = SYSTEM_ROLE[name];
  const real = setup.acctSystemRealName(SYSTEM_WHAT[role]!);
  const gid = await placeGroup(d, name, accountsStore(d, recordPath), real);
  if (typeof gid === "string") return gid;
  const uid = await placeHidden(d, name, gid, [SYSTEM_SHELL, SYSTEM_HOME, real], {
    ours: () => readRecord(recordPath).made[name]?.role === role,
    record: (made) => {
      const rec = readRecord(recordPath);
      writeRecord(d, recordPath, { ...rec, made: { ...rec.made, [name]: { role, ...made } } });
    },
  });
  if (typeof uid === "string") return uid;
  const shared = await idsShared(d.sys, name, uid, gid);
  if (shared) return shared;
  return uid;
}

export async function systemProblem(sys: Sys, rec: AccountsRecord, name: (typeof SYSTEM_USERS)[number], asRoot: boolean): Promise<string | undefined> {
  const fix = setup.acctFix;
  const uid = await uidOf(sys, name);
  if (uid === undefined) return `${setup.acctSystemNotOnMac(name, SYSTEM_WHAT[SYSTEM_ROLE[name]]!)} ${fix}`;
  const m = rec.made[name];
  if (!m || m.role !== SYSTEM_ROLE[name] || !(await stillMade(sys, name, m))) return setup.acctSystemNotMade(name);
  const a = await adminState(sys, name);
  if (a !== "standard") return a === "admin" ? setup.acctSystemIsAdmin(name) : `${setup.acctCantTellAdmin(name)} ${BUG}`;
  const read = (k: string) => userKey(sys, name, k);
  if (!/^(1|YES)$/i.test((await read("IsHidden")) ?? "")) return `${setup.acctShowsOnLogin(name)} ${fix}`;
  if (typeof (await read("AuthenticationAuthority")) === "string" || (asRoot && (await read("ShadowHashData")) !== undefined)) return `${setup.acctHasPassword(name)} ${fix}`;
  if ((await read("UserShell")) !== SYSTEM_SHELL) return `${setup.acctHasShell(name)} ${fix}`;
  if ((await read("NFSHomeDirectory")) !== SYSTEM_HOME) return `${setup.acctHasHome(name)} ${fix}`;
  const gid = rec.groups?.[name]?.gid;
  if (gid === undefined || (await groupGid(sys, name)) !== gid || (await read("PrimaryGroupID")) !== String(gid)) return `${setup.acctGroupNotItsOwn(name, name)} ${fix}`;
  return idsShared(sys, name, uid, gid);
}

// Likely a macOS update or an installer took the ID.
function sharedFix(shared: string[], name: string): string {
  return `${setup.acctSharedFix(shared.join("; "), name)} ${REPORT}`;
}

// A daemon made with one of taskbox's IDs could read what the account reads.
export async function idsShared(sys: Sys, name: string, uid: number, gid: number | undefined): Promise<string | undefined> {
  const shared = await sharing(sys, name, name, uid, gid);
  if (!shared) return `${setup.acctCantListIds(name)} ${BUG}`;
  return shared.length ? sharedFix(shared, name) : undefined;
}

export async function makePerson(d: AccountDeps, name: string, recordPath: string): Promise<number | string> {
  d.say(setup.acctMakingPerson(name));
  const code = d.tty(["/usr/sbin/sysadminctl", "-addUser", name, "-fullName", name, "-password", "-"]);
  const uid = await uidOf(d.sys, name);
  if (code !== 0 || uid === undefined) return setup.acctPersonNotMade(name, code);
  const rec = readRecord(recordPath);
  const guid = await guidOf(d.sys, name);
  writeRecord(d, recordPath, { ...rec, made: { ...rec.made, [name]: { role: "person", uid, ...(guid ? { guid } : {}) } } });
  // "-" would log in, so the account goes before anything gives it Screen Sharing or SSH.
  if ((await d.sys.run("/usr/bin/dscl", [".", "-authonly", name, "-"], { timeoutMs: 10_000 })).code === 0) {
    const del = await d.sys.run("/usr/sbin/sysadminctl", ["-deleteUser", name], { timeoutMs: 120_000 });
    if (del.code === 0 && (await uidOf(d.sys, name)) === undefined) {
      const r2 = readRecord(recordPath);
      delete r2.made[name];
      writeRecord(d, recordPath, r2);
    }
    return setup.acctPersonDashPassword(name, del.code === 0 ? setup.acctDeleted : setup.acctCouldntDeleteNow(name));
  }
  if ((await adminState(d.sys, name)) !== "standard") return setup.acctPersonNotStandard(name);
  if (!guid) return setup.acctPersonNoGuid(name);
  return uid;
}

// One taskbox placed is never deleted, only given its shell back. A person's account, an admin, or
// one with another shell is left.
export type OldAgent = { name: string; act: "delete" | "shell" | "home"; line?: string };

export async function planOldAgent(sys: Sys, old: string | undefined, now: string | undefined, rec: AccountsRecord, shell: string, people: readonly string[]): Promise<OldAgent | undefined> {
  if (old === undefined || old.toLowerCase() === now?.toLowerCase()) return undefined;
  if ((await uidOf(sys, old)) === undefined) return { name: old, act: "home" };
  if (people.some((p) => p.toLowerCase() === old.toLowerCase())) return undefined;
  if ((await userKey(sys, old, "UserShell")) !== shell) return { name: old, act: "home" };
  if ((await adminState(sys, old)) !== "standard") return undefined;
  const m = rec.made[old];
  if (m?.role === "agent" && (await stillMade(sys, old, m))) return { name: old, act: "delete", line: setup.acctOldAgentDeletes(old) };
  return { name: old, act: "shell", line: setup.acctOldAgentShell(old) };
}

export async function applyOldAgent(d: AccountDeps, plan: OldAgent, home: string, recordPath: string): Promise<{ done: string[]; missed: string[] }> {
  const out = { done: [] as string[], missed: [] as string[] };
  const { name } = plan;
  let act = plan.act;
  if (act === "delete" && (await d.ask(setup.acctAskDeleteOldAgent(name))).trim().toLowerCase() !== "yes") act = "shell";
  if (act === "delete") {
    const uid = await uidOf(d.sys, name);
    // Checked again at the moment of the delete.
    const m = readRecord(recordPath).made[name];
    if (!m || m.role !== "agent" || !(await stillMade(d.sys, name, m))) {
      out.missed.push(setup.acctOldAgentNotOurs(name));
      return out;
    } else if (uid !== undefined && !(await stopProcesses(d.sys, uid))) out.missed.push(setup.acctOldAgentProcesses(name));
    else if ((await d.sys.run("/usr/sbin/sysadminctl", ["-deleteUser", name, "-keepHome"], { timeoutMs: 120_000 })).code !== 0 || (await uidOf(d.sys, name)) !== undefined) out.missed.push(setup.acctOldAgentNotDeleted(name));
    else {
      const rec = readRecord(recordPath);
      delete rec.made[name];
      writeRecord(d, recordPath, rec);
      out.done.push(setup.acctOldAgentDeleted(name));
    }
    if (out.missed.length) act = "shell";
  }
  if (act === "shell") {
    const dscl = (k: string, v: string) => d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${name}`, k, v], { timeoutMs: 10_000 });
    if ((await dscl("UserShell", SYSTEM_SHELL)).code === 0 && (await userKey(d.sys, name, "UserShell")) === SYSTEM_SHELL) {
      await dscl("NFSHomeDirectory", `/Users/${name}`);
      out.done.push(setup.acctOldAgentShellDone(name, SYSTEM_SHELL));
    } else out.missed.push(setup.acctOldAgentShellStill(name));
  }
  try {
    const st = lstatSync(home);
    if (st.isDirectory() && !st.isSymbolicLink() && st.uid === (d.rootUid ?? 0) && readdirSync(home).length === 0) {
      rmdirSync(home);
      out.done.push(setup.acctOldAgentHomeRemoved(name, home));
    } else out.missed.push(setup.acctOldAgentHomeStays(home));
  } catch {}
  return out;
}

export async function otherTaskboxShells(sys: Sys, shell: string, agent: string | undefined): Promise<string[] | undefined> {
  const r = await sys.run("/usr/bin/dscl", [".", "-list", "/Users", "UserShell"], { timeoutMs: 10_000 });
  if (r.code !== 0) return undefined;
  return r.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((x) => x.length === 2 && x[1] === shell && x[0] !== agent)
    .map((x) => x[0]!.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32));
}

export type StepPaths = PoolPaths & { accountsRecord: string };
export type AccountEvent = (type: "account.made" | "account.placed" | "account.deleted", subject: string, text: string) => void;
export type AccountsPlan = {
  lines: string[];
  pool: { name: string; plan: PoolPlan }[];
  system: { name: (typeof SYSTEM_USERS)[number]; plan: PoolPlan }[];
  people: string[]; // with no account yet
  oldAgent?: OldAgent;
};

export async function planAccountsStep(sys: Sys, p: StepPaths, a: { agent?: string; people: readonly string[] }, pool: readonly string[], oldAgent: string | undefined, agentShell: string, rootUid = 0): Promise<AccountsPlan> {
  const rec = readRecord(p.accountsRecord);
  const poolRec = readPoolRecord(p.poolRecord, rootUid);
  const out: AccountsPlan = { lines: [], pool: [], system: [], people: [] };
  for (const name of pool) out.pool.push({ name, plan: await planPool(sys, poolRec, name, name) });
  const making = out.pool.filter((x) => "make" in x.plan && x.plan.make).map((x) => x.name);
  for (const x of out.pool) if ("leave" in x.plan) out.lines.push(x.plan.leave);
  if (making.length) out.lines.push(setup.acctPlanMakesPool(making.join(", "), making.length === 1 ? setup.acctPoolOne : setup.acctPoolMany, making.length === 1 ? setup.acctIts : setup.acctTheir));
  for (const name of SYSTEM_USERS) out.system.push({ name, plan: await planSystem(sys, rec, name) });
  for (const x of out.system) if ("leave" in x.plan) out.lines.push(x.plan.leave);
  const sysMaking = out.system.filter((x) => "make" in x.plan && x.plan.make).map((x) => x.name);
  if (sysMaking.length) out.lines.push(setup.acctPlanMakesSystem(sysMaking.join(" and "), sysMaking.length === 1 ? setup.acctAccount : setup.acctAccounts, sysMaking.map((n) => SYSTEM_WHAT[SYSTEM_ROLE[n]]).join(" and ")));
  for (const n of a.people) if ((await uidOf(sys, n)) === undefined) out.people.push(n);
  if (out.people.length) out.lines.push(setup.acctPlanPeople(out.people.join(" and ")));
  const old = await planOldAgent(sys, oldAgent, a.agent, rec, agentShell, a.people);
  if (old) {
    out.oldAgent = old;
    if (old.line) out.lines.push(old.line);
  }
  return out;
}

export async function applyAccountsStep(d: AccountDeps, p: StepPaths, plan: AccountsPlan, o: { poolShell: string; oldAgentHome?: string; event?: AccountEvent }): Promise<{ said: string[]; stop?: string; people: string[] }> {
  const said: string[] = [];
  const ev: AccountEvent = (t, s, x) => {
    try {
      o.event?.(t, s, x);
    } catch {}
  };
  for (const { name, plan: pl } of plan.pool) {
    if ("leave" in pl) continue;
    const placed = await placePool(d, p, name, name, o.poolShell);
    if (typeof placed === "string") return { said, stop: placed, people: [] };
    if (pl.make) {
      said.push(setup.acctMadePool(name));
      ev("account.made", name, setup.acctMadePoolEvent(name));
    }
  }
  for (const { name, plan: pl } of plan.system) {
    if ("leave" in pl) continue;
    const placed = await placeSystem(d, name, p.accountsRecord);
    if (typeof placed === "string") return { said, stop: placed, people: [] };
    if (pl.make) {
      said.push(setup.acctMadeSystem(name, SYSTEM_WHAT[SYSTEM_ROLE[name]]!));
      ev("account.made", name, setup.acctMadeSystemEvent(name));
    }
  }
  const people: string[] = [];
  for (const n of plan.people) {
    if ((await d.ask(setup.acctAskMakePerson(n))).trim().toLowerCase() !== "yes") {
      said.push(setup.acctPersonNotMadeSaid(n));
      continue;
    }
    const made = await makePerson(d, n, p.accountsRecord);
    if (typeof made === "string") said.push(made);
    else {
      people.push(n);
      said.push(setup.acctMadePerson(n));
      ev("account.made", n, setup.acctMadePersonEvent(n));
    }
  }
  return { said, people };
}

// Only once the new release runs, so a stopped install's release still reaches its own agent.
export async function applyOldAgentStep(d: AccountDeps, p: Pick<StepPaths, "accountsRecord">, plan: AccountsPlan, o: { oldAgentHome?: string; event?: AccountEvent }): Promise<string[]> {
  if (!plan.oldAgent) return [];
  const r = await applyOldAgent(d, plan.oldAgent, o.oldAgentHome ?? "", p.accountsRecord);
  if (r.done.some((l) => l.startsWith("Deleted"))) {
    try {
      o.event?.("account.deleted", plan.oldAgent.name, setup.acctOldAgentDeleted(plan.oldAgent.name));
    } catch {}
  }
  return [...r.done, ...r.missed.map((m) => setup.acctMissedSays(m))];
}

// A settings name alone gives nothing: only accounts taskbox made or took, by uid and GeneratedUID,
// get in. One that isn't there yet is left out; one taskbox didn't make refuses the policy.
export async function ownAccess(sys: Sys, agent: string | undefined, pool: readonly string[], rec: AccountsRecord, poolRec: PoolRecord | "bad"): Promise<{ agent?: string; pool: string[]; notYet: string[] } | { refuse: string }> {
  const notYet: string[] = [];
  let ag: string | undefined;
  if (agent !== undefined) {
    const m = rec.made[agent];
    if ((await uidOf(sys, agent)) === undefined) notYet.push(agent);
    else if ((m?.role === "agent" || m?.role === "placed") && (await stillMade(sys, agent, m))) ag = agent;
    else return { refuse: setup.acctRefuseAgent(agent) };
  }
  const own: string[] = [];
  for (const name of pool) {
    const m = poolRec === "bad" ? undefined : poolRec.made[name];
    if ((await uidOf(sys, name)) === undefined) notYet.push(name);
    else if (m && (await stillMade(sys, name, asMade(m)))) own.push(name);
    else return { refuse: setup.acctRefusePool(name) };
  }
  return { ...(ag !== undefined ? { agent: ag } : {}), pool: own, notYet };
}

export function recordedIds(accountsPath: string, poolPath: string, rootUid = 0): number[] {
  const rec = readRecord(accountsPath);
  const pool = readPoolRecord(poolPath, rootUid);
  return [...Object.values(rec.made).map((m) => m.uid), ...Object.values(rec.groups ?? {}).map((g) => g.gid), ...(pool === "bad" ? [] : [...Object.values(pool.made).map((m) => m.uid), ...Object.values(pool.groups).map((g) => g.gid)])];
}

// Recorded the moment its record exists, so remove finds it even if a later step fails.
async function placeHidden(d: AccountDeps, name: string, gid: number, [shell, home, realName]: [string, string, string], r: { ours(): boolean | string; record(made: { uid: number; guid?: string }): void }): Promise<number | string> {
  let uid = await uidOf(d.sys, name);
  const made = uid === undefined;
  if (uid === undefined) {
    const free = await freeHidden(d.sys, "/Users", d.recorded?.() ?? []);
    if (free === undefined) return `${setup.acctNoFreeUid(name)} ${bug(setup.installNothingElse)}`;
    if ((await d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${name}`], { timeoutMs: 10_000 })).code !== 0) return setup.acctDsclNotMade(name, againOf(d));
    const ok = r.ours();
    if (typeof ok === "string") return ok;
    r.record({ uid: free });
    uid = free;
  } else {
    const ok = r.ours();
    if (typeof ok === "string") return ok;
    if (!ok) return setup.acctPlaceNotOurs(name, againOf(d));
  }
  const why = await poolKeys(d, name, shell, home, gid, realName);
  if (why) return why;
  if (made) {
    if ((await d.sys.run("/usr/bin/dscl", [".", "-create", `/Users/${name}`, "UniqueID", String(uid)], { timeoutMs: 10_000 })).code !== 0) return setup.acctDsclNotSet(name, "UniqueID", againOf(d));
    if ((await uidOf(d.sys, name)) !== uid) return `${setup.acctIdWrong(name)} ${bug(setup.installNothingElse)}`;
    const guid = await guidOf(d.sys, name);
    if (!guid) return setup.acctNoGuid(name, againOf(d));
    r.record({ uid, guid });
  }
  if ((await adminState(d.sys, name)) !== "standard") return setup.acctPlaceNotStandard(name, againOf(d));
  return uid;
}
