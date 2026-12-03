// taskbox.json's accounts block, each account named by its role.
import { approverKeyProblem, keyChangeProblem } from "./approver.ts";
import { settings } from "./copy/index.ts";

export const USER_NAME = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;

// "shared" would make the service's home /Users/Shared, which every user can write.
const RESERVED = new Set(["root", "daemon", "nobody", "admin", "wheel", "staff", "everyone", "guest", "shared"]);

export const MAX_PEOPLE = 8;

export const DEFAULT_POOL = "taskbox-ws";
export const MAX_POOL = 8;
export const POOL_USER = `${DEFAULT_POOL}1`;

// A leading "_" keeps these out of every role. NET_USER is retired: remove deletes it by the record.
export const NET_USER = "_taskboxnet";
export const GH_USER = "_taskboxgh";
export const SYSTEM_USERS = [GH_USER] as const;

export const TAILNET_LOGIN = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}$/;

// Any other key is passed over, so a box can read a newer release's block during its update.
export const ACCOUNT_KEYS = ["service", "agent", "people", "ssh", "workspaces"] as const;

export function unknownAccountKeys(raw: unknown): string[] {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.keys(raw).filter((k) => !(ACCOUNT_KEYS as readonly string[]).includes(k)) : [];
}

export type Accounts = {
  service: string;
  agent?: string;
  people: string[];
  // Only that login reaches that account by SSH.
  tailnet?: Record<string, string>;
  // SSH only when named here: an account that logs in at the screen is no reason to let processes
  // on the controller log in as it.
  ssh?: string[];
  workspaces?: { pool: string; size: number };
};

export function poolNames(a: Pick<Accounts, "workspaces">): string[] {
  const w = a.workspaces ?? { pool: DEFAULT_POOL, size: 1 };
  return Array.from({ length: w.size }, (_, i) => `${w.pool}${i + 1}`);
}

export function named(a: Accounts): { name: string; role: "service" | "agent" | "person" }[] {
  const out: { name: string; role: "service" | "agent" | "person" }[] = [{ name: a.service, role: "service" }];
  if (a.agent !== undefined) out.push({ name: a.agent, role: "agent" });
  for (const p of a.people) out.push({ name: p, role: "person" });
  return out;
}

function nameProblem(field: string, v: unknown): string | undefined {
  if (typeof v !== "string" || !USER_NAME.test(v)) return settings.accountNameFormat(field);
  const l = v.toLowerCase();
  if (RESERVED.has(l) || l.startsWith("_")) return settings.accountNameReserved(field, v);
  return undefined;
}

