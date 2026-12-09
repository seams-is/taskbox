// What every Mac shows, derived from the states and never stored: the status answer a box gives its peers,
// the headline (one of ten words, first rule that matches wins), what needs a person, and the alarms.
import { capacity, CHECK_INFO, health, load, OFFER_NAMES, OFFER_WORDS, offerRows, type OfferRow } from "./computed.ts";
import { reach } from "./observed.ts";
import { LOST_MS, PROTOCOL } from "./time.ts";
import type { Facts, Item, Model, Offers, Peer, ReachState, StatusAnswer, Word } from "./types.ts";
import { isActive, isFinal, isOpenService, OFFER_STATES, OFFER_TYPES, SETUP_STEPS } from "./types.ts";
import { BUG } from "./report.ts";
import { canStart } from "./tables.ts";

export interface Headline {
  word: Word;
  detail: string;
  action?: string;
  since?: number; // for "since T"
  asOf?: number; // a stale read: shown greyed, with its age
  grey?: boolean;
}

// What a waiting item waits for, worked out now: why it can't start, and for whole-Mac work, what holds the Mac.
export function waitingFor(m: Model, it: Item, now: number): string | undefined {
  if (it.state !== "waiting") return it.reason;
  const why = canStart(m, it, now);
  if (!why) return "starting at the next turn";
  if (!it.wholeMac) return why;
  const s = status(m, now, false);
  const held = running({ ...s, items: s.items.filter((i) => i.id !== it.id) });
  return held.length ? `${why}: ${held.join("; ")}` : why;
}

// The answer to status --json: what this box tells its paired Macs.
export function status(m: Model, now: number, reasons = true): StatusAnswer {
  const steps = SETUP_STEPS.slice(1);
  const at = steps.findIndex((s) => !["done", "skipped"].includes(m.install.setup[s].state));
  const step = at < 0 ? undefined : m.install.setup[steps[at]!];
  const c = capacity(m);
  const warm = Object.values(m.warm);
  const stopping = warm.filter((w) => w.ending).length;
  const shown = shownItems(m, now);
  return {
    name: m.self.name,
    account: m.install.account?.name ?? "",
    version: m.install.version,
    protocol: PROTOCOL,
    sleeps: m.facts.sleeps,
    ...(m.facts.fileVault !== undefined ? { fileVault: m.facts.fileVault } : {}),
    install: m.install.state,
    ...(m.install.updating ? { phase: m.install.updating.phase, updateTo: m.install.updating.to } : {}),
    ...(m.install.state === "setting-up" ? { setup: { n: at < 0 ? steps.length : at + 1, of: steps.length, ...(step?.state === "waiting-on-you" ? { waiting: step.detail ?? steps[at]! } : {}) } } : {}),
    admission: m.admission.state,
    generation: m.admission.generation,
    ...(m.admission.state === "paused" ? { pausedBy: m.admission.by, pausedSince: m.admission.since } : {}),
    health: m.install.state === "installed" || m.install.state === "updating" ? health(m, now) : "ok",
    failing: [...m.facts.failing],
    capacity: c.state,
    fullKinds: c.full,
    outsideVms: load(m).outside.length,
    ...(warm.length ? { warm: warm.length } : {}),
    ...(stopping ? { warmStopping: stopping } : {}),
    items: shown.items.map((i) => itemRow(m, i, now, reasons)),
    ...(shown.older ? { older: shown.older } : {}),
    services: Object.values(m.services).map((v) => {
      const reason = v.state === "starting" && v.doing ? v.doing : (v.reason ?? v.ending?.reason);
      return { id: v.id, state: v.state, from: v.from, until: v.until, ...(v.url ? { url: v.url } : {}), ...(reason ? { reason } : {}) };
    }),
    ...(m.install.state === "not-installed" ? {} : { offered: offerRows(m).map((r) => ({ type: r.type, state: r.state })), noSecrets: m.settings.offers.noSecrets, ...(m.settings.offers.private ? { private: true } : {}) }),
  };
}

// What status and the watch line carry of finished work: the last day's, newest first, at most RECENT_MAX, so
// the answer stays far under a message's limit however long a Mac has run. Every open item is always there.
// older: the finished items left out, which the items op (history) pages through on demand.
export const RECENT_MS = 24 * 60 * 60_000;
export const RECENT_MAX = 200;
export function shownItems(m: Model, now: number): { items: Item[]; older: number } {
  const all = Object.values(m.items);
  const finished = all.filter((i) => isFinal(i.state)).sort(newest);
  const recent = new Set(finished.filter((i) => now - i.since < RECENT_MS).slice(0, RECENT_MAX).map((i) => i.id));
  return { items: all.filter((i) => !isFinal(i.state) || recent.has(i.id)), older: finished.length - recent.size };
}

