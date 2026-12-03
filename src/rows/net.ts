// The "Network rules" row: the selftest's table of taskbox's rules beside what Softnet did (net/agree.ts). Jobs run either way.
import type { Check, CheckContext } from "../checks.ts";
import type { Row } from "../core/rows.ts";
import { readRules, rulesFile, rulesRow } from "../net/agree.ts";
import { jobs } from "../copy/index.ts";

export async function netRulesCheck(c: CheckContext): Promise<Omit<Check, "name">> {
  return rulesRow(readRules(rulesFile(c.paths)));
}

export const NET_ROWS: Row[] = [{ name: jobs.rowNetworkRules, fn: netRulesCheck, order: 8080, in: ["check"] }];
