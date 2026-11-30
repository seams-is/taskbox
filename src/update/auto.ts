// Auto-update decision, pure: the drain waits drainMinutes then gives up until the next window; it never stops a running job.
import type { Op } from "../core/ops.ts";
import { BOX_EXCLUSIVE } from "../core/ops.ts";
import { type Channel, channelOf } from "../release.ts";
import type { TrialSays } from "../trialresult.ts";
import { inWindow, type UpdateSettings } from "../settings/update.ts";
import { type Listed, pick } from "./pick.ts";
import type { Marks } from "./records.ts";
import { HOLDS, type WsState } from "../workspace/model.ts";
import { readStateFile } from "../workspace/read.ts";

export const CHECK_EVERY_MS = 3_600_000;

// Only a Whole or Heavy workspace whose processes may run holds an update, for HOLD_MAX_MS from its last OK.
export const HOLD_MAX_MS = 12 * 3600_000;
const HOLD_SIZES: readonly string[] = ["whole", "heavy"];
export interface UpdateHold {
  name: string;
  size: string;
  state: string;
  since: number;
  until: number;
  line: string;
}
export function holdOf(s: WsState, now: number): UpdateHold | undefined {
  for (const w of s.workspaces) {
    if (!HOLDS.includes(w.state) || !HOLD_SIZES.includes(w.size)) continue;
    const since = w.approvedAt ?? w.changedAt;
    const until = since + HOLD_MAX_MS;
    if (now >= until) continue;
    const name = w.name.replace(/[^A-Za-z0-9-]/g, "").slice(0, 40);
    return { name, size: w.size, state: w.state, since, until, line: `workspace ${name} (${w.size}, ${w.state})` };
  }
  return undefined;
}
export function workspaceHold(path: string, rootUid: number, now: number): string | undefined {
  const r = readStateFile(path, rootUid);
  return r.kind === "ok" ? holdOf(r.state, now)?.line : undefined;
}

export interface AutoInput {
  now: number;
  offsetMin: number;
  u: UpdateSettings;
  channel: Channel;
  installed: string;
  marks: Marks;
  running: Op[];
  hold?: string;
  listed: Listed[] | undefined;
  tried: Set<string>;
  // A trial release waits for the VM's result, and a failed one is marked bad. Absent, trials don't gate.
  trial?: (version: string) => TrialSays;
}

export type AutoStep = { kind: "idle"; why: string } | { kind: "list" } | { kind: "start"; version: string; timeout: string; key: string } | { kind: "held"; line: string } | { kind: "bad"; version: string; why: string };
export const TRIAL_FAILED = "it failed its trial in taskbox's own VM";

export function autoStep(o: AutoInput): AutoStep {
  if (!o.u.auto) return { kind: "idle", why: "update.auto is off" };
  const w = inWindow(o.u.window, o.now, o.offsetMin);
  if (!w.open) return { kind: "idle", why: `outside its window, ${o.u.window}` };
  const busy = o.running.find((x) => x.state === "running" && (BOX_EXCLUSIVE as readonly string[]).includes(x.type));
  if (busy) return { kind: "idle", why: `a ${busy.type} is running` };
  if (!o.listed) return { kind: "list" };
  const p = pick({ listed: o.listed, installed: o.installed, channel: o.channel, marks: o.marks, auto: { now: o.now, delayHours: o.u.delayHours } });
  if (p.kind !== "take") return { kind: "idle", why: p.why };
  const says = o.trial && channelOf(p.version) === "beta" ? o.trial(p.version) : "passed";
  if (says === "failed") return { kind: "bad", version: p.version, why: TRIAL_FAILED };
  if (says === "none") return { kind: "held", line: `update ${p.version} waits for its trial in taskbox's own VM` };
  if (o.hold) return { kind: "held", line: `update ${p.version} held by ${o.hold}` };
  const key = `${p.version}@${w.endsAt}`;
  if (o.tried.has(key)) return { kind: "idle", why: `${p.version} was tried in this window` };
  const left = Math.max(1, Math.floor((w.endsAt! - o.now) / 60_000));
  return { kind: "start", version: p.version, timeout: `${Math.min(o.u.drainMinutes, left)}m`, key };
}
