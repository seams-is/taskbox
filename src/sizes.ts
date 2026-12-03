// Sizes by label, as people read them: each kind's sizes, the VMs' budget, what fits beside the VMs up now, the mixes that fit, and the size suggestions (usage.ts).
import { type Budget, budgetOf, capOf, type Config, type Kind, kindCapOf as kindCap, KIND_WORD, kindsOf, type Size, sizeOf, sizesOf, vmsAtMostOf } from "./config.ts";
import type { SizeShape, UsageRun } from "./usage.ts";
import { jobUsage, jobUsageLines } from "./usage.ts";
import { jobs } from "./copy/index.ts";

export interface SizeRow {
  kind: Kind;
  name: string;
  labels: string[];
  cpus: number;
  memoryMB: number;
  cap: number;
  fits: boolean;
  fitsNow?: boolean;
}
export interface SizesView {
  budget: Budget;
  totalGB?: number;
  vmsAtMost: number;
  sizes: SizeRow[];
  up: { kind: Kind; size: string }[];
  mixes: { kind: Kind; size: string; n: number }[][];
}

const gb = (mb: number) => (mb / 1024).toFixed(1);
const gib = (mb: number) => Math.round(mb / 1024);
export const sizeName = (r: { kind: Kind; name: string }) => (r.name === "default" ? jobs.sizeNameDefault(KIND_WORD[r.kind]) : jobs.sizeNamed(KIND_WORD[r.kind], r.name));
const all = (cfg: Config): { kind: Kind; s: Size }[] => kindsOf(cfg).flatMap((k) => sizesOf(cfg, k).map((s) => ({ kind: k, s })));

export function sizesView(cfg: Config, totalGB: number | undefined, logicalCpus: number | undefined, up: { kind: Kind; size: string }[] = []): SizesView {
  const budget = budgetOf(cfg, totalGB, logicalCpus);
  const n = vmsAtMostOf(cfg);
  const known = budget.memoryMB !== undefined;
  const fit = (memoryMB: number, cpus: number) => known && memoryMB <= budget.memoryMB! && (budget.cpus === undefined || cpus <= budget.cpus);
  const held = up.reduce((a, u) => ({ mem: a.mem + sizeOf(cfg, u.kind, u.size).vmMemoryMB, cpus: a.cpus + sizeOf(cfg, u.kind, u.size).vmCpus }), { mem: 0, cpus: 0 });
  const rows = all(cfg).map(({ kind, s }) => {
    const cap = capOf(s, budget, n);
    const count = (pred: (u: { kind: Kind; size: string }) => boolean) => up.filter(pred).length;
    const capsOk = up.length < n && count((u) => u.kind === kind) < kindCap(kind, n) && count((u) => u.kind === kind && u.size === s.name) < cap;
    return { kind, name: s.name, labels: s.labels, cpus: s.vmCpus, memoryMB: s.vmMemoryMB, cap, fits: fit(s.vmMemoryMB, s.vmCpus), ...(known ? { fitsNow: capsOk && fit(held.mem + s.vmMemoryMB, held.cpus + s.vmCpus) } : {}) };
  });
  return { budget, ...(totalGB !== undefined ? { totalGB } : {}), vmsAtMost: n, sizes: rows, up, mixes: known ? mixes(rows, budget, n) : [] };
}

// Every mix of sizes that fits the budget and has no room for one more VM of any size: the most VMs first. At most 8.
export function mixes(rows: SizeRow[], budget: Budget, n: number, most = 8): { kind: Kind; size: string; n: number }[][] {
  const out: number[][] = [];
  const counts = rows.map(() => 0);
  const ok = (c: number[]) => {
    const mem = c.reduce((a, x, i) => a + x * rows[i]!.memoryMB, 0);
    const cpus = c.reduce((a, x, i) => a + x * rows[i]!.cpus, 0);
    const vms = c.reduce((a, x) => a + x, 0);
    const byKind = (k: Kind) => c.reduce((a, x, i) => a + (rows[i]!.kind === k ? x : 0), 0);
    return vms <= n && mem <= budget.memoryMB! && (budget.cpus === undefined || cpus <= budget.cpus) && c.every((x, i) => x <= rows[i]!.cap) && (["macos", "linux"] as Kind[]).every((k) => byKind(k) <= kindCap(k, n));
  };
  const walk = (i: number) => {
    if (i === rows.length) {
      if (counts.some((x) => x) && rows.every((_, j) => !ok(counts.map((x, k) => (k === j ? x + 1 : x))))) out.push([...counts]);
      return;
    }
    for (let x = 0; x <= rows[i]!.cap; x++) {
      counts[i] = x;
      if (!ok(counts)) break;
      walk(i + 1);
    }
    counts[i] = 0;
  };
  walk(0);
  const total = (c: number[]) => c.reduce((a, x) => a + x, 0);
  return out
    .sort((a, b) => total(b) - total(a))
    .slice(0, most)
    .map((c) => c.flatMap((x, i) => (x ? [{ kind: rows[i]!.kind, size: rows[i]!.name, n: x }] : [])));
}

