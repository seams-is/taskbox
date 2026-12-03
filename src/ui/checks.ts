// taskbox check's rows and end, in print.ts's look: at the box as each row ends, and on the controller from the answer.
import { status } from "../copy/index.ts";
import { dim, type Line, result, summary } from "./print.ts";

type Row = { name: string; status: string; detail?: string; fix?: string };

// One finished row. A skipped row prints nothing here: checkSkipped lists them all in one line.
export function checkRow(k: Row): Line[] {
  if (k.status === "OK") return result("ok", k.name);
  if (k.status === "WARN") return result("warn", k.name, k.detail ?? "");
  if (k.status === "FAIL") return result("fail", k.name, k.detail ?? "", k.fix ?? "");
  return [];
}

// The skipped rows in one dim line, if any.
export function checkSkipped(rows: readonly Row[]): Line[] {
  const skipped = rows.filter((k) => k.status === "SKIP").map((k) => k.name);
  return skipped.length ? [dim(status.checksSkipped(skipped.length, skipped.join(", ")))] : [];
}

// How many failed, or that all passed.
export function checkSummary(rows: readonly Row[]): Line {
  const failed = rows.filter((k) => k.status === "FAIL").length;
  return summary(failed ? status.checksSomeFailed(failed, rows.length) : status.checksAllPassed(rows.length), !failed);
}

// A check answer's rows as text, for the controller to print: the same lines the box prints as they end.
export function checkText(result: Record<string, unknown>): Line[] {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const rows = (Array.isArray(result.checks) ? (result.checks as Record<string, unknown>[]) : []).map((k) => ({ name: str(k.name), status: str(k.status), detail: str(k.detail), fix: str(k.fix) }));
  return [...rows.flatMap(checkRow), ...checkSkipped(rows), [], checkSummary(rows)];
}
