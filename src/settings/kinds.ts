import type { Paths } from "../config.ts";
import type { Config } from "./core.ts";

export type Kind = "macos" | "linux";
export const KIND_WORD: Record<Kind, string> = { macos: "macOS", linux: "Linux" };
export const DEFAULT_TURN_IDLE_MINUTES = 5;
export const DEFAULT_QUIET_TURN_MINUTES = 30;

export interface KindSettings {
  label: string;
  mergeLabel?: string;
  labels?: string[];
  image: string;
  imageName?: string;
  imageGB?: number;
  vmCpus: number;
  vmMemoryMB: number;
  maxAtOnce?: number;
  sizes?: SizeSettings[];
  warmSize?: string;
}

export interface SizeSettings {
  name: string;
  labels: string[];
  vmCpus: number;
  vmMemoryMB: number;
  maxAtOnce?: number;
}

export interface BudgetSettings {
  boxKeepsGB?: number;
  vmsAtMost?: number;
  cpuBudget?: number;
}

export function kindsOf(cfg: Config): Kind[] {
  return (cfg.base ?? cfg).linux ? ["macos", "linux"] : ["macos"];
}

// Apple's licence lets one Mac run at most 2 macOS VMs at once, and Tart refuses a third.
export const MACOS_MAX = 2;
export const MAX_SLOTS = 6;
export const V2_MAX_SLOTS = 4;
export const DEFAULT_SIZE = "default";
export const MAX_SIZES = 4;
const SIZE_NAME = /^[a-z][a-z0-9-]{0,19}$/;

// The last label is the box's own, <box>-<kind>, which no other box has, so the box's test job runs only here.
export function labelsFor(cfg: Config, kind: Kind): string[] {
  const c = forKind(cfg, kind);
  const set = c.labels?.length ? [...c.labels] : c.mergeLabel ? [c.label, c.mergeLabel] : [c.label];
  const own = boxLabelFor(cfg, kind);
  return own && !set.some((l) => l.toLowerCase() === own) ? [...set, own] : set;
}
export function boxLabelFor(cfg: Config, kind: Kind): string | undefined {
  const l = `${String((cfg.base ?? cfg).runnerNamePrefix ?? "").toLowerCase()}-${kind}`;
  return /^[a-z0-9][a-z0-9-]{0,49}$/.test(l) && !l.startsWith("-") ? l : undefined;
}

export const ANY_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/;
export const RUNNER_DEFAULT_LABELS = ["self-hosted", "macos", "linux", "windows", "arm64", "x64", "arm"];
// The labels GitHub gives each kind's runners itself: a job that asks for any other default, such as
export function runnerDefaults(kind: Kind): string[] {
  return ["self-hosted", kind === "macos" ? "macos" : "linux", "arm64"];
}

export function kindOfLabel(cfg: Config, label: string): Kind | undefined {
  return kindsOf(cfg).find((k) => allLabelsFor(cfg, k).includes(label));
}

export interface Size {
  name: string;
  labels: string[];
  vmCpus: number;
  vmMemoryMB: number;
  maxAtOnce?: number;
}
export function sizesOf(cfg: Config, kind: Kind): Size[] {
  const c = forKind(cfg, kind);
  const own: Size = { name: DEFAULT_SIZE, labels: labelsFor(cfg, kind), vmCpus: c.vmCpus, vmMemoryMB: c.vmMemoryMB, ...(c.maxAtOnce !== undefined ? { maxAtOnce: c.maxAtOnce } : {}) };
  return [own, ...(c.sizes ?? []).map((s) => ({ name: s.name, labels: [...s.labels], vmCpus: s.vmCpus, vmMemoryMB: s.vmMemoryMB, ...(s.maxAtOnce !== undefined ? { maxAtOnce: s.maxAtOnce } : {}) }))];
}
export function sizeOf(cfg: Config, kind: Kind, name?: string): Size {
  const all = sizesOf(cfg, kind);
  return all.find((s) => s.name === name) ?? all[0]!;
}
export const warmSizeOf = (cfg: Config, kind: Kind): Size => sizeOf(cfg, kind, forKind(cfg, kind).warmSize);
export const smallestSize = (cfg: Config, kind: Kind): Size => [...sizesOf(cfg, kind)].sort(bySize)[0]!;
export const bySize = (a: Pick<Size, "vmMemoryMB" | "vmCpus">, b: Pick<Size, "vmMemoryMB" | "vmCpus">) => a.vmMemoryMB - b.vmMemoryMB || a.vmCpus - b.vmCpus;
export function allLabelsFor(cfg: Config, kind: Kind): string[] {
  return [...new Set(sizesOf(cfg, kind).flatMap((s) => s.labels))];
}
export const boxLabels = (cfg: Config): string[] => [...new Set(kindsOf(cfg).flatMap((k) => allLabelsFor(cfg, k)))].sort();
export function forSize(cfg: Config, kind: Kind, name?: string): Config {
  const s = sizeOf(cfg, kind, name);
  return { ...forKind(cfg, kind), vmCpus: s.vmCpus, vmMemoryMB: s.vmMemoryMB };
}
export const sizeWord = (kind: Kind, name?: string): string => (!name || name === DEFAULT_SIZE ? KIND_WORD[kind] : `${KIND_WORD[kind]} ${name}`);

