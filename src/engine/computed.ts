// The computed dimensions, Capacity and Health, worked out fresh from the model each turn and never stored,
// so there is nothing to go stale. Their declared transitions cover every change between their states.
import { say } from "../copy/copy.ts";
import { ISSUES } from "./report.ts";
import { BEAT_GRACE_MS, MACOS_VM_LIMIT, RESTARTS_TO_REPORT, RESTARTS_WINDOW_MS, vmBudgetGB } from "./time.ts";
import type { CapacityState, CheckId, HealthState, ItemSpec, Model, Need, Offers, OfferState, OfferType, Settings, WorkKind } from "./types.ts";
import { CONNECTING, isActive, isOpenService, OFFER_TYPES, WORK_KINDS } from "./types.ts";
import { reach } from "./observed.ts";
import { canStart, nameOf } from "./tables.ts";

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

// What a change of this Mac's settings lowers, each as a setting and which way: an offer turned on, No secrets or
// Private turned off, a cap raised. Only a person at this Mac may lower one (B.offers); raising safety
// (turning an offer off, lowering a cap) needs no one, so a Mac can always be made safer, by anything here.
// Share health and logs turned on lowers privacy, so it counts too.
export type Lowered = { what: OfferType | "noSecrets" | "private" | "diagnostics"; to: "on" | "off" } | { what: "cap"; kind: WorkKind; to: number };
export function lowered(s: Settings, offers: Offers, caps?: Record<WorkKind, number>): Lowered[] {
  const out: Lowered[] = [];
  for (const t of OFFER_TYPES) if (offers[t] && !s.offers[t]) out.push({ what: t, to: "on" });
  for (const k of ["noSecrets", "private"] as const) if (s.offers[k] && !offers[k]) out.push({ what: k, to: "off" });
  if (offers.diagnostics && !s.offers.diagnostics) out.push({ what: "diagnostics", to: "on" });
  if (caps) for (const kind of WORK_KINDS) if (caps[kind] > s.caps[kind]) out.push({ what: "cap", kind, to: caps[kind] });
  return out;
}

// Why a change that lowers safety wasn't made: what it lowers, in words, and how a person makes it here.
const settingName = (l: Lowered): string => {
  switch (l.what) {
    case "vm":
      return say("setting.vm");
    case "host":
      return say("setting.host");
    case "github":
      return say("setting.github");
    case "noSecrets":
      return say("setting.no-secrets");
    case "private":
      return say("setting.private");
    case "diagnostics":
      return say("setting.diagnostics");
    case "cap":
      return l.kind === "host" ? say("setting.cap-host") : l.kind === "macos" ? say("setting.cap-macos") : say("setting.cap-linux");
  }
};
const listed = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : say("words.and", { all: xs.slice(0, -1).join(", "), last: xs[xs.length - 1]! }));
export function loweredText(mac: string, low: Lowered[]): string {
  const on = low.filter((l) => l.to === "on").map(settingName);
  const off = low.filter((l) => l.to === "off").map(settingName);
  const changes = listed([
    ...(on.length ? [say("setting.turn-on", { what: listed(on) })] : []),
    ...(off.length ? [say("setting.turn-off", { what: listed(off) })] : []),
    ...low.flatMap((l) => (l.what === "cap" ? [say("setting.raise", { what: settingName(l), n: l.to })] : [])),
  ]);
  return say("setting.needs-person", { changes: changes.charAt(0).toUpperCase() + changes.slice(1), mac });
}

// OTLP export (telemetry.md §7): why an endpoint isn't one taskbox sends to, or undefined when it is. An http or
// https base URL only (OTLP/HTTP adds v1/metrics and v1/logs to it), with no name, password, query or fragment:
// state.json holds no secret, so the collector checks who sends some other way (on this Mac, or the tailnet).
export const EXPORT_URL_MAX = 2048;
export function exportProblem(endpoint: string): string | undefined {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return say("export.bad-url", { url: endpoint.slice(0, 200) });
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || endpoint.length > EXPORT_URL_MAX) return say("export.bad-url", { url: endpoint.slice(0, 200) });
  if (u.username || u.password) return say("export.userinfo");
  if (u.search || u.hash || endpoint.includes("?") || endpoint.includes("#")) return say("export.query");
  return undefined;
}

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
  if (l.wholeMac) return say("room.whole-mac");
  if (need.wholeMac && (l.perKind.macos || l.perKind.linux || l.perKind.host)) return say("room.alone");
  if (need.kind === "macos" && l.macosVms >= MACOS_VM_LIMIT) return say("room.full", { kind: KIND_WORD.macos });
  if (l.memoryGB + need.memoryGB > vmBudgetGB(m.facts.ramGB)) return say("room.memory-full");
  if (l.perKind[need.kind] >= m.settings.caps[need.kind]) return say("room.full", { kind: KIND_WORD[need.kind] });
  return undefined;
}

