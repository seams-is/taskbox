// Guarded keys: a setting that widens who or what reaches the box, moves trust, gives workspaces more of the box, or silences an alarm or evidence.
// A merged commit that widens one waits for the signed settings apply, and a first-tier key then also for confirm at the box.
// Narrowing applies at once. A change anywhere under a rule's path counts.
import { REACH_KEYS } from "./accounts.ts";
import { settings as settingsText } from "../copy/index.ts";

export type Tier = 1 | 2;
type Doc = Record<string, unknown>;

export interface Rule {
  path: string;
  tier: Tier;
  why: string;
  narrows?: (from: unknown, to: unknown) => boolean;
}

export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Doc)[k])}`).join(",")}}`;
  return v === undefined ? "null" : JSON.stringify(v);
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const subset = (from: unknown, to: unknown) => {
  const had = new Set(list(from).map(stable));
  return list(to).every((x) => had.has(stable(x)));
};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const atMost = (from: unknown, to: unknown) => num(from) !== undefined && num(to) !== undefined && num(to)! <= num(from)!;
const atLeast = (from: unknown, to: unknown) => num(from) !== undefined && num(to) !== undefined && num(to)! >= num(from)!;
const fewerPool = (from: unknown, to: unknown) => {
  if (to === undefined) return true;
  const f = from as { pool?: unknown; size?: unknown } | undefined;
  const t = to as { pool?: unknown; size?: unknown };
  return !!f && f.pool === t.pool && Object.keys(t).every((k) => k === "pool" || k === "size") && atMost(f.size, t.size);
};

const REACH_WHY: Record<(typeof REACH_KEYS)[number], string> = {
  "accounts.service": settingsText.whyLoopRunner,
  "accounts.agent": settingsText.whyAgentShell,
  "accounts.ssh": settingsText.whySshReach,
  "accounts.people": settingsText.whyBoxReach,
  "accounts.workspaces": settingsText.whyPoolCount,
  tailnetTag: settingsText.whyTailnetRules,
};
const REACH_NARROWS: Partial<Record<(typeof REACH_KEYS)[number], Rule["narrows"]>> = { "accounts.ssh": subset, "accounts.people": subset, "accounts.workspaces": fewerPool };

export const RULES: readonly Rule[] = [
  ...REACH_KEYS.map((path): Rule => ({ path, tier: 1, why: REACH_WHY[path], ...(REACH_NARROWS[path] ? { narrows: REACH_NARROWS[path] } : {}) })),
  { path: "adminSsh", tier: 1, why: settingsText.whyAdminSsh, narrows: (f, t) => t === undefined || (!!f && typeof f === "object" && (f as Doc).login === (t as Doc).login && (f as Doc).user === (t as Doc).user && Date.parse(String((t as Doc).until)) <= Date.parse(String((f as Doc).until))) },
  { path: "screenSharingUsers", tier: 1, why: settingsText.whyScreenSharing, narrows: subset },
  { path: "runnerGroup", tier: 1, why: settingsText.whyWorkflows },
  { path: "jobsFrom", tier: 1, why: settingsText.whyJobsFrom },
  { path: "org", tier: 1, why: settingsText.whyOrg },
  { path: "appId", tier: 1, why: settingsText.whyApp },
  { path: "actionsAppId", tier: 1, why: settingsText.whyApp },
  { path: "sources", tier: 1, why: settingsText.whyJobSource },
  { path: "runnerApp", tier: 1, why: settingsText.whyApp },
  { path: "settingsRepo", tier: 1, why: settingsText.whySettingsFrom },
  { path: "repo", tier: 1, why: settingsText.whyCodeFrom },
  { path: "releaseRepo", tier: 1, why: settingsText.whyCodeFrom },
  { path: "publicRepo", tier: 1, why: settingsText.whyCodeFrom },
  { path: "approverKey", tier: 1, why: settingsText.whySignature },
  { path: "approverKeyChange", tier: 1, why: settingsText.whySignature },
  // It lifts the closure of VM starts while Screen Sharing is on, which the box otherwise lifts only
  // by its own 100 clean starts or an admin's confirm. Taking it away narrows.
  { path: "vmnetPfProven", tier: 1, why: settingsText.whyPfProven, narrows: (_f, t) => t !== true },
  { path: "update.channel", tier: 1, why: settingsText.whyInstallsByItself, narrows: (_f, t) => t === undefined || t === "stable" },
  { path: "workspaces", tier: 2, why: settingsText.whyWorkspacesMore },
  { path: "away", tier: 2, why: settingsText.whyAlarm },
  { path: "update.auto", tier: 2, why: settingsText.whyTimesInstall, narrows: (_f, t) => t === false },
  { path: "update.window", tier: 2, why: settingsText.whyTimesInstall },
  { path: "update.delayHours", tier: 2, why: settingsText.whyTimesInstall, narrows: atLeast },
  { path: "minFreeDiskGB", tier: 2, why: settingsText.whyDiskFree, narrows: atLeast },
  { path: "boxKeepsGB", tier: 2, why: settingsText.whyDiskRoom, narrows: atLeast },
  { path: "vmMaxHours", tier: 2, why: settingsText.whyVmLife, narrows: atMost },
  { path: "tools.entries", tier: 2, why: settingsText.whyJobStart, narrows: subset },
  { path: "tools.enabled", tier: 2, why: settingsText.whyJobStart, narrows: (_f, t) => t === false },
  { path: "image", tier: 2, why: settingsText.whyMacImage },
  { path: "linux.image", tier: 2, why: settingsText.whyLinuxImage },
];