// Memory the box couldn't read is undefined: then no VM starts beside another (fails closed).
export interface Budget {
  memoryMB?: number;
  cpus?: number;
}
export function budgetOf(cfg: Config, totalGB: number | undefined, logicalCpus: number | undefined): Budget {
  const b = cfg.base ?? cfg;
  const keeps = keepsOf(cfg, totalGB ?? 0);
  const cpus = b.cpuBudget ?? logicalCpus;
  return { ...(totalGB !== undefined ? { memoryMB: Math.max(0, Math.round((totalGB - keeps) * 1000)) } : {}), ...(cpus !== undefined ? { cpus } : {}) };
}
export function keepsOf(cfg: Config, totalGB: number): number {
  const set = (cfg.base ?? cfg).boxKeepsGB;
  return set ?? Math.min(16, Math.max(4, Math.round(totalGB * 0.35)));
}
export function vmsAtMostOf(cfg: Config): number {
  const n = cfg.vmsAtMost ?? cfg.vmsAtOnce;
  return Number.isInteger(n) && n! >= 1 ? n! : 1;
}
export const kindCapOf = (kind: Kind, vmsAtMost: number): number => (kind === "macos" ? Math.min(MACOS_MAX, vmsAtMost) : vmsAtMost);
export function capOf(s: Pick<Size, "maxAtOnce" | "vmMemoryMB">, budget: Budget, vmsAtMost: number): number {
  if (s.maxAtOnce !== undefined) return Math.min(s.maxAtOnce, vmsAtMost);
  return budget.memoryMB !== undefined && s.vmMemoryMB > budget.memoryMB / 2 ? 1 : vmsAtMost;
}

export function mergeLabels(cfg: Config): Set<string> {
  return new Set(kindsOf(cfg).flatMap((k) => forKind(cfg, k).mergeLabel ?? []));
}

export function forKind(cfg: Config, kind: Kind): Config {
  const base = cfg.base ?? cfg;
  if (kind === "macos") return { ...base, kind: "macos", base };
  if (!base.linux) throw new Error("taskbox.json has no linux kind");
  // A kind's labels and sizes are its own: Linux never takes the macOS labels, merge label or sizes.
  const { labels: _l, mergeLabel: _m, sizes: _s, maxAtOnce: _c, warmSize: _w, ...shared } = base;
  return { ...shared, ...base.linux, kind: "linux", base };
}

export function pathsForKind(p: Paths, kind: Kind): Paths {
  return kind === "linux" ? { ...p, pull: p.pullLinux, runnerTarball: p.runnerTarballLinux } : p;
}

// The pin is host/repo@sha256:<digest>: Tart names an unfinished pull by the MD5 of exactly that.
export const IMAGE_PIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;

export function checkKind(k: Partial<KindSettings>, where: string): void {
  if (typeof k.label !== "string" || !ANY_LABEL.test(k.label) || RUNNER_DEFAULT_LABELS.includes(k.label.toLowerCase())) throw new Error(`taskbox.json: ${where}label is a label of letters, digits, . _ and -, never one every runner has`);
  if (typeof k.image !== "string" || !IMAGE_PIN.test(k.image)) throw new Error(`taskbox.json: ${where}image is pinned by digest, as host/repo@sha256:<64 hex>`);
  if (!Number.isInteger(k.vmCpus) || k.vmCpus! < 1 || k.vmCpus! > 8) throw new Error(`taskbox.json: ${where}vmCpus is 1 to 8`);
  if (!Number.isInteger(k.vmMemoryMB) || k.vmMemoryMB! < 4096 || k.vmMemoryMB! > 24576) throw new Error(`taskbox.json: ${where}vmMemoryMB is 4096 to 24576`);
  if (k.mergeLabel !== undefined && (typeof k.mergeLabel !== "string" || !ANY_LABEL.test(k.mergeLabel) || RUNNER_DEFAULT_LABELS.includes(k.mergeLabel.toLowerCase()))) throw new Error(`taskbox.json: ${where}mergeLabel is a label of letters, digits, . _ and -, never one every runner has`);
  if (k.imageGB !== undefined && (typeof k.imageGB !== "number" || !Number.isFinite(k.imageGB) || k.imageGB < 0 || k.imageGB > 500)) throw new Error(`taskbox.json: ${where}imageGB is 0 to 500`);
  if (k.imageName !== undefined && (typeof k.imageName !== "string" || !/^[\x20-\x7e]{1,80}$/.test(k.imageName))) throw new Error(`taskbox.json: ${where}imageName is up to 80 printable characters`);
}

