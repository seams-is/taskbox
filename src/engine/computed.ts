// The computed dimensions, Capacity and Health, worked out fresh from the model each turn and never stored,
// so there is nothing to go stale. Their declared transitions cover every change between their states.
import { BEAT_GRACE_MS, MACOS_VM_LIMIT, MEMORY_SPARE_GB, RESTARTS_TO_REPORT, RESTARTS_WINDOW_MS } from "./time.ts";
import type { CapacityState, CheckId, HealthState, ItemSpec, Model, Offers, WorkKind } from "./types.ts";
import { isActive, isOpenService } from "./types.ts";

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

// Each check blocks only the work it affects. Memory pressure is a reason, never Needs you.
export type Blocks = "all" | "vm" | "macos" | "linux" | "github" | "gui" | "reach" | "signed" | "none";
export const CHECK_INFO: Record<CheckId, { blocks: Blocks; fix: string; needsYou: boolean; text: string }> = {
  tailscale: { blocks: "reach", fix: "Open Tailscale", needsYou: true, text: "Tailscale isn't signed in, approved or its key expires soon" },
  github: { blocks: "github", fix: "Reconnect GitHub", needsYou: true, text: "GitHub jobs: reconnect GitHub" },
  softnet: { blocks: "vm", fix: "Reinstall taskbox", needsYou: true, text: "VM work: Softnet is missing or changed" },
  "image-macos": { blocks: "macos", fix: "Retry download", needsYou: true, text: "macOS VMs: the image failed to download 3 times" },
  "image-linux": { blocks: "linux", fix: "Retry download", needsYou: true, text: "Linux VMs: the image failed to download 3 times" },
  disk: { blocks: "all", fix: "Free space", needsYou: true, text: "disk low: no new work starts" },
  "disk-hard": { blocks: "all", fix: "Free space", needsYou: true, text: "disk nearly full: the newest work is being ended" },
  memory: { blocks: "all", fix: "", needsYou: false, text: "memory pressure high: new work waits" },
  macos: { blocks: "vm", fix: "Open Software Update", needsYou: true, text: "VM work needs macOS 26 or later" },
  clock: { blocks: "signed", fix: "Open Date & Time", needsYou: true, text: "the clock is off by more than 5 min" },
  "vm-stuck": { blocks: "none", fix: "Stop it", needsYou: true, text: "a VM won't stop after 3 tries" },
  permissions: { blocks: "gui", fix: "Open Privacy settings", needsYou: true, text: "GUI host work: Screen Recording or Accessibility is off" },
  "account-permission": { blocks: "gui", fix: "Open Privacy settings", needsYou: true, text: "re-allow taskbox in System Settings" },
  admin: { blocks: "none", fix: "Ask an admin", needsYou: true, text: "an admin must approve" },
};

const blocksItem = (b: Blocks, s: Pick<ItemSpec, "kind" | "github" | "gui">) =>
  b === "all" || (b === "vm" && s.kind !== "host") || b === s.kind || (b === "github" && !!s.github) || (b === "gui" && !!s.gui);

// The first failing check that stops this work, if any.
export function blockedBy(m: Model, s: Pick<ItemSpec, "kind" | "github" | "gui">): CheckId | undefined {
  return m.facts.failing.find((c) => blocksItem(CHECK_INFO[c].blocks, s));
}

export function failingNow(m: Model, now: number): boolean {
  const b = m.facts.beat;
  const r = m.facts.restarts;
  return (!!b && now > b.until + BEAT_GRACE_MS) || (!!r && r.count >= RESTARTS_TO_REPORT && now - r.since <= RESTARTS_WINDOW_MS);
}

export function health(m: Model, now: number): HealthState {
  if (failingNow(m, now)) return "failing";
  return m.facts.failing.some((c) => CHECK_INFO[c].needsYou) ? "needs-you" : "ok";
}

// The declared transition behind a change of a computed dimension.
export function computedTransition(dim: "capacity" | "health", from: string, to: string): string | undefined {
  const t = dim === "capacity" ? CAPACITY_TRANSITIONS : HEALTH_TRANSITIONS;
  return t.find((r) => r.from === from && r.to === to)?.id;
}