const newest = (a: Item, b: Item) => b.since - a.since || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

// One item as every Mac is told of it. reasons: a waiting item's reason worked out now (waitingFor).
function itemRow(m: Model, i: Item, now: number, reasons: boolean): StatusAnswer["items"][number] {
  const reason = i.state === "starting" && i.doing ? i.doing : reasons ? waitingFor(m, i, now) : i.reason;
  return { id: i.id, state: i.state, from: i.from, kind: i.kind, ...(reason ? { reason } : {}), ...progressOf(i), ...(i.private ? { private: true } : {}) };
}

// The items op: every item this Mac holds, open and finished, newest first, a page at a time (taskbox job list
// --all), or the one asked for by id (taskbox job show, once it has left status). next: where the next page starts.
export const PAGE_MAX = 200;
export type HistoryRow = StatusAnswer["items"][number] & { since: number };
export interface HistoryQuery {
  id?: string;
  before?: { since: number; id: string };
}
export function historyQuery(raw: Record<string, unknown>): HistoryQuery {
  const b = raw.before as { since?: unknown; id?: unknown } | undefined;
  return {
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    ...(b && typeof b === "object" && typeof b.since === "number" && typeof b.id === "string" ? { before: { since: b.since, id: b.id } } : {}),
  };
}
export function history(m: Model, now: number, q: HistoryQuery = {}): { items: HistoryRow[]; next?: { since: number; id: string } } {
  const row = (i: Item): HistoryRow => ({ ...itemRow(m, i, now, true), since: i.since });
  if (q.id !== undefined) return { items: m.items[q.id] ? [row(m.items[q.id]!)] : [] };
  const b = q.before;
  const after = (i: Item) => !b || i.since < b.since || (i.since === b.since && i.id < b.id);
  const rest = Object.values(m.items).filter(after).sort(newest);
  const page = rest.slice(0, PAGE_MAX);
  const last = page.at(-1);
  return { items: page.map(row), ...(rest.length > page.length && last ? { next: { since: last.since, id: last.id } } : {}) };
}

// What every Mac is told of an open item's checklist: its open step's name and number, and its percentage.
export function progressOf(i: Item): { step?: string; n?: number; percent?: number; text?: string } {
  const p = i.progress;
  if (!p || !isActive(i.state)) return {};
  const last = p.steps.at(-1);
  // Past the list's limit the open step is only counted, so it has a number and no name. A private job's
  // step names and text are the job's own words: every Mac sees only how far it has got.
  const open = p.more || (i.private && last?.state === "doing") ? { n: p.steps.length + (p.more ?? 0) } : last?.state === "doing" ? { step: last.name, n: p.steps.length } : {};
  return { ...open, ...(p.percent !== undefined ? { percent: p.percent } : {}), ...(p.percent !== undefined && p.text && !i.private ? { text: p.text } : {}) };
}

// An item's progress in words, as job list, the menu and status say it: "step 3, Test", "62%, Frame 248 of 400";
// a starting item's step says what it is doing (its image's download). undefined: it reports none.
export function progressText(i: { state: string; reason?: string; step?: string; n?: number; percent?: number; text?: string }): string | undefined {
  const what = i.state === "starting" && i.reason ? i.reason : i.step;
  const step = typeof i.n === "number" ? `step ${i.n}${what ? `, ${what}` : ""}` : "";
  const percent = typeof i.percent === "number" ? `${i.percent}%${i.text ? `, ${i.text}` : ""}` : "";
  return [step, percent].filter(Boolean).join(", ") || undefined;
}