export function checkLabels(c: Config): void {
  for (const [where, k] of [["", c], ["linux.", c.linux]] as const) {
    if (!k || !("labels" in k)) continue;
    const l: unknown = k.labels;
    if (!Array.isArray(l) || !l.length || l.length > 8 || l.some((x) => typeof x !== "string" || !ANY_LABEL.test(x))) throw new Error(`taskbox.json: ${where}labels is 1 to 8 labels, letters, digits, . _ and -`);
    if (l.some((x) => RUNNER_DEFAULT_LABELS.includes((x as string).toLowerCase()))) throw new Error(`taskbox.json: ${where}labels names a label every runner has, such as self-hosted`);
    // GitHub matches labels without regard to case, so the box does too.
    if (new Set((l as string[]).map((x) => x.toLowerCase())).size !== l.length) throw new Error(`taskbox.json: ${where}labels names a label twice`);
    if (l[0] !== k.label) throw new Error(`taskbox.json: ${where}labels starts with ${where}label`);
    if (k.mergeLabel !== undefined && !l.includes(k.mergeLabel)) throw new Error(`taskbox.json: ${where}labels includes ${where}mergeLabel`);
  }
  const own = kindsOf(c).flatMap((k) => labelsFor(c, k).map((x) => x.toLowerCase()));
  if (new Set(own).size !== own.length) throw new Error("taskbox.json: no two kinds share a label");
  const all = kindsOf(c).flatMap((k) => sizesOf(c, k).flatMap((s) => s.labels.map((x) => x.toLowerCase())));
  if (new Set(all).size !== all.length) throw new Error("taskbox.json: no label is in two sizes, and no two kinds share a label");
}

const int = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const SIZE_KEYS = ["name", "labels", "vmCpus", "vmMemoryMB", "maxAtOnce"];

export function checkSizes(c: Config): void {
  if ("boxKeepsGB" in c && (typeof c.boxKeepsGB !== "number" || !Number.isFinite(c.boxKeepsGB) || c.boxKeepsGB < 4 || c.boxKeepsGB > 512)) throw new Error("taskbox.json: boxKeepsGB is what the box keeps for itself and its users, 4 to 512");
  if ("vmsAtMost" in c && !int(c.vmsAtMost, 1, MAX_SLOTS)) throw new Error(`taskbox.json: vmsAtMost is the most VMs at once, 1 to ${MAX_SLOTS}`);
  if ("cpuBudget" in c && !int(c.cpuBudget, 1, 256)) throw new Error("taskbox.json: cpuBudget is the most vCPUs across the VMs, 1 to 256");
  for (const [where, k] of [["", c], ["linux.", c.linux]] as const) {
    if (!k) continue;
    if ("maxAtOnce" in k && !int(k.maxAtOnce, 1, MAX_SLOTS)) throw new Error(`taskbox.json: ${where}maxAtOnce is 1 to ${MAX_SLOTS}`);
    const names = new Set([DEFAULT_SIZE]);
    if ("sizes" in k) {
      const l: unknown = k.sizes;
      if (!Array.isArray(l) || l.length > MAX_SIZES) throw new Error(`taskbox.json: ${where}sizes is a list of at most ${MAX_SIZES} sizes`);
      for (const x of l as unknown[]) {
        const s = x as Partial<SizeSettings>;
        if (!s || typeof s !== "object" || Array.isArray(s) || Object.keys(s).some((key) => !SIZE_KEYS.includes(key))) throw new Error(`taskbox.json: each of ${where}sizes has only ${SIZE_KEYS.join(", ")}`);
        if (typeof s.name !== "string" || !SIZE_NAME.test(s.name) || names.has(s.name)) throw new Error(`taskbox.json: each of ${where}sizes has its own short name in lower case, never ${DEFAULT_SIZE}`);
        names.add(s.name);
        const ls: unknown = s.labels;
        if (!Array.isArray(ls) || !ls.length || ls.length > 8 || ls.some((y) => typeof y !== "string" || !ANY_LABEL.test(y))) throw new Error(`taskbox.json: ${where}sizes ${s.name} has 1 to 8 labels, letters, digits, . _ and -`);
        if (ls.some((y) => RUNNER_DEFAULT_LABELS.includes((y as string).toLowerCase()))) throw new Error(`taskbox.json: ${where}sizes ${s.name} names a label every runner has, such as self-hosted`);
        if (!int(s.vmCpus, 1, 8)) throw new Error(`taskbox.json: ${where}sizes ${s.name} vmCpus is 1 to 8`);
        if (!int(s.vmMemoryMB, 4096, 24576)) throw new Error(`taskbox.json: ${where}sizes ${s.name} vmMemoryMB is 4096 to 24576`);
        if ("maxAtOnce" in s && !int(s.maxAtOnce, 1, MAX_SLOTS)) throw new Error(`taskbox.json: ${where}sizes ${s.name} maxAtOnce is 1 to ${MAX_SLOTS}`);
      }
    }
    if ("warmSize" in k && (typeof k.warmSize !== "string" || !names.has(k.warmSize))) throw new Error(`taskbox.json: ${where}warmSize names one of its sizes, or ${DEFAULT_SIZE}`);
  }
}