// Each kind of work in a word, as "macOS full" says it.
export const KIND_WORD: Record<WorkKind, string> = { macos: "macOS", linux: "Linux", host: "host" };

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

// Each check blocks only the work it affects, and is said once, in plain words. A Mac's own check (no row) is
// its headline's one reason, with its action; the services it stops say only that this Mac needs you. A
// service's own check (row) leaves the headline alone: the first service it stops shows it, in that state,
// with its action; a service that depends on that one (GitHub jobs on VM work) waits for it. Memory
// pressure is a reason, never Needs you.
export type Blocks = "all" | "vm" | "host" | "github" | "reach" | "signed" | "none";
export const CHECK_INFO: Record<CheckId, { blocks: Blocks; fix: string; needsYou: boolean; text: string; row?: OfferState }> = {
  tailscale: { blocks: "reach", fix: "Open Tailscale", needsYou: true, text: say("check.tailscale") },
  github: { blocks: "github", fix: "Reconnect GitHub", needsYou: true, text: say("check.github"), row: "error" },
  softnet: { blocks: "vm", fix: "Open installer", needsYou: true, text: say("check.softnet"), row: "waiting-for-setup" },
  disk: { blocks: "vm", fix: "Free space", needsYou: true, text: say("check.disk"), row: "waiting-for-setup" },
  "disk-hard": { blocks: "all", fix: "Free space", needsYou: true, text: say("check.disk-hard") },
  memory: { blocks: "all", fix: "", needsYou: false, text: say("check.memory") },
  macos: { blocks: "vm", fix: "Open Software Update", needsYou: true, text: say("check.macos"), row: "waiting-for-setup" },
  clock: { blocks: "signed", fix: "Open Date & Time", needsYou: true, text: say("check.clock") },
  // Blocks no work: only the person's yes here waits, refused until they accept the key (src/shell/agent.ts).
  "person-key": { blocks: "none", fix: say("app.accept-key"), needsYou: true, text: say("check.person-key") },
  // Blocks no work: paired Macs refuse this Mac's approvals until the old key hands over to the new one.
  "person-handover": { blocks: "none", fix: say("app.hand-over-key"), needsYou: true, text: say("check.person-handover") },
  // Blocks no work: taskbox, or its menu app, holds more memory than it ever should (src/shell/telemetry.ts).
  "taskbox-memory": { blocks: "none", fix: "", needsYou: true, text: say("check.taskbox-memory", { issues: ISSUES }) },
  "app-memory": { blocks: "none", fix: "", needsYou: true, text: say("check.app-memory", { issues: ISSUES }) },
  // Blocks no work: a running job wrote nothing and moved no step for 60 min. Named where the Mac says which.
  "job-stuck": { blocks: "none", fix: "", needsYou: true, text: say("check.job-stuck") },
  // Blocks no work: the direct path is off (its TLS key file couldn't be read); Tailscale runs as ever.
  "tls-key": { blocks: "none", fix: say("app.new-tls-key"), needsYou: true, text: say("check.tls-key") },
  // Host jobs run only in the host-work account, through the helper the person allows once in Login Items.
  "host-helper": { blocks: "host", fix: "Allow in Login Items", needsYou: true, text: say("check.host-helper"), row: "waiting-for-setup" },
  // macOS refused to start the helper: its file was changed since the app was signed. Only a reinstall restores it.
  "host-start": { blocks: "host", fix: "Reinstall Taskbox", needsYou: true, text: say("check.host-start"), row: "error" },
  // The helper answered but host work can't run (its account, or a home folder others may open): the log says which.
  "host-account": { blocks: "host", fix: "", needsYou: true, text: say("check.host-account"), row: "error" },

};

// Whole-Mac work runs nothing here, so host work's checks don't hold it.
const blocksItem = (b: Blocks, s: Pick<ItemSpec, "kind" | "github" | "wholeMac">) =>
  b === "all" || (b === "vm" && s.kind !== "host") || (b === "host" && s.kind === "host" && !s.wholeMac) || (b === "github" && !!s.github);

