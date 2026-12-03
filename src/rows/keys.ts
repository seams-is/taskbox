// The key rows: "Keys" (age, due to rotate past keys.maxAgeDays), "Approver keys" and "Retired Apps" (Apps a rotation left on GitHub, with a delete link).
import type { Check, CheckContext } from "../checks.ts";
import { appPage } from "../connect.ts";
import { readApprovers } from "../core/approvers.ts";
import { rootStateOf } from "../core/paths.ts";
import type { Row, RowFn } from "../core/rows.ts";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { keptApp } from "../connectflow.ts";
import { brokerPathsOf, keyFileName } from "../keys.ts";
import { readRetired, RETIRED_DAYS, retiredPath } from "../keyrotate.ts";
import { maxAgeDaysOf } from "../settings/keys.ts";
import { github } from "../copy/index.ts";

type Out = Omit<Check, "name">;

export async function approverRow(c: CheckContext): Promise<Out> {
  const a = readApprovers(rootStateOf(c.paths).approvers, c.rootUid ?? 0);
  if (a.kind === "bad") return { status: "FAIL", detail: github.approverRowUnreadable(a.why) };
  if (a.kind === "missing" || !a.value.keys.length) return { status: "SKIP", detail: github.approverRowNonePinned };
  return { status: "OK", detail: github.approverRowPinned(a.value.keys.length, a.value.keys.map((k) => k.fingerprint).join(", ")) };
}

export async function retiredRow(c: CheckContext): Promise<Out> {
  const now = c.sys.now();
  const all = readRetired(retiredPath(rootStateOf(c.paths).dir), c.rootUid ?? 0);
  // One still installed fails with no expiry: a copy of its key still works.
  const installed = all.filter((r) => r.uninstalled === false);
  if (installed.length) return { status: "FAIL", detail: github.retiredRowStillInstalled(installed.map((r) => `${r.slug} (App ${r.appId})`).join(", "), installed.length === 1, installed.map((r) => `${appPage(c.cfg.org, r.slug)}/installations`).join(", "), installed[0]!.role) };
  const left = all.filter((r) => now - r.at < RETIRED_DAYS * 86_400_000);
  if (!left.length) return { status: "OK", detail: github.retiredRowNoneLeft };
  return { status: "FAIL", detail: github.retiredRowLeft(left.map((r) => `${r.slug} (App ${r.appId})`).join(", "), left.length === 1, left.map((r) => `${appPage(c.cfg.org, r.slug)}/advanced`).join(", ")) };
}

export function keyAges(c: CheckContext): { key: string; days: number }[] {
  const now = c.sys.now();
  const days = (ms: number) => Math.max(0, Math.floor((now - ms) / 86_400_000));
  const out: { key: string; days: number }[] = [];
  for (const role of ["runner", "source"] as const) {
    const k = keptApp(c.cfg, role);
    if (!k) continue;
    try {
      out.push({ key: role, days: days(lstatSync(join(brokerPathsOf(c.paths).keys, keyFileName(role, k.appId))).mtimeMs) });
    } catch {}
  }
  const a = readApprovers(rootStateOf(c.paths).approvers, c.rootUid ?? 0);
  if (a.kind === "ok") for (const k of a.value.keys) out.push({ key: `approver ${k.fingerprint.slice(7, 15)}`, days: days(k.pinnedAt) });
  return out;
}

export async function keysRow(c: CheckContext): Promise<Out> {
  const ages = keyAges(c);
  const max = maxAgeDaysOf(c.cfg);
  if (!ages.length) return { status: "SKIP", detail: github.keysRowUnreadable };
  const line = ages.map((a) => github.keysRowAge(a.key, a.days)).join(", ");
  const old = max > 0 ? ages.filter((a) => a.days > max) : [];
  if (!old.length) return { status: "OK", detail: max > 0 ? github.keysRowRotatesPast(line, max) : line };
  return { status: "FAIL", detail: github.keysRowPastMax(old.map((a) => a.key).join(", "), old.length === 1, max, line, old[0]!.key.split(" ")[0]!) };
}

export const KEY_ROWS: Row[] = [
  { name: github.keysRowName, fn: keysRow as RowFn, order: 8155, in: ["check"] },
  { name: github.approverRowName, fn: approverRow as RowFn, order: 8160, in: ["check"] },
  { name: github.retiredRowName, fn: retiredRow as RowFn, order: 8170, in: ["check"] },
];