export function budgetLine(v: SizesView): string {
  if (v.budget.memoryMB === undefined) return jobs.budgetUnreadable(v.vmsAtMost);
  return jobs.budgetLine(gb(v.budget.memoryMB), v.budget.cpus !== undefined ? jobs.budgetCpus(v.budget.cpus) : "", v.vmsAtMost);
}

export function sizesRow(v: SizesView): { status: "OK" | "SKIP" | "FAIL"; detail: string } {
  const byKind = (["linux", "macos"] as Kind[])
    .map((k) => v.sizes.filter((r) => r.kind === k))
    .filter((rs) => rs.length)
    .map((rs) => jobs.sizesRowKind(KIND_WORD[rs[0]!.kind], [...rs].sort((a, b) => a.memoryMB - b.memoryMB).map((r) => jobs.sizesRowSize(r.name, r.cpus, gib(r.memoryMB))).join(", ")))
    .join("; ");
  if (v.budget.memoryMB === undefined) return { status: "SKIP", detail: jobs.sizesRowDetail(byKind, budgetLine(v)) };
  const big = v.sizes.filter((r) => !r.fits);
  if (big.length) return { status: "FAIL", detail: jobs.sizesRowTooBig(big.map((r) => jobs.sizesRowNeeds(sizeName(r), gb(r.memoryMB), r.cpus)).join("; "), ((v.totalGB ?? 0) * 1e9 / 1024 ** 3).toFixed(0), budgetLine(v)) };
  return { status: "OK", detail: jobs.sizesRowDetail(byKind, budgetLine(v)) };
}

export function sizesScreen(v: SizesView, runs: UsageRun[], cfg: Config): string[] {
  const out: string[] = [jobs.sizesHeading];
  for (const r of v.sizes) {
    const now = r.fitsNow === undefined ? "" : r.fitsNow ? jobs.sizesOneMoreFits : jobs.sizesNoMoreFits;
    out.push(jobs.sizesScreenSize(sizeName(r), r.cpus, gib(r.memoryMB), r.cap, r.labels.join(", "), r.fits ? "" : jobs.sizesNeverFits, now));
  }
  out.push("", budgetLine(v));
  if (v.up.length) out.push(jobs.sizesUpNow(v.up.map((u) => sizeName({ kind: u.kind, name: u.size })).join(", ")));
  if (v.mixes.length) {
    out.push("", jobs.sizesMixesHeading);
    for (const m of v.mixes) out.push(jobs.sizesMix(m.map((x) => jobs.sizesMixOne(x.n, sizeName({ kind: x.kind, name: x.size }))).join(", ")));
  }
  const shapes = shapesOf(cfg);
  const lines = jobUsageLines(jobUsage(runs, shapes), shapes);
  out.push("", jobs.sizesSuggestionsHeading);
  out.push(...(lines.length ? lines.map((l) => jobs.sizesSuggestion(l)) : [jobs.sizesSuggestionsNone]));
  return out;
}

export const shapesOf = (cfg: Config): SizeShape[] => all(cfg).map(({ kind, s }) => ({ kind, name: s.name, labels: s.labels, vmCpus: s.vmCpus, vmMemoryMB: s.vmMemoryMB }));

export function upFromLoop(slots: Record<string, { slot?: unknown; vmKind?: unknown; size?: unknown }> | undefined): { kind: Kind; size: string }[] {
  return Object.values(slots ?? {}).flatMap((s) => ((s.vmKind === "macos" || s.vmKind === "linux") && s.slot !== "idle" ? [{ kind: s.vmKind as Kind, size: typeof s.size === "string" ? s.size : "default" }] : []));
}

export function holdsLine(budget: Budget, held: { memoryMB?: number; cpus?: number }[]): string {
  if (budget.memoryMB === undefined) return jobs.holdsUnreadable;
  const mem = held.reduce((n, h) => n + (h.memoryMB ?? 0), 0);
  const cpus = held.reduce((n, h) => n + (h.cpus ?? 0), 0);
  return jobs.holdsLine(gb(mem), gb(budget.memoryMB), budget.cpus !== undefined ? jobs.holdsCpus(cpus, budget.cpus) : "");
}