// The first failing check that stops this work, if any.
export function blockedBy(m: Model, s: Pick<ItemSpec, "kind" | "github" | "wholeMac">): CheckId | undefined {
  return m.facts.failing.find((c) => blocksItem(CHECK_INFO[c].blocks, s));
}

// What a piece of work needs beyond the Mac's setup: Tart and Softnet for anything in a VM, and the GitHub
// connection for a GitHub job. The first one not met yet, if any: the work waits for it.
const needsOf = (s: Pick<ItemSpec, "kind" | "github">): Need[] => [...(s.kind !== "host" ? (["tools"] as const) : []), ...(s.github ? (["github"] as const) : [])];
export const unmet = (m: Model, s: Pick<ItemSpec, "kind" | "github">): Need | undefined => needsOf(s).find((n) => m.settings.needs[n].state !== "done");
export const needText = (m: Model, n: Need) => m.settings.needs[n].detail ?? NEED_INFO[n].text;

export const OFFER_NAMES: Record<OfferType, string> = { vm: say("offer.vm"), host: say("offer.host"), github: say("offer.github") };
export const OFFER_WORDS: Record<OfferState, string> = { "waiting-for-setup": say("offer.waiting-for-setup"), active: say("offer.active"), error: say("offer.error"), paused: say("offer.paused") };
// Said when the shell hasn't judged a need yet, and the one action that meets it (none: taskbox does it).
const NEED_INFO: Record<Need, { text: string; action: string }> = {
  tools: { text: say("need.tools"), action: "" },
  github: { text: say("need.github"), action: "Connect GitHub" },
};
const OFFER_WORK: Record<OfferType, Pick<ItemSpec, "kind" | "github">> = { vm: { kind: "linux" }, host: { kind: "host" }, github: { kind: "linux", github: true } };

export interface OfferRow {
  type: OfferType;
  state: OfferState;
  detail: string;
  action: string; // "" when taskbox does it by itself
  since?: number;
  checked?: number; // GitHub jobs: when GitHub was last read, which the detail says
  needsYou: boolean; // a person must act: a need waits on them (a failed one taskbox retries by itself)
}

// Each service this Mac offers, in one of four states. A service waiting for setup never holds the Mac or another.
export function offerRows(m: Model): OfferRow[] {
  return OFFER_TYPES.filter((t) => m.settings.offers[t]).map((type): OfferRow => {
    const work = OFFER_WORK[type];
    if (m.admission.state === "paused") return { type, state: "paused", detail: say("admission.by", { who: nameOf(m, m.admission.by) }), since: m.admission.since, action: "", needsYou: false };
    const check = m.facts.failing.find((c) => CHECK_INFO[c].needsYou && blocksItem(CHECK_INFO[c].blocks, work));
    const info = check && CHECK_INFO[check];
    // The installer just ran and this process is the one it replaces: what it would ask of an admin is done, and it
    // restarts when no work runs, so it asks for nothing and offers no installer to run again.
    if (check && info?.fix === "Open installer" && m.facts.restarting) return { type, state: "waiting-for-setup", detail: say("offer.installed-restarting"), action: "", needsYou: false };
    if (info && !info.row) return { type, state: "error", detail: say("offer.needs-you"), action: "", needsYou: false };
    // GitHub jobs run in VM work's VMs: what holds VM work is said there, once.
    const onVm = type === "github" && m.settings.offers.vm;
    if (info && onVm && info.blocks === "vm") return { type, state: "waiting-for-setup", detail: say("offer.waiting-vm"), action: "", needsYou: false };
    if (check && info?.row) return { type, state: info.row, detail: checkText(m, check), action: info.fix, needsYou: true };
    // What a person can do now comes first: GitHub can be connected while Tart still downloads.
    const open = needsOf(work).filter((n) => m.settings.needs[n].state !== "done");
    const need = open.find((n) => CONNECTING.includes(m.settings.needs[n].state)) ?? open.find((n) => ["failed", "waiting-on-you"].includes(m.settings.needs[n].state)) ?? open[0];
    // GitHub's answer is shown with when it was read, so an old one is never taken for now; a connect's words aren't a read.
    const gh = m.settings.needs.github;
    const judged = !CONNECTING.includes(gh.state) && !gh.connectFailed;
    const read = type === "github" && judged && gh.at !== undefined && (!need || need === "github") ? { checked: gh.at } : {};
    if (!need) return { type, state: "active", detail: type === "github" ? (gh.detail ?? "") : "", action: "", needsYou: false, ...read };
    if (need === "tools" && onVm) return { type, state: "waiting-for-setup", detail: say("offer.waiting-vm"), action: "", needsYou: false };
    const n = m.settings.needs[need];
    // failed: taskbox tries again by itself, but a failed connect waits for the person to connect again; connecting:
    // the person is at it in the browser, whose page says what to do.
    const connecting = CONNECTING.includes(n.state);
    const action = (n.state === "failed" && !n.connectFailed) || connecting ? "" : NEED_INFO[need].action;
    return { type, state: n.state === "failed" ? "error" : "waiting-for-setup", detail: needText(m, need), action, needsYou: n.state === "waiting-on-you" || n.state === "waiting-for-browser" || !!n.connectFailed, ...read };
  });
}

