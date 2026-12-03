// The "Loop clock" row: the loop's job ceilings use the monotonic clock alone (loop.ts), so while it can't be read the ceilings wait and this row FAILs.
import type { Check, CheckContext } from "../checks.ts";
import { readStateJson } from "../config.ts";
import type { Row } from "../core/rows.ts";
import { guard } from "../copy/index.ts";

export async function clockRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const u = readStateJson<{ clockUnread?: { since?: unknown; misses?: unknown } }>(c.paths.loopState)?.clockUnread;
  if (!u) return { status: "OK", detail: guard.clockRead };
  const since = typeof u.since === "number" ? guard.clockSince(new Date(u.since).toISOString().slice(11, 16)) : "";
  return { status: "FAIL", detail: guard.clockUnreadable(since) };
}

export const CLOCK_ROWS: Row[] = [{ name: guard.clockRow, fn: clockRow, order: 2117, in: ["check", "away"] }];
