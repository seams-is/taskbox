// What the tool cache shows: the loop's record of it, the "Tool cache" row, and the list screens.
import type { Kind } from "../settings/kinds.ts";
import { KIND_WORD } from "../settings/kinds.ts";
import type { ToolOs } from "./settings.ts";
import { jobs } from "../copy/index.ts";

export type PinState = "held" | "missing" | "failed";
export interface PinView {
  name: string;
  os: ToolOs;
  sha256: string;
  bytes?: number;
  state: PinState;
  why?: string;
}
export interface BaseView {
  kind: Kind;
  name: string;
  gen: string;
  image: string;
  bakedAt: number;
  diskSha256?: string;
  diskBytes?: number;
}
export interface ToolsState {
  enabled: boolean;
  at: number;
  maxGB: number;
  bytes: number;
  pins: PinView[];
  gens: Partial<Record<ToolOs, string>>;
  bases: BaseView[];
  sources: Partial<Record<Kind, string>>;
  why?: string; // the last failure that isn't one pin's
  bakeWhy?: Partial<Record<Kind, string>>;
  bakeFails?: Partial<Record<Kind, number>>;
  cleanupWhy?: string;
  cleanupFails?: number;
  doing?: string;
}

const time = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const mb = (bytes: number) => jobs.toolsMb(Math.round(bytes / 1e6));
const short = (id: string) => id.slice(0, 7);

export function toolsStateOf(v: unknown): ToolsState | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const t = v as Partial<ToolsState>;
  if (typeof t.enabled !== "boolean" || !Array.isArray(t.pins) || !Array.isArray(t.bases) || typeof t.bytes !== "number") return undefined;
  return t as ToolsState;
}

const baseOf = (t: ToolsState | undefined, kind: Kind): BaseView | undefined => {
  const src = t?.sources[kind];
  return src ? t!.bases.find((x) => x.name === src) : undefined;
};

function inUse(t: ToolsState): { total: number; byKind: Partial<Record<Kind, number>> } {
  const byKind: Partial<Record<Kind, number>> = {};
  let total = 0;
  for (const k of Object.keys(t.sources) as Kind[]) {
    if (!baseOf(t, k)) continue;
    const n = t.pins.filter((p) => p.os === k && p.state === "held").length;
    byKind[k] = n;
    total += n;
  }
  return { total, byKind };
}

export function toolsLine(t: ToolsState): string {
  if (!t.enabled) return jobs.toolsLineOff;
  if (!t.pins.length) return jobs.toolsLineNone;
  const u = inUse(t);
  const per = (Object.entries(u.byKind) as [Kind, number][]).map(([k, n]) => jobs.toolsLineKind(KIND_WORD[k], n)).join(", ");
  const gens = Object.values(t.gens).map((g) => short(g!));
  const used = t.bases.filter((b) => Object.values(t.sources).includes(b.name));
  const baked = used.length ? jobs.toolsLineBaked(time(Math.max(...used.map((b) => b.bakedAt)))) : "";
  return jobs.toolsLineInUse(u.total, t.pins.length, per ? jobs.toolsLinePer(per) : "", mb(t.bytes), gens.length ? jobs.toolsLineGen(gens.join(" and ")) : "", baked, t.doing ? jobs.toolsLineDoing(t.doing) : "");
}

// Jobs run either way: a pin that isn't baked in is downloaded. FAIL once a bake has failed 3 times
// in a row, or as soon as a cleanup left disk behind, so someone looks.
export function toolsRow(t: ToolsState | undefined): { status: "OK" | "WARN" | "FAIL" | "SKIP"; detail: string } {
  if (!t) return { status: "SKIP", detail: jobs.toolsRowNotRead };
  const line = toolsLine(t);
  if (!t.enabled || !t.pins.length) return { status: "OK", detail: line };
  const bad = t.pins.filter((p) => p.state !== "held").map((p) => jobs.toolsRowPin(p.name, p.why ?? jobs.toolsRowNotFetched));
  const bakes = (Object.entries(t.bakeWhy ?? {}) as [Kind, string][]).map(([k, w]) => jobs.toolsRowBake(KIND_WORD[k], w));
  const why = [...bad, ...bakes, ...(t.cleanupWhy ? [jobs.toolsRowCleanup(t.cleanupWhy)] : []), ...(t.why ? [t.why] : [])];
  const alarm = Object.values(t.bakeFails ?? {}).some((n) => (n ?? 0) >= 3) || (t.cleanupFails ?? 0) >= 1;
  if (alarm) return { status: "FAIL", detail: jobs.toolsRowFail(line, why.join("; ")) };
  if (!why.length && inUse(t).total === t.pins.filter((p) => p.state === "held").length) return { status: "OK", detail: line };
  return { status: "WARN", detail: jobs.toolsRowWarn(line, why.join("; ") || jobs.toolsRowWaitingSlot) };
}

export function toolsScreen(t: ToolsState | undefined): string[] {
  if (!t) return [jobs.toolsScreenNotRead];
  const out = [jobs.toolsScreenLine(toolsLine(t))];
  if (!t.enabled) return out;
  for (const p of t.pins) out.push(`  ${p.os.padEnd(5)}  ${p.name.padEnd(28)}  ${p.state.padEnd(7)}  ${p.bytes !== undefined ? mb(p.bytes).padStart(7) : "      -"}  ${p.sha256.slice(0, 12)}${p.why ? `  ${p.why}` : ""}`);
  for (const k of Object.keys(t.sources) as Kind[]) {
    const b = baseOf(t, k);
    out.push(b ? jobs.toolsScreenBase(KIND_WORD[k], b.name, short(b.gen), time(b.bakedAt), b.diskSha256 ? jobs.toolsDisk(b.diskSha256.slice(0, 12)) : "", b.diskBytes ? jobs.toolsDiskBytes(mb(b.diskBytes)) : "") : jobs.toolsScreenNoBase(KIND_WORD[k]));
  }
  return out;
}

export function baseColumn(t: ToolsState | undefined, kind: Kind): string {
  const b = baseOf(t, kind);
  return b ? jobs.toolsBaseColumn(b.name, short(b.gen), time(b.bakedAt), b.diskSha256 ? jobs.toolsDisk(b.diskSha256.slice(0, 12)) : "") : jobs.toolsBaseNone;
}
