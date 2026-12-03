// The "Guard passes" row: a pass that couldn't start or keeps failing is a FAIL, read from the guard's own record (guard.ts writeGuard).
import type { Check, CheckContext } from "../checks.ts";
import { readGuard } from "../guard.ts";
import type { Row } from "../core/rows.ts";
import { guard as guardText } from "../copy/index.ts";

export async function guardPassesRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const g = readGuard(c.paths, c.sys.now(), c.rootUid ?? 0);
  if (!g) return { status: "SKIP", detail: guardText.passesRecordUnreadable };
  const bad = Array.isArray(g.passes) ? g.passes.filter((l): l is string => typeof l === "string").slice(0, 5) : [];
  if (!bad.length) return { status: "OK", detail: guardText.passesAllRun };
  return { status: "FAIL", detail: guardText.passesFailing(bad.map((l) => l.replace(/[^\x20-\x7e]/g, " ").slice(0, 160)).join("; ")) };
}

export const GUARD_ROWS: Row[] = [{ name: guardText.passesRow, fn: guardPassesRow, order: 2115, in: ["check", "away"] }];