const PART = /^[A-Za-z][A-Za-z0-9]{0,40}$/;
export function at(doc: unknown, path: string): unknown {
  let v: unknown = doc;
  for (const k of path.split(".")) {
    if (!v || typeof v !== "object" || Array.isArray(v) || !Object.hasOwn(v, k)) return undefined;
    v = (v as Doc)[k];
  }
  return v;
}
export function put(doc: Doc, path: string, value: unknown): Doc {
  const parts = path.split(".");
  if (!parts.every((p) => PART.test(p))) throw new Error(settingsText.notASettingsPath(path));
  const out = structuredClone(doc);
  let o: Doc = out;
  for (const k of parts.slice(0, -1)) {
    const next = Object.hasOwn(o, k) ? o[k] : undefined;
    if (next === undefined && value === undefined) return out;
    if (!next || typeof next !== "object" || Array.isArray(next)) o[k] = {};
    o = o[k] as Doc;
  }
  const last = parts.at(-1)!;
  if (value === undefined) delete o[last];
  else o[last] = structuredClone(value);
  return out;
}

export interface Change {
  path: string;
  tier: Tier;
  narrows: boolean;
  from: unknown;
  to: unknown;
  words: string;
}

// A change's words are never cut: confirm shows each one whole, wrapped to its lines. A change too
// long to show whole, or a commit with more lines than confirm shows, is refused (core/pending.ts).
export const WORDS_MAX = 2000;
const shown = (v: unknown) => (v === undefined ? settingsText.guardedNothing : stable(v).replace(/[^\x20-\x7e]/g, " "));
export const wordsOf = (path: string, from: unknown, to: unknown, why: string): string => settingsText.guardedChange(path, shown(from), shown(to), why);

export function guardedChanges(from: Doc, to: Doc): Change[] {
  const out: Change[] = [];
  for (const r of RULES) {
    const a = at(from, r.path);
    const b = at(to, r.path);
    if (same(a, b)) continue;
    out.push({ path: r.path, tier: r.tier, narrows: r.narrows?.(a, b) === true, from: a, to: b, words: wordsOf(r.path, a, b, r.why) });
  }
  return out;
}

export function holdBack(to: Doc, from: Doc, held: readonly string[]): Doc {
  let out = to;
  for (const p of held) out = put(out, p, at(from, p));
  return out;
}

