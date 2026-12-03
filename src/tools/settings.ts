import { jobs } from "../copy/index.ts";
// Tools jobs would download, each pinned by URL and SHA-256. Every job starts with a pin, so until
// the settings op guards tools.entries it changes only with a signed update.
export type ToolOs = "macos" | "linux";
export const TOOL_OS: readonly ToolOs[] = ["macos", "linux"];

// Laid out as actions/tool-cache's cacheDir does, so setup-node and its kind find it with no download.
export interface ToolCacheSpec {
  tool: string;
  version: string;
  arch: string;
  strip?: number; // leading folders taken off each path
}

export interface ToolEntry {
  name: string; // unique per os
  os: ToolOs;
  url: string;
  sha256: string;
  toolcache?: ToolCacheSpec;
}

export interface ToolsSettings {
  enabled?: boolean;
  maxGB?: number;
  entries?: ToolEntry[];
}

export const URL_MAX = 2048;
export const MAX_REDIRECTS = 5;
export const MAX_GB = 50;
export const DEFAULT_MAX_GB = 5;
export const MAX_ENTRIES = 100;
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const HEX = /^[0-9a-f]{64}$/;
export const TOOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
export const ARCH = /^[a-z0-9_]{1,16}$/;
const KEYS = ["enabled", "maxGB", "entries"];
const ENTRY_KEYS = ["name", "os", "url", "sha256", "toolcache"];
const CACHE_KEYS = ["tool", "version", "arch", "strip"];

export const ARCHIVES = [".tar.gz", ".tgz", ".tar.xz", ".txz", ".tar.bz2", ".tar", ".zip"] as const;
export const archiveOf = (name: string): (typeof ARCHIVES)[number] | undefined => ARCHIVES.find((a) => name.endsWith(a));

// Where it resolves is checked when it is fetched (fetch.ts).
export function urlProblem(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length > URL_MAX) return jobs.toolUrlTooLong(URL_MAX);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return jobs.toolUrlNotUrl;
  }
  if (u.protocol !== "https:") return jobs.toolUrlHttps;
  if (u.username || u.password) return jobs.toolUrlNoUser;
  if (!u.hostname) return jobs.toolUrlNoHost;
  if (/[^\x21-\x7e]/.test(raw)) return jobs.toolUrlPrintable;
  return undefined;
}

const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function checkTools(c: { tools?: unknown }): void {
  if (!("tools" in c)) return;
  const t = c.tools;
  if (!plainObject(t)) throw new Error(jobs.toolsSettingsIs);
  for (const k of Object.keys(t)) if (!KEYS.includes(k)) throw new Error(jobs.toolsNoKey(k.replace(/[^\x20-\x7e]/g, "").slice(0, 40)));
  if ("enabled" in t && typeof t.enabled !== "boolean") throw new Error(jobs.toolsEnabledBool);
  if ("maxGB" in t && (typeof t.maxGB !== "number" || !Number.isFinite(t.maxGB) || t.maxGB <= 0 || t.maxGB > MAX_GB)) throw new Error(jobs.toolsMaxGB(MAX_GB));
  if (!("entries" in t)) return;
  if (!Array.isArray(t.entries) || t.entries.length > MAX_ENTRIES) throw new Error(jobs.toolsEntriesList(MAX_ENTRIES));
  const seen = new Set<string>();
  t.entries.forEach((e: unknown, i: number) => {
    const at = jobs.toolsEntryAt(i);
    if (!plainObject(e)) throw new Error(jobs.toolsEntryIsPin(at));
    for (const k of Object.keys(e)) if (!ENTRY_KEYS.includes(k)) throw new Error(jobs.toolsEntryNoKey(at, k.replace(/[^\x20-\x7e]/g, "").slice(0, 40)));
    if (typeof e.name !== "string" || !NAME.test(e.name) || e.name.includes("..")) throw new Error(jobs.toolsEntryName(at));
    if (!(TOOL_OS as readonly unknown[]).includes(e.os)) throw new Error(jobs.toolsEntryOs(at));
    const why = urlProblem(e.url as string);
    if (why) throw new Error(jobs.toolsEntryUrl(at, why));
    if (typeof e.sha256 !== "string" || !HEX.test(e.sha256)) throw new Error(jobs.toolsEntrySha(at));
    const key = `${e.os}/${e.name}`;
    if (seen.has(key)) throw new Error(jobs.toolsEntryNameTwice(at, e.os as string));
    seen.add(key);
    if (!("toolcache" in e)) return;
    const tc = e.toolcache;
    if (!plainObject(tc)) throw new Error(jobs.toolsToolcache(at));
    for (const k of Object.keys(tc)) if (!CACHE_KEYS.includes(k)) throw new Error(jobs.toolsToolcacheNoKey(at, k.replace(/[^\x20-\x7e]/g, "").slice(0, 40)));
    if (typeof tc.tool !== "string" || !TOOL.test(tc.tool) || tc.tool.includes("..")) throw new Error(jobs.toolsToolcacheTool(at));
    if (typeof tc.version !== "string" || !VERSION.test(tc.version) || tc.version.includes("..")) throw new Error(jobs.toolsToolcacheVersion(at));
    if (typeof tc.arch !== "string" || !ARCH.test(tc.arch)) throw new Error(jobs.toolsToolcacheArch(at));
    if ("strip" in tc && (!Number.isInteger(tc.strip) || (tc.strip as number) < 0 || (tc.strip as number) > 3)) throw new Error(jobs.toolsToolcacheStrip(at));
    if (!archiveOf(e.name)) throw new Error(jobs.toolsEntryArchive(at, ARCHIVES.join(", ")));
  });
}

export interface ToolsView {
  enabled: boolean;
  maxGB: number;
  entries: ToolEntry[];
}

export function toolsOf(c: { tools?: ToolsSettings; base?: { tools?: ToolsSettings } }): ToolsView {
  const t = c.base?.tools ?? c.tools ?? {};
  return { enabled: t.enabled !== false, maxGB: t.maxGB ?? DEFAULT_MAX_GB, entries: [...(t.entries ?? [])] };
}

export const entriesFor = (v: ToolsView, os: ToolOs): ToolEntry[] => v.entries.filter((e) => e.os === os).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