export function validateAccounts(raw: unknown): Accounts {
  const fail = (line: string): never => {
    throw new Error(settings.taskboxJsonProblem(line));
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(settings.accountsShape);
  const r = raw as Record<string, unknown>;

  const p = nameProblem("service", r.service);
  if (p) fail(p);
  const a: Accounts = { service: r.service as string, people: [] };

  if ("agent" in r) {
    const q = nameProblem("agent", r.agent);
    if (q) fail(q);
    a.agent = r.agent as string;
  }

  const people: unknown = "people" in r ? r.people : [];
  if (!Array.isArray(people)) fail(settings.accountsPeopleShape);
  const ps = people as unknown[];
  if (ps.length > MAX_PEOPLE) fail(settings.accountsPeopleTooMany(MAX_PEOPLE));
  const tailnet: Record<string, string> = {};
  a.people = ps.map((n, i) => {
    if (typeof n === "object" && n !== null && !Array.isArray(n)) {
      const o = n as Record<string, unknown>;
      const extra = Object.keys(o).filter((k) => k !== "user" && k !== "tailnet");
      if (extra.length) fail(settings.accountsPeopleEntryExtra(i));
      const q = nameProblem(`people[${i}].user`, o.user);
      if (q) fail(q);
      if ("tailnet" in o) {
        if (typeof o.tailnet !== "string" || !TAILNET_LOGIN.test(o.tailnet)) fail(settings.accountsPeopleTailnet(i));
        tailnet[o.user as string] = o.tailnet as string;
      }
      return o.user as string;
    }
    const q = nameProblem(`people[${i}]`, n);
    if (q) fail(q);
    return n as string;
  });
  if (Object.keys(tailnet).length) a.tailnet = tailnet;

  const ssh: unknown = "ssh" in r ? r.ssh : [];
  if (!Array.isArray(ssh)) fail(settings.accountsSshShape);
  const ss = ssh as unknown[];
  ss.forEach((n, i) => {
    if (typeof n !== "string" || !a.people.includes(n)) fail(settings.accountsSshNotPerson(i, typeof n === "string" ? n.replace(/[^\x20-\x7e]/g, "").slice(0, 32) : settings.accountsSshNotAName));
  });
  if (new Set(ss).size !== ss.length) fail(settings.accountsSshTwice);
  if (ss.length) a.ssh = ss as string[];

  if ("workspaces" in r) {
    const w = r.workspaces;
    if (typeof w !== "object" || w === null || Array.isArray(w)) fail(settings.accountsWorkspacesShape);
    const o = w as Record<string, unknown>;
    const pool = "pool" in o ? o.pool : DEFAULT_POOL;
    const size = "size" in o ? o.size : 1;
    // Room for one digit, so the name with its number is still a short name.
    if (typeof pool !== "string" || !/^[A-Za-z_][A-Za-z0-9._-]{0,30}$/.test(pool)) fail(settings.accountsWorkspacesPoolFormat);
    const q = nameProblem("workspaces.pool", pool);
    if (q) fail(q);
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > MAX_POOL) fail(settings.accountsWorkspacesSize(MAX_POOL));
    a.workspaces = { pool: pool as string, size: size as number };
  }

  // macOS ignores case in user names, so two roles may never share one, nor a pool account's name.
  const seen = new Map<string, string>();
  for (const { name } of named(a)) {
    const l = name.toLowerCase();
    const before = seen.get(l);
    if (before !== undefined) fail(before === name ? settings.accountsNameTwice(name) : settings.accountsNameSameAccount(before, name));
    seen.set(l, name);
  }
  for (const name of poolNames(a)) {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined) fail(settings.accountsNameIsPoolName(other, name));
  }
  return a;
}

// remoteUser and screenSharingUsers stay accepted when they agree, since older code reads them in an update.
export function oldKeyProblem(c: Record<string, unknown>): string | undefined {
  const a = c.accounts as Record<string, unknown> | undefined;
  if ("remoteUser" in c) {
    if (!a) return settings.remoteUserRenamed;
    if (c.remoteUser !== a.agent) return settings.remoteUserDiffers;
  }
  if ("screenSharingUsers" in c) {
    if (!a) return settings.screenSharingUsersRenamed;
    const ss = c.screenSharingUsers;
    const people = Array.isArray(a.people) ? (a.people as unknown[]).map((p) => (typeof p === "object" && p !== null ? (p as { user?: unknown }).user : p)) : [];
    const same = Array.isArray(ss) && ss.length === people.length && ss.every((n, i) => n === people[i]);
    if (!same) return settings.screenSharingUsersDiffers;
  }
  return undefined;
}

export function workspacesProblem(c: { approverKey?: unknown; approverKeyChange?: unknown; accounts: Accounts }): string | undefined {
  const key = c.approverKey; // shape, not trust
  if (key === undefined) return c.approverKeyChange === undefined ? undefined : settings.approverKeyChangeNeedsKey;
  const why = approverKeyProblem(key);
  if (why) return settings.taskboxJsonProblem(why);
  if (c.approverKeyChange !== undefined) {
    const w = keyChangeProblem(c.approverKeyChange);
    if (w) return settings.taskboxJsonProblem(w);
  }
  if (c.accounts.agent === undefined) return settings.approverKeyNeedsAgent;
  return undefined;
}

export function poolOf(a: Pick<Accounts, "workspaces">, trusted: string | undefined): string[] {
  return trusted !== undefined ? poolNames(a) : [];
}