// What a paired Mac offers, in words, from its last read: "Offers: VM work, GitHub jobs (Waiting for setup); No
// secrets". Paused isn't said per offer: the Mac's own word says it. A Mac too old to say: nothing.
export function peerOffers(s: StatusAnswer | undefined): string | undefined {
  if (!s || !Array.isArray(s.offered)) return undefined;
  const rows = s.offered.filter((o) => OFFER_TYPES.includes(o?.type) && OFFER_STATES.includes(o?.state));
  const words = rows.map((o) => (o.state === "active" || o.state === "paused" ? OFFER_NAMES[o.type] : `${OFFER_NAMES[o.type]} (${OFFER_WORDS[o.state]})`));
  return `${words.length ? `Offers: ${words.join(", ")}` : "Offers no work"}${s.noSecrets === true ? "; No secrets" : ""}${s.private === true ? "; Private" : ""}`;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const KIND_WORD = { macos: "macOS", linux: "Linux", host: "host" } as const;

// What holds a box's room, in words: its work, services, VMs standing by for GitHub, and VMs outside taskbox.
function running(s: StatusAnswer): string[] {
  const active = s.items.filter((i) => isActive(i.state));
  const jobs = active.filter((i) => i.kind !== "host").length;
  const host = active.length - jobs;
  const services = (s.services ?? []).filter((v) => isOpenService(v.state)).length;
  const stopping = s.warmStopping ?? 0;
  const standing = (s.warm ?? 0) - stopping;
  // What a starting item is doing, when it says (its image's download, mostly), and how far a running one has got.
  const doing = active.flatMap((i) => {
    const said = i.state === "starting" ? i.reason : i.state === "running" ? progressText(i) : undefined;
    return said ? [`${i.id}: ${said}`] : [];
  });
  return [
    jobs ? plural(jobs, "job") : "",
    host ? plural(host, "host item") : "",
    ...doing,
    services ? plural(services, "service") : "",
    standing ? `${plural(standing, "VM")} standing by for GitHub jobs` : "",
    stopping ? `stopping ${plural(stopping, "VM")} that stood by for GitHub jobs` : "",
    s.outsideVms ? plural(s.outsideVms, "VM") + " outside taskbox" : "",
  ].filter(Boolean);
}

// Rows 5 to 12 of the headline: a box by its own status.
export function headline(s: StatusAnswer): Headline {
  const active = s.items.filter((i) => isActive(i.state));
  if (s.install === "not-installed") return { word: "Setting up", detail: "taskbox isn't set up on this Mac yet", action: "Set up" };
  if (s.install === "setting-up") return { word: "Setting up", detail: `step ${s.setup?.n ?? 1} of ${s.setup?.of ?? SETUP_STEPS.length - 1}${s.setup?.waiting ? `: waiting for ${s.setup.waiting}` : ""}` };
  if (s.install === "updating")
    return { word: "Updating", detail: `to v${s.updateTo}: ${s.phase === "waiting-for-work" ? `waiting for ${plural(active.length, "job")}` : s.phase === "swapping-back" ? "going back" : s.phase === "proving" ? "proving" : "replacing"}` };
  if (s.install === "removing") return { word: "Removing", detail: "" };
  if (s.health === "failing") return { word: "Needs you", detail: `taskbox stopped moving: ${BUG}`, action: "Report a bug" };
  if (s.health === "needs-you") {
    const c = s.failing.map((f) => CHECK_INFO[f as keyof typeof CHECK_INFO]).find((i) => i?.needsYou && !i.row);
    return { word: "Needs you", detail: c?.text ?? "a check failed", ...(c?.fix ? { action: c.fix } : {}) };
  }
  if (s.admission === "paused") return { word: "Paused", detail: `by ${s.pausedBy}${active.length ? `; ${active.length} finishing` : ""}`, since: s.pausedSince, ...(active.length ? {} : { action: "Resume" }) };
  if (s.capacity !== "idle") return { word: "Running", detail: [...running(s), ...s.fullKinds.map((k) => `${KIND_WORD[k]} full`)].join("; ") };
  return { word: "Ready", detail: "waiting for work" };
}

// Rows 1 to 4, then the box's own rows from its last read: how this Mac shows a paired Mac.
export function peerHeadline(p: Peer, f: Facts, now: number): Headline | undefined {
  if (p.pairing === "key-changed") return { word: "Needs you", detail: `${p.name} has a new key`, action: "Pair again" };
  const r = reach(p, f, now);
  if (!r) return undefined;
  // It said it was quitting: that holds until it answers again, so it never reads as lost or asleep.
  if (p.read?.status.stopped) return { word: "Stopped", detail: `taskbox was quit on ${p.name}: open Taskbox there to start it`, since: p.read.at };
  const since = p.read?.at ?? p.watchingSince;
  const unlock = `unlock ${p.name} at its screen or through Screen Sharing`;
  if (r === "offline") {
    const s = p.read?.status;
    if (s?.fileVault) return { word: "Offline", detail: `may be waiting for its disk to be unlocked: ${unlock}${s.sleeps ? `, or wake it (sleep is on)` : ""}`, since };
    return { word: "Offline", detail: s?.sleeps ? `asleep, or off (sleep is on): wake ${p.name}, or turn its sleep off in System Settings` : `off, asleep or off the network: check ${p.name} is on and signed in to Tailscale`, since };
  }
  if (r === "not-answering")
    return { word: "Waiting for login", detail: p.read?.status.fileVault ? `may be waiting for its disk to be unlocked: ${unlock}, or log in there` : `log in on ${p.name}, or taskbox isn't running`, since };
  if (r === "version-mismatch")
    return p.read!.protocol < PROTOCOL
      ? { word: "Needs you", detail: `taskbox on ${p.name} is older than this Mac's: update it`, action: "Update" }
      : { word: "Needs you", detail: `taskbox on ${p.name} is newer than this Mac's: update this Mac`, action: "Update" };
  if (!p.read) return { word: "Offline", detail: "no answer yet", grey: true, asOf: p.watchingSince };
  const h = headline(p.read.status);
  return r === "stale" ? { ...h, grey: true, asOf: p.read.at } : h;
}

export interface Alarm {
  kind: "key-changed" | "lost-contact" | "may-run-twice" | "this-mac-offline" | "failing";
  text: string;
  peer?: string;
  id?: string;
  since?: number;
}
export interface NeedsYou {
  mac: string;
  text: string;
  action: string;
  id?: string;
}
export interface View {
  self: Headline;
  offered: (OfferRow & { name: string; word: string })[]; // this Mac's services, each in its state
  peers: { name: string; reach?: ReachState; headline?: Headline; lostContact: string[]; offers?: string }[];
  needsYou: NeedsYou[];
  alarms: Alarm[];
  banner?: string;
}

// The items a peer held at its last read that are still open, once that read is 3 min old: "lost contact".
export function lostContact(p: Peer, now: number): string[] {
  if (p.pairing !== "paired" || !p.read || now - p.read.at < LOST_MS) return [];
  return p.read.status.items.filter((i) => !isFinal(i.state)).map((i) => i.id);
}

export function view(m: Model, now: number): View {
  const mine = status(m, now);
  const self = headline(mine);
  const peers = Object.values(m.peers).map((p) => {
    const offers = p.pairing === "paired" ? peerOffers(p.read?.status) : undefined;
    return { name: p.name, reach: reach(p, m.facts, now), headline: peerHeadline(p, m.facts, now), lostContact: lostContact(p, now), ...(offers ? { offers } : {}) };
  });
  const needsYou: NeedsYou[] = [];
  const alarms: Alarm[] = [];
  if (self.word === "Needs you") needsYou.push({ mac: m.self.name, text: self.detail, action: self.action ?? "" });
  if (m.install.state === "setting-up")
    for (const s of SETUP_STEPS) if (m.install.setup[s].state === "waiting-on-you" || m.install.setup[s].state === "failed") needsYou.push({ mac: m.self.name, text: m.install.setup[s].detail ?? s, action: s });
  const offered = m.install.state === "not-installed" ? [] : offerRows(m).map((r) => ({ ...r, name: OFFER_NAMES[r.type], word: OFFER_WORDS[r.state] }));
  for (const r of offered) if (r.needsYou) needsYou.push({ mac: m.self.name, text: `${r.name}: ${r.detail}`, action: r.action });
  for (const i of Object.values(m.items)) if (i.state === "asking") needsYou.push({ mac: m.self.name, text: `${i.id} from ${i.from} asks to run`, action: "Approve or Deny", id: i.id });
  for (const p of peers) {
    if (p.headline?.word === "Needs you") needsYou.push({ mac: p.name, text: p.headline.detail, action: p.headline.action ?? "" });
    const read = m.peers[p.name]!.read;
    if (p.reach === "fresh") for (const i of read?.status.items ?? []) if (i.state === "asking") needsYou.push({ mac: p.name, text: `${i.id} from ${i.from} asks to run`, action: "Approve or Deny", id: i.id });
    if (m.peers[p.name]!.pairing === "key-changed") alarms.push({ kind: "key-changed", peer: p.name, text: `${p.name} answered with a new key: nothing from it is trusted` });
    for (const id of p.lostContact) alarms.push({ kind: "lost-contact", peer: p.name, id, since: read?.at, text: `${id}: lost contact with ${p.name}` });
  }
  // Invariant 2 across the network: one id open on two boxes is never guessed away, only shown.
  const holders = new Map<string, string[]>();
  const hold = (id: string, mac: string) => holders.set(id, [...(holders.get(id) ?? []), mac]);
  for (const i of Object.values(m.items)) if (!isFinal(i.state)) hold(i.id, m.self.name);
  for (const p of Object.values(m.peers)) if (p.pairing === "paired") for (const i of p.read?.status.items ?? []) if (!isFinal(i.state)) hold(i.id, p.name);
  for (const [id, macs] of holders) if (macs.length > 1) alarms.push({ kind: "may-run-twice", id, text: `${id} is open on ${macs.join(" and ")}: it may run twice. Cancel it on one: taskbox job cancel ${id} MAC` });
  if (mine.health === "failing") alarms.push({ kind: "failing", text: `taskbox stopped moving on this Mac: ${BUG}` });
  const offline = !m.facts.tailnet.selfOnline && Object.values(m.peers).some((p) => p.pairing === "paired");
  if (offline) alarms.push({ kind: "this-mac-offline", text: "This Mac is offline: sign in to Tailscale" });
  return { self, offered, peers, needsYou, alarms, ...(offline ? { banner: "This Mac is offline: sign in to Tailscale" } : {}) };
}

// What pairing with peer lets it do here, from this Mac's offers and Ask first: shown wherever a pairing is
// confirmed (Taskbox's Add a Mac and menu, taskbox pair). The other Mac shows what it lets this one do.
export function pairingGrant(o: Pick<Offers, "vm" | "host" | "ask">, peer: string): string {
  const work = [o.vm ? "VM work" : "", o.host ? "host work" : ""].filter(Boolean).join(" and ");
  const can = work ? `run ${work} on this Mac${o.host ? ", the whole Mac included," : ""} and pause it` : "see this Mac and pause it, but this Mac offers it no work";
  return `Once paired, ${peer} can ${can}.${o.host && o.ask ? " Host work waits for a person here to approve it." : ""} Unpair any time.`;
}

// A pairing's six digits as "123 456": the same in Taskbox (spacedCode), taskbox pair and the notice.
export const spaced = (code: string): string => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

// What unpairing ends (P4): the same words in Taskbox's Unpair confirmation (MenuContent.swift) and taskbox unpair.
export const unpairEnds = (peer: string) =>
  `Neither Mac can run work on the other or pause it any more, and ${peer} forgets this Mac when it next reaches it. Work already running between them carries on to its end: cancel it first to stop it.`;

// Quit: what stopping taskbox on this Mac ends or holds up, one line each, for the confirmation the app and
// the CLI show. Empty: nothing is running, and Quit just quits. Running work is cancelled at once, not waited
// for: a job can run for hours, and Quit should do what it says now.
export const QUIT_SAYS = "taskbox stops on this Mac until you open Taskbox again or next log in, and paired Macs show it as Stopped. Quitting now:";
export function quitEnds(m: Model): string[] {
  const me = m.self.name;
  const from = (f: string) => (f === me ? "from this Mac" : `from ${f}`);
  const what = (i: Item) => (i.wholeMac ? `the whole-Mac session ${i.id} ${from(i.from)}` : `${i.shape === "workspace" ? "workspace" : "job"} ${i.id} ${from(i.from)}`);
  const items = Object.values(m.items);
  const out = items.filter((i) => i.state === "starting" || i.state === "running").map((i) => `cancels ${what(i)}`);
  out.push(...Object.values(m.services).filter((s) => isOpenService(s.state) && s.state !== "closing").map((s) => `closes service ${s.id}${s.url ? ` (${s.url})` : ""}`));
  const queued = items.filter((i) => i.state === "waiting" || i.state === "asking").length;
  if (queued) out.push(`holds ${queued} queued ${queued === 1 ? "job" : "jobs"} until taskbox starts again`);
  for (const p of Object.values(m.peers))
    for (const i of p.read?.status.items ?? [])
      if (i.from === me && !isFinal(i.state)) out.push(`leaves ${i.id} running on ${p.name}: its log and outputs reach this Mac again when taskbox starts`);
  if (m.install.state === "setting-up") out.push("pauses setup: it carries on when taskbox starts again");
  if (m.install.state === "updating") out.push(`pauses the update to v${m.install.updating?.to ?? "?"}: it carries on when taskbox starts again`);
  return out;
}
