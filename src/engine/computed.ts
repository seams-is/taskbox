// The computed dimensions, Capacity and Health, worked out fresh from the model each turn and never stored,
// so there is nothing to go stale. Their declared transitions cover every change between their states.
import { BEAT_GRACE_MS, MACOS_VM_LIMIT, MEMORY_SPARE_GB, RESTARTS_TO_REPORT, RESTARTS_WINDOW_MS } from "./time.ts";
import type { CapacityState, CheckId, HealthState, ItemSpec, Model, Need, Offers, OfferState, OfferType, WorkKind } from "./types.ts";
import { isActive, isOpenService, OFFER_TYPES } from "./types.ts";

export const CAPACITY_TRANSITIONS = [
  { id: "C1", from: "idle", to: "busy", trigger: "an item or warm VM starts, or a VM outside taskbox appears" },
  { id: "C2", from: "busy", to: "idle", trigger: "the last one ends" },
  { id: "C3", from: "busy", to: "full", trigger: "room runs out" },
  { id: "C4", from: "full", to: "busy", trigger: "something ends, or the budget grows" },
  { id: "C5", from: "idle", to: "full", trigger: "whole-Mac work starts" },
  { id: "C6", from: "full", to: "idle", trigger: "the only holder ends" },
] as const;

export const HEALTH_TRANSITIONS = [
  { id: "H1", from: "ok", to: "needs-you", trigger: "a blocking check fails" },
  { id: "H2", from: "needs-you", to: "ok", trigger: "it passes again" },
  { id: "H3", from: "ok", to: "failing", trigger: "heartbeat past deadline plus grace, or restart loop" },
  { id: "H4", from: "failing", to: "ok", trigger: "heartbeat resumes" },
  { id: "H5", from: "needs-you", to: "failing", trigger: "as H3" },
  { id: "H6", from: "failing", to: "needs-you", trigger: "heartbeat resumes, a check still fails" },
] as const;

export const offeredKinds = (o: Offers): WorkKind[] => [...(o.vm || o.github ? (["macos", "linux"] as const) : []), ...(o.host ? (["host"] as const) : [])];

export interface Load {
  macosVms: number;
  memoryGB: number;
  wholeMac: boolean;
  perKind: Record<WorkKind, number>;
  outside: { name: string; os: "macos" | "linux"; taskbox: boolean; memoryGB: number }[];
}

// What runs now: taskbox's items, services (each a Linux VM) and warm VMs by what they declared, and every VM
// process taskbox doesn't own (the person's own and leaked ones) by what the host reports. One memory guard.
export function load(m: Model): Load {
  const active = Object.values(m.items).filter((i) => isActive(i.state));
  const services = Object.values(m.services).filter((s) => isOpenService(s.state));
  const warm = Object.values(m.warm);
  const ours = new Set([...active.map((i) => i.vm), ...services.map((s) => s.vm), ...warm.map((w) => w.vm)].filter((v): v is string => !!v));
  const outside = m.facts.vms.filter((v) => !ours.has(v.name));
  const perKind: Record<WorkKind, number> = { macos: 0, linux: 0, host: 0 };
  for (const i of active) perKind[i.kind]++;
  perKind.linux += services.length;
  for (const w of warm) perKind[w.kind]++;
  return {
    macosVms: perKind.macos + outside.filter((v) => v.os === "macos").length,
    memoryGB:
      active.reduce((s, i) => s + i.memoryGB, 0) + services.reduce((s, v) => s + v.memoryGB, 0) + warm.reduce((s, w) => s + w.memoryGB, 0) + outside.reduce((s, v) => s + v.memoryGB, 0),
    wholeMac: active.some((i) => i.wholeMac),
    perKind,
    outside,
  };
}

