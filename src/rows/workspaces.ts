// The "Workspaces" row: whether workspaces are on, sizes against the VM budget, and what holds room. A Whole holding CI is expected, never a failure.
import { budgetOf } from "../config.ts";
import type { Check, CheckContext } from "../checks.ts";
import type { Row } from "../core/rows.ts";
import { readLogicalCpus, readMemory } from "../memory.ts";
import { onNow } from "../workspace/box.ts";
import { FINAL, HOLDS, SIZE_WORD } from "../workspace/model.ts";
import { readStateFile } from "../workspace/read.ts";
import { overSet, rulesOf } from "../workspace/rules.ts";
import { failMode } from "../workspace/store.ts";
import { workspaces as workspacesText } from "../copy/index.ts";

const gib = (mb: number) => workspacesText.gigabytes((mb / 1024).toFixed(1));

export async function workspacesRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const on = onNow({ cfg: c.cfg, p: c.paths, rootUid: c.rootUid ?? 0 });
  if (!on.on) return { status: "SKIP", detail: on.why.replace(/\.$/, "") };
  const r = readStateFile(c.paths.workspaces, c.rootUid ?? 0);
  if (r.kind === "bad" || r.kind === "newer") return { status: "FAIL", detail: failMode(r).check ?? workspacesText.workspacesStateUnreadable };
  const mem = await readMemory(c.sys).catch(() => ({ totalGB: undefined }));
  const budget = budgetOf(c.cfg.base ?? c.cfg, mem.totalGB, await readLogicalCpus(c.sys).catch(() => undefined));
  const rules = rulesOf(c.cfg.base ?? c.cfg, budget);
  for (const z of ["light", "heavy"] as const) {
    if (budget.memoryMB !== undefined && rules.sizes[z].memoryMB > budget.memoryMB) return { status: "FAIL", detail: workspacesText.sizeOverBudget(SIZE_WORD[z], gib(rules.sizes[z].memoryMB), gib(budget.memoryMB), z) };
  }
  const sizes = (["light", "heavy"] as const).map((z) => workspacesText.sizeLine(SIZE_WORD[z], gib(rules.sizes[z].memoryMB), rules.sizes[z].cpus, rules.sizes[z].maxAtOnce)).join("; ");
  const over = overSet(c.cfg.base ?? c.cfg, budget);
  const live = r.kind === "ok" ? r.state.workspaces.filter((w) => !FINAL.includes(w.state)) : [];
  const holding = live.filter((w) => HOLDS.includes(w.state)).map((w) => workspacesText.workspaceHolding(w.name, SIZE_WORD[w.size], w.state));
  const now = holding.length ? workspacesText.holdingRoom(holding.join(", ")) : live.length ? workspacesText.waitingOrPaused(live.length) : "";
  return { status: "OK", detail: workspacesText.poolLine(on.pool.length, on.pool.length === 1 ? "" : "s", sizes, over.length ? workspacesText.budgetDecides(over.join("; ")) : "", now) };
}

export const WORKSPACE_ROWS: Row[] = [{ name: workspacesText.workspacesRowName, fn: workspacesRow, order: 8050, in: ["check"] }];
