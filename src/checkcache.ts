// The last full taskbox check, as root runs it, for taskbox status to show at once with its age. The guard writes
// it at start, so after each update, then every few minutes (passes/checks.ts), to root's state folder at 644,
// as it does the agent row (checks.ts writeAgentRow). It holds what a paired controller reads: each detail and fix with secrets out
// (answers.ts checkAnswer). taskbox check runs the rows live; status never does.
import { join } from "node:path";
import { checkAnswer } from "./answers.ts";
import { type Check, type CheckContext, ROW_MS, ROWS_MS, runChecks, type Status } from "./checks.ts";
import { rows } from "./rows/index.ts";
import type { Paths } from "./config.ts";
import { rootStateOf } from "./core/paths.ts";
import { isObj, plain, readOwnedJson, time, writeOwnedText } from "./core/rootfile.ts";
import { status as words } from "./copy/index.ts";

export const checksFile = (p: Pick<Paths, "installId">) => join(rootStateOf(p).dir, "checks.json");

export type CachedRow = { name: string; status: Status; detail?: string; fix?: string };
export type CachedChecks = { v: 1; at: number; checks: CachedRow[] };
const STATUSES: readonly Status[] = ["OK", "FAIL", "SKIP", "WARN"];
const line = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length <= max && !/[\x00-\x1f\x7f]/.test(v));

function parse(v: unknown): CachedChecks | string {
  if (!isObj(v) || v.v !== 1 || !time(v.at) || !Array.isArray(v.checks) || v.checks.length > 200) return words.cachedChecksBad;
  const out: CachedRow[] = [];
  for (const k of v.checks) {
    if (!isObj(k) || !plain(k.name, 60) || !STATUSES.includes(k.status as Status) || !line(k.detail, 600) || !line(k.fix, 600)) return words.cachedChecksBad;
    out.push({ name: k.name, status: k.status as Status, ...(typeof k.detail === "string" ? { detail: k.detail } : {}), ...(typeof k.fix === "string" ? { fix: k.fix } : {}) });
  }
  return { v: 1, at: v.at, checks: out };
}

export function readCachedChecks(p: Pick<Paths, "installId">, rootUid = 0) {
  return readOwnedJson(checksFile(p), { owner: rootUid, max: 256 * 1024 }, parse);
}

// The guard's: every row of taskbox check as root, within check's own limits, then written whole.
export async function writeCachedChecks(c: CheckContext, chown: (path: string, uid: number, gid: number) => void): Promise<void> {
  const checks: Check[] = await runChecks(rows("check", c), c, { rowMs: ROW_MS, totalMs: ROWS_MS });
  const shown = checkAnswer(checks, "agent", c.paths.serviceHome).checks.map(({ asker: _a, ...k }) => k);
  const rec: CachedChecks = { v: 1, at: c.sys.now(), checks: shown as CachedRow[] };
  writeOwnedText(checksFile(c.paths), `${JSON.stringify(rec)}\n`, { mode: 0o644, owner: c.rootUid ?? 0, chown });
}