// Room for one more: undefined when there is, else why not.
export function room(m: Model, need: { kind: WorkKind; memoryGB: number; wholeMac?: boolean }, l = load(m)): string | undefined {
  if (l.wholeMac) return "a whole-Mac workspace is running";
  if (need.wholeMac && (l.perKind.macos || l.perKind.linux || l.perKind.host)) return "whole-Mac work runs alone";
  if (need.kind === "macos" && l.macosVms >= MACOS_VM_LIMIT) return "macOS full";
  if (l.memoryGB + need.memoryGB + MEMORY_SPARE_GB > m.facts.ramGB) return "memory full";
  if (l.perKind[need.kind] >= m.settings.caps[need.kind]) return `${need.kind === "host" ? "host" : need.kind === "macos" ? "macOS" : "Linux"} full`;
  return undefined;
}

export function capacityOf(m: Model, kind: WorkKind, l = load(m)): CapacityState {
  if (room(m, { kind, memoryGB: 0 }, l)) return "full";
  const outside = kind === "host" ? 0 : l.outside.filter((v) => v.os === kind).length;
  return l.perKind[kind] + outside > 0 ? "busy" : "idle";
}

// The box's capacity: Full only when no offered kind has room.
export function capacity(m: Model): { state: CapacityState; full: WorkKind[] } {
  const l = load(m);
  const kinds = offeredKinds(m.settings.offers);
  const each = kinds.map((k) => [k, capacityOf(m, k, l)] as const);
  const full = each.filter(([, s]) => s === "full").map(([k]) => k);
  const holders = Object.values(l.perKind).some((n) => n > 0) || l.outside.length > 0;
  if (l.wholeMac || (kinds.length > 0 && full.length === kinds.length)) return { state: "full", full };
  return { state: holders ? "busy" : "idle", full };
}

// Each check blocks only the work it affects. Memory pressure is a reason, never Needs you. A check that is a
// service's own need (wait) leaves the Mac's headline alone: the services it blocks wait for setup, each
// with its one action, and start by themselves once it passes.
export type Blocks = "all" | "vm" | "github" | "reach" | "signed" | "none";
export const CHECK_INFO: Record<CheckId, { blocks: Blocks; fix: string; needsYou: boolean; text: string; wait?: true }> = {
  tailscale: { blocks: "reach", fix: "Open Tailscale", needsYou: true, text: "Tailscale isn't signed in, approved or its key expires soon" },
  github: { blocks: "github", fix: "Reconnect GitHub", needsYou: true, text: "GitHub jobs: reconnect GitHub" },
  softnet: { blocks: "vm", fix: "Reinstall taskbox", needsYou: true, text: "VM work: Softnet is missing or changed" },
  disk: { blocks: "vm", fix: "Free space", needsYou: true, text: "VMs need more free space", wait: true },
  "disk-hard": { blocks: "all", fix: "Free space", needsYou: true, text: "disk nearly full: the newest work is being ended" },
  memory: { blocks: "all", fix: "", needsYou: false, text: "memory pressure high: new work waits" },
  macos: { blocks: "vm", fix: "Open Software Update", needsYou: true, text: "VM work needs macOS 26 or later" },
  clock: { blocks: "signed", fix: "Open Date & Time", needsYou: true, text: "the clock is off by more than 5 min" },
  admin: { blocks: "none", fix: "Ask an admin", needsYou: true, text: "an admin must approve" },
};

const blocksItem = (b: Blocks, s: Pick<ItemSpec, "kind" | "github">) =>
  b === "all" || (b === "vm" && s.kind !== "host") || (b === "github" && !!s.github);

// The first failing check that stops this work, if any.
export function blockedBy(m: Model, s: Pick<ItemSpec, "kind" | "github">): CheckId | undefined {
  return m.facts.failing.find((c) => blocksItem(CHECK_INFO[c].blocks, s));
}

// What a piece of work needs beyond the Mac's setup: Tart and Softnet for anything in a VM, and the GitHub
// connection for a GitHub job. The first one not met yet, if any: the work waits for it.
const needsOf = (s: Pick<ItemSpec, "kind" | "github">): Need[] => [...(s.kind !== "host" ? (["tools"] as const) : []), ...(s.github ? (["github"] as const) : [])];
export const unmet = (m: Model, s: Pick<ItemSpec, "kind" | "github">): Need | undefined => needsOf(s).find((n) => m.settings.needs[n].state !== "done");
export const needText = (m: Model, n: Need) => m.settings.needs[n].detail ?? NEED_INFO[n].text;

