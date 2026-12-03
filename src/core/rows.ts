// A package that adds a check row adds a file of rows, and never edits checks.ts, the loop or the
// install. prestart rows run before every VM start; preflight rows run before an install, as root.
import type { Check, CheckContext } from "../checks.ts";
import { guard } from "../copy/index.ts";

export type RowFn = (c: CheckContext) => Promise<Omit<Check, "name">>;
export const PLACES = ["prestart", "check", "away", "preflight"] as const;
export type Place = (typeof PLACES)[number];

export interface Row {
  name: string;
  fn: RowFn;
  order: number;
  in: readonly Place[];
  when?: (c: CheckContext) => boolean;
}

// With no context, rows with a when are left out.
export function rowsFor(rows: readonly Row[], place: Place, c?: CheckContext): [string, RowFn][] {
  return rows
    .filter((r) => r.in.includes(place) && (r.when === undefined || (c !== undefined && r.when(c))))
    .sort((a, b) => a.order - b.order)
    .map((r) => [r.name, r.fn]);
}

export function rowsProblem(rows: readonly Row[]): string | undefined {
  for (const place of PLACES) {
    const here = rows.filter((r) => r.in.includes(place));
    const names = new Set<string>();
    const orders = new Set<number>();
    for (const r of here) {
      if (!Number.isSafeInteger(r.order) || r.order < 0) return guard.rowNoPlace(r.name);
      if (names.has(r.name)) return guard.rowTwice(place, r.name);
      if (orders.has(r.order)) return guard.rowPlaceTwice(place, r.order);
      names.add(r.name);
      orders.add(r.order);
    }
  }
  return undefined;
}

// Steps of 10, so a later row can sit between two.
export const numbered = (list: readonly (readonly [string, RowFn])[], base: number, places: readonly Place[]): Row[] => list.map(([name, fn], i) => ({ name, fn, order: base + i * 10, in: places }));
