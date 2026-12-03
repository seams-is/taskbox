// The GitHub rows once the key keeper is on the box; check's "Job source App" and "Runner group" ask through here too.
import { github } from "../copy/index.ts";
import { BUG_IF_STAYS_ROW } from "../bug.ts";
import { lstatSync, readFileSync } from "node:fs";
import { type Answer, type Asker, askerFor, brokerHere } from "../broker.ts";
import type { Check, CheckContext } from "../checks.ts";
import { oldKeyFiles } from "../connectflow.ts";
import type { Row, RowFn } from "../core/rows.ts";
import { revokeToken } from "../github.ts";
import { brokerPathsOf } from "../keys.ts";

type Out = Omit<Check, "name">;
const KEY_FIX = { runner: github.rotateRunnerFix, source: github.rotateSourceFix };
const NONE: Out = { status: "SKIP", detail: github.keeperNotOnBox };

export const keeperHere = (c: Partial<Pick<CheckContext, "paths">>) => !!c?.paths && brokerHere(brokerPathsOf(c.paths).socket);
const asker = (c: CheckContext, guard = false): Asker | undefined => (keeperHere(c) ? askerFor(guard ? brokerPathsOf(c.paths).guardSocket : brokerPathsOf(c.paths).socket) : undefined);

const failed = (a: Extract<Answer, { ok: false }>, role: "runner" | "source"): Out => {
  if (a.class === "key") return { status: "FAIL", detail: github.keyFailFromAway(a.why, KEY_FIX[role]) };
  if (a.class === "clock") return { status: "FAIL", detail: github.clockFail(a.why) };
  if (a.class === "network" && /isn't running/.test(a.why)) return { status: "SKIP", detail: github.keeperUnreachableAsUser };
  return { status: "FAIL", detail: a.why };
};

export async function runnerAppRow(c: CheckContext, ask = asker(c)): Promise<Out> {
  const a = await ask?.({ ask: "group-state" });
  if (!a) return NONE;
  if (!a.ok) return failed(a, "runner");
  return { status: "OK", detail: github.appReachesRunnerGroup(c.cfg.runnerApp?.app ?? `App ${c.cfg.runnerApp?.appId ?? c.cfg.appId}`) };
}

export async function sourceAppRow(c: CheckContext, ask = asker(c)): Promise<Out> {
  const a = await ask?.({ ask: "source-token" });
  if (!a) return NONE;
  if (!a.ok) return /no job source App/.test(a.why) ? { status: "SKIP", detail: github.boxHasNoSourceApp } : failed(a, "source");
  const t = (a as { token?: unknown }).token;
  if (typeof t === "string") await revokeToken(c.sys, t);
  return { status: "OK", detail: github.sourceAppReadsQueue };
}

export async function runnerGroupRow(c: CheckContext, ask = asker(c)): Promise<Out> {
  const a = await ask?.({ ask: "group-state" });
  if (!a) return NONE;
  if (!a.ok) return failed(a, "runner");
  const g = (a as { group?: { name?: string; allowsPublic?: boolean; restricted?: boolean; workflows?: string[] } }).group ?? {};
  if (g.allowsPublic) return { status: "FAIL", detail: github.groupAllowsPublic(g.name) };
  const { runnerProblems } = await import("../checks.ts");
  const { boxLabels } = await import("../settings/kinds.ts");
  const problems = runnerProblems((a as { runners?: { id: number; name: string; labels: string[] }[] }).runners ?? [], c.cfg.runnerNamePrefix, boxLabels(c.cfg));
  if (problems.length) return { status: "FAIL", detail: problems.join(". ") };
  if (!g.restricted) return { status: "OK", detail: github.groupAnyWorkflow(g.name) };
  return { status: "OK", detail: github.groupWorkflows(g.name, g.workflows?.length ?? 0) };
}

// The org's runners and groups are the guard's to ask, so only root sees this row.
export async function otherRunnersRow(c: CheckContext, ask = asker(c, true)): Promise<Out> {
  const a = await ask?.({ ask: "org-runners" });
  if (!a) return NONE;
  if (!a.ok) return failed(a, "runner");
  const r = a as { groups?: { name: string; ours: boolean; isDefault: boolean }[]; runners?: { name: string; ours: boolean }[] };
  const runners = (r.runners ?? []).filter((x) => !x.ours);
    // The org's Default group is always there; only a group an admin made, or a runner taskbox didn't
  // make, counts.
  const groups = (r.groups ?? []).filter((x) => !x.ours && !x.isDefault);
  if (!runners.length && !groups.length) return { status: "OK", detail: github.onlyOurRunnersInOrg };
  return { status: "WARN", detail: github.orgHasOtherRunners([...groups.map((g) => github.groupNamed(g.name)), ...runners.map((x) => github.runnerNamed(x.name))].slice(0, 3).join(", ")) };
}

// Once the keeper holds the Apps, no old key file the service account can read may stay.
export async function oldKeysRow(c: CheckContext): Promise<Out> {
  if (!c.cfg.runnerApp) return { status: "SKIP", detail: github.appsStillV2 };
  const left = oldKeyFiles(c.paths);
  if (!left.length) return { status: "OK", detail: github.serviceAccountHoldsNoKey };
  return { status: "FAIL", detail: github.oldKeyFilesReadable(left.length, left.length === 1 ? "" : "s", left[0]) };
}

export const USED_STALE_MS = 2 * 60 * 60_000;
export async function usedRow(c: CheckContext): Promise<Out> {
  const f = brokerPathsOf(c.paths).used;
  try {
    if (c.sys.now() - lstatSync(f).mtimeMs <= USED_STALE_MS) return { status: "OK", detail: github.keeperCounts(readFileSync(f, "utf8").split("\n").filter(Boolean).length) };
  } catch {}
  return { status: "WARN", detail: github.keeperCountsStale(BUG_IF_STAYS_ROW) };
}

export const CONNECT_ROWS: Row[] = [
  { name: github.rowRunnerApp, fn: runnerAppRow as RowFn, order: 8100, in: ["check"], when: keeperHere },
  { name: github.rowOtherRunners, fn: otherRunnersRow as RowFn, order: 8130, in: ["check"], when: keeperHere },
  { name: github.rowOldAppKeys, fn: oldKeysRow as RowFn, order: 8140, in: ["check"], when: keeperHere },
  { name: github.rowKeyUseLog, fn: usedRow as RowFn, order: 8150, in: ["check"], when: keeperHere },
];