export const OFFER_NAMES: Record<OfferType, string> = { vm: "VM work", host: "Host work", github: "GitHub jobs" };
export const OFFER_WORDS: Record<OfferState, string> = { "waiting-for-setup": "Waiting for setup", active: "Active", error: "Error", paused: "Paused" };
// Said when the shell hasn't judged a need yet, and the one action that meets it (none: taskbox does it).
const NEED_INFO: Record<Need, { text: string; action: string }> = {
  tools: { text: "getting Tart ready for VMs", action: "" },
  github: { text: "GitHub isn't connected yet", action: "Connect GitHub" },
};
const OFFER_WORK: Record<OfferType, Pick<ItemSpec, "kind" | "github">> = { vm: { kind: "linux" }, host: { kind: "host" }, github: { kind: "linux", github: true } };

export interface OfferRow {
  type: OfferType;
  state: OfferState;
  detail: string;
  action: string; // "" when taskbox does it by itself
  since?: number;
  needsYou: boolean; // a person must act: a need waits on them or failed
}

// Each service this Mac offers, in one of four states. A service waiting for setup never holds the Mac or another.
export function offerRows(m: Model): OfferRow[] {
  return OFFER_TYPES.filter((t) => m.settings.offers[t]).map((type): OfferRow => {
    const work = OFFER_WORK[type];
    if (m.admission.state === "paused") return { type, state: "paused", detail: `by ${m.admission.by}`, since: m.admission.since, action: "", needsYou: false };
    const check = m.facts.failing.find((c) => CHECK_INFO[c].needsYou && blocksItem(CHECK_INFO[c].blocks, work));
    if (check && CHECK_INFO[check].wait) return { type, state: "waiting-for-setup", detail: checkText(m, check), action: CHECK_INFO[check].fix, needsYou: true };
    if (check) return { type, state: "error", detail: CHECK_INFO[check].text, action: CHECK_INFO[check].fix, needsYou: false };
    // What a person can do now comes first: GitHub can be connected while Tart still downloads.
    const open = needsOf(work).filter((n) => m.settings.needs[n].state !== "done");
    const need = open.find((n) => ["failed", "waiting-on-you"].includes(m.settings.needs[n].state)) ?? open[0];
    if (!need) return { type, state: "active", detail: "", action: "", needsYou: false };
    const n = m.settings.needs[need];
    const action = n.state === "failed" && need === "tools" ? "" : NEED_INFO[need].action;
    return { type, state: n.state === "failed" ? "error" : "waiting-for-setup", detail: needText(m, need), action, needsYou: n.state === "failed" || n.state === "waiting-on-you" };
  });
}

// A check's words, with this Mac's numbers where it has them.
export function checkText(m: Model, c: CheckId): string {
  const d = m.facts.disk;
  return c === "disk" && d ? `VMs need ${d.need} GB free; this Mac has ${d.free} GB` : CHECK_INFO[c].text;
}

export function failingNow(m: Model, now: number): boolean {
  const b = m.facts.beat;
  const r = m.facts.restarts;
  return (!!b && now > b.until + BEAT_GRACE_MS) || (!!r && r.count >= RESTARTS_TO_REPORT && now - r.since <= RESTARTS_WINDOW_MS);
}

export function health(m: Model, now: number): HealthState {
  if (failingNow(m, now)) return "failing";
  return m.facts.failing.some((c) => CHECK_INFO[c].needsYou && !CHECK_INFO[c].wait) ? "needs-you" : "ok";
}

// The declared transition behind a change of a computed dimension.
export function computedTransition(dim: "capacity" | "health", from: string, to: string): string | undefined {
  const t = dim === "capacity" ? CAPACITY_TRANSITIONS : HEALTH_TRANSITIONS;
  return t.find((r) => r.from === from && r.to === to)?.id;
}