// A check's words, with this Mac's numbers where it has them.
export function checkText(m: Model, c: CheckId): string {
  const d = m.facts.disk;
  if (c === "job-stuck") return stuckText(m.facts.stuck);
  return c === "disk" && d ? say("check.disk-free", { need: d.need, free: d.free }) : CHECK_INFO[c].text;
}

// job-stuck's words, naming the first job a Mac says is stuck (older Macs say none).
export function stuckText(ids: readonly string[] | undefined): string {
  const [id, ...more] = ids ?? [];
  if (!id) return CHECK_INFO["job-stuck"].text;
  return more.length ? say("check.job-stuck-more", { id, n: more.length }) : say("check.job-stuck-named", { id });
}

export function failingNow(m: Model, now: number): boolean {
  const b = m.facts.beat;
  const r = m.facts.restarts;
  return (!!b && now > b.until + BEAT_GRACE_MS) || (!!r && r.count >= RESTARTS_TO_REPORT && now - r.since <= RESTARTS_WINDOW_MS);
}

export function health(m: Model, now: number): HealthState {
  if (failingNow(m, now)) return "failing";
  return m.facts.failing.some((c) => CHECK_INFO[c].needsYou && !CHECK_INFO[c].row) ? "needs-you" : "ok";
}

// The declared transition behind a change of a computed dimension.
export function computedTransition(dim: "capacity" | "health", from: string, to: string): string | undefined {
  const t = dim === "capacity" ? CAPACITY_TRANSITIONS : HEALTH_TRANSITIONS;
  return t.find((r) => r.from === from && r.to === to)?.id;
}

// A final reason taskbox gave as a word, in a sentence with what to do: "interrupted" from mac (the Mac it ran on)
// as "taskbox on mac restarted while it ran…". An exit status, a person's words or a reason taskbox doesn't know
// stay as they are. on: the Mac's name as the CLI's last word, "" for this Mac.
const REASONS = {
  interrupted: "reason.interrupted",
  "timed-out": "reason.timed-out",
  prestart: "reason.prestart",
  disk: "reason.disk",
  memory: "reason.memory",
  "lost: vm": "reason.lost-vm",
  "lost: runner": "reason.lost-runner",
  "lost: process": "reason.lost-process",
  "lost: server": "reason.lost-server",
  "lost: tunnel": "reason.lost-tunnel",
} as const;
export function reasonText(reason: string, mac: string, on = ""): string {
  const [word, ...rest] = reason.split("; ");
  const id = REASONS[word as keyof typeof REASONS];
  return id ? [say(id, { mac, on: on ? ` ${on}` : "" }), ...rest].join("; ") : reason;
}

// Where work with no machine named goes: here when it could start here now, else the ready machine with the most
// room by its last read (idle before busy, then by id), else here, where it waits. why: what keeps it from starting
// here, to say. It reads only what every machine reports, never how a machine came to be one.
export function place(m: Model, spec: Pick<ItemSpec, "kind" | "memoryGB" | "github" | "wholeMac">, now: number): { id: string; why?: string } {
  const why = canStart(m, spec, now);
  if (!why) return { id: m.self.id };
  const type: OfferType = spec.kind === "host" ? "host" : spec.github ? "github" : "vm";
  const open = Object.values(m.machines).filter((p) => {
    const s = p.read?.status;
    return s && reach(p, m.facts, now) === "fresh" && s.install === "installed" && s.admission === "open" && s.capacity !== "full" && !s.fullKinds.includes(spec.kind) && s.offered?.some((o) => o.type === type && o.state === "active");
  });
  const rank = (s: CapacityState) => (s === "idle" ? 0 : 1);
  open.sort((a, b) => rank(a.read!.status.capacity) - rank(b.read!.status.capacity) || (a.id < b.id ? -1 : 1));
  return { id: open[0]?.id ?? m.self.id, why };
}
