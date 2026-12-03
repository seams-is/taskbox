// The "Op deadlines" row: an op past its deadline that can't be cancelled, or is past its point of no return, is never ended by the deadline (core/child.ts), so it FAILs here until it ends.
import type { Check, CheckContext } from "../checks.ts";
import { listOps, type OpFolder } from "../core/ops.ts";
import { rootStateOf } from "../core/paths.ts";
import type { Row } from "../core/rows.ts";
import { guard, guard as guardText } from "../copy/index.ts";

export async function overrunRow(c: CheckContext, ops?: Pick<OpFolder, "dir" | "owner">): Promise<Omit<Check, "name">> {
  const f = ops ?? { dir: rootStateOf(c.paths).ops, owner: c.rootUid ?? 0 };
  const late = listOps(f).ops.filter((o) => o.state === "running" && (o.child as { overrun?: unknown } | undefined)?.overrun === true);
  const unclocked = listOps(f).ops.filter((o) => o.state === "running" && typeof (o.child as { limitMs?: unknown } | undefined)?.limitMs === "number" && (o.child as { monoAt?: unknown }).monoAt === undefined);
  if (!late.length && unclocked.length) return { status: "WARN", detail: guard.deadlinesNoClock(unclocked.slice(0, 3).map((o) => guard.deadlineOp(o.type, o.id)).join(", ")) };
  if (!late.length) return { status: "OK", detail: guard.deadlinesNone };
  return { status: "FAIL", detail: guard.deadlinesPast(late.slice(0, 3).map((o) => guardText.deadlineOp(o.type, o.id)).join(", ")) };
}

export const OP_ROWS: Row[] = [{ name: guard.deadlinesRow, fn: overrunRow, order: 2116, in: ["check", "away"] }];
