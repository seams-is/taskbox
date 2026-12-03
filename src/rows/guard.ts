// The "Guard passes" row: a pass that couldn't start or keeps failing is a FAIL, read from the guard's own record (guard.ts writeGuard).
import type { Check, CheckContext } from "../checks.ts";
import { readGuard } from "../guard.ts";
import { agentUid } from "../workspace/pass.ts";
import type { Row } from "../core/rows.ts";
import { guard as guardText } from "../copy/index.ts";

export async function guardPassesRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const g = readGuard(c.paths, c.sys.now(), c.rootUid ?? 0);
  if (!g) return { status: "SKIP", detail: guardText.passesRecordUnreadable };
  const bad = Array.isArray(g.passes) ? g.passes.filter((l): l is string => typeof l === "string").slice(0, 5) : [];
  if (!bad.length) return { status: "OK", detail: guardText.passesAllRun };
  return { status: "FAIL", detail: guardText.passesFailing(bad.map((l) => l.replace(/[^\x20-\x7e]/g, " ").slice(0, 160)).join("; ")), fix: await passFix(c, bad[0]!) };
}

// The step for the first failing pass, by its name in the guard's line (copy/guard.ts passFailed and its kin).
// The requests pass fails while the agent isn't the one accounts.json records: its spool stays closed.
export async function passFix(c: CheckContext, line: string): Promise<string> {
  const pass = /^the ([a-z][a-z-]{0,30}) pass /.exec(line)?.[1] ?? "";
  const agent = c.cfg?.accounts?.agent;
  if (pass === "requests" && agent !== undefined && (await agentUid({ sys: c.sys, cfg: c.cfg, p: c.paths, ...(c.rootUid !== undefined ? { rootUid: c.rootUid } : {}) }).catch(() => undefined)) === undefined) return guardText.passesFixAgent(agent);
  if (pass === "keeping") return guardText.passesFixKeeping;
  return guardText.passesFixOther(pass || "guard");
}

export const GUARD_ROWS: Row[] = [{ name: guardText.passesRow, fn: guardPassesRow, order: 2115, in: ["check", "away"] }];
