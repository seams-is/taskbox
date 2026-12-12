// What every Mac shows, derived from the states and never stored: the status answer a box gives its peers,
// the headline (one of ten words, first rule that matches wins), what needs a person, and the alarms.
import { capacity, CHECK_INFO, reasonText, health, KIND_WORD, load, OFFER_NAMES, OFFER_WORDS, offerRows, type OfferRow } from "./computed.ts";
import { awakeSince, reach } from "./observed.ts";
import { LOST_MS, PROTOCOL } from "./time.ts";
import type { Facts, Item, Model, Offers, Peer, ReachState, Service, StatusAnswer, StorageStatus, Word } from "./types.ts";
import { isActive, isFinal, isOpenService, OFFER_STATES, OFFER_TYPES, SETUP_STEPS } from "./types.ts";
import { say } from "../copy/copy.ts";
export { reasonText };
import { ACCOUNT_NAME, canStart, noRoomYet } from "./tables.ts";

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
  const why = canStart(m, it, now) ?? noRoomYet(it, now);
  if (!why) return say("item.starting-next");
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
    ...(m.install.state === "removing" && m.install.removal?.step ? { removing: m.install.removal.step } : {}),
    ...(m.install.state === "setting-up" ? { setup: { n: at < 0 ? steps.length : at + 1, of: steps.length, ...(step?.state === "waiting-on-you" ? { waiting: step.detail ?? steps[at]! } : {}) } } : {}),
    admission: m.admission.state,
    generation: m.admission.generation,
    ...(m.admission.state === "paused" ? { pausedBy: m.admission.by, pausedSince: m.admission.since } : {}),
    health: m.install.state === "installed" ? health(m, now) : "ok",
    failing: [...m.facts.failing],
    capacity: c.state,
    fullKinds: c.full,
    outsideVms: load(m).outside.length,
    ...(warm.length ? { warm: warm.length } : {}),
    ...(stopping ? { warmStopping: stopping } : {}),
    items: shown.items.map((i) => itemRow(m, i, now, reasons)),
    ...(shown.older ? { older: shown.older } : {}),
    services: shownServices(m, now).map((v) => {
      const reason = v.state === "starting" && v.doing ? v.doing : (v.reason ?? v.ending?.reason);
      return { id: v.id, state: v.state, from: v.from, until: v.until, ...(v.url ? { url: v.url } : {}), ...(reason ? { reason } : {}) };
    }),
    ...(m.install.state === "not-installed" ? {} : { offered: offerRows(m).map((r) => ({ type: r.type, state: r.state })), noSecrets: m.settings.offers.noSecrets, ...(m.settings.offers.private ? { private: true } : {}) }),
    ...(m.storage.state !== "off" ? { storage: storageStatus(m) } : {}),
  };
}

// This Mac's storage as every paired Mac reads it: its state and date, whether it serves, and each bucket with
// its settings and bytes. Names and sizes only: the store holds no key, and nothing here reads a bucket.
export function storageStatus(m: Model): StorageStatus {
  const s = m.storage;
  const f = m.facts.store;
  const buckets = Object.values(s.buckets)
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((b) => {
      const u = f?.usage[b.name];
      return {
        name: b.name, id: b.id, owner: b.owner, level: b.level, state: b.state, historyDays: b.historyDays,
        ...(b.readers ? { readers: b.readers } : {}), ...(b.writers ? { writers: b.writers } : {}), ...(b.expireDays !== undefined ? { expireDays: b.expireDays } : {}),
        ...(u ? { live: u.live, history: u.history, staged: u.staged } : {}),
      };
    });
  return { state: s.state, ...(s.until !== undefined ? { until: s.until } : {}), ...(f ? { up: f.up, ...(f.why ? { why: f.why } : {}) } : {}), buckets };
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

// Services by the same rule: every open one, and those closed in the last day, at most RECENT_MAX of them.
export function shownServices(m: Model, now: number): Service[] {
  const all = Object.values(m.services);
  const closed = all.filter((s) => !isOpenService(s.state)).sort(newest);
  const recent = new Set(closed.filter((s) => now - s.since < RECENT_MS).slice(0, RECENT_MAX).map((s) => s.id));
  return all.filter((s) => isOpenService(s.state) || recent.has(s.id));
}

const newest = (a: { since: number; id: string }, b: { since: number; id: string }) => b.since - a.since || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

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
  const step = typeof i.n !== "number" ? "" : what ? say("item.step-named", { n: i.n, what }) : say("item.step", { n: i.n });
  const percent = typeof i.percent === "number" ? `${i.percent}%${i.text ? `, ${i.text}` : ""}` : "";
  return [step, percent].filter(Boolean).join(", ") || undefined;
}


// What a paired Mac offers, in words, from its last read: "Offers: VM work, GitHub jobs (Waiting for setup); No
// secrets". Paused isn't said per offer: the Mac's own word says it. A Mac too old to say: nothing.
export function peerOffers(s: StatusAnswer | undefined): string | undefined {
  if (!s || !Array.isArray(s.offered)) return undefined;
  const rows = s.offered.filter((o) => OFFER_TYPES.includes(o?.type) && OFFER_STATES.includes(o?.state));
  const words = rows.map((o) => (o.state === "active" || o.state === "paused" ? OFFER_NAMES[o.type] : `${OFFER_NAMES[o.type]} (${OFFER_WORDS[o.state]})`));
  const also = [...(s.noSecrets === true ? [say("setting.no-secrets")] : []), ...(s.private === true ? [say("setting.private")] : [])];
  return [words.length ? say("offer.offers", { list: words.join(", ") }) : say("offer.offers-none"), ...also].join("; ");
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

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
    jobs ? plural(jobs, say("running.job")) : "",
    host ? plural(host, say("running.host-item")) : "",
    ...doing,
    services ? plural(services, say("running.service")) : "",
    standing ? say("running.standing", { vms: plural(standing, say("running.vm")) }) : "",
    stopping ? say("running.stopping", { vms: plural(stopping, say("running.vm")) }) : "",
    s.outsideVms ? say("running.outside", { vms: plural(s.outsideVms, say("running.vm")) }) : "",
  ].filter(Boolean);
}

// rc.5 takes only a release with a statement signed by the release key, and only v4.0.0-rc.6 has one
// (release/bridge.ts), so the pkg an rc.5 Mac waits on is always that one.
const BRIDGE_VERSION = "4.0.0-rc.6";
// rc.5's admin check, said with the one command that installs its staged pkg: ~ACCOUNT is the home of the account
// taskbox runs as there, whoever the admin is. An account name a shell would read as more never goes in it.
function adminOld(s: StatusAnswer): string {
  const account = ACCOUNT_NAME.test(s.account ?? "") ? s.account : "ACCOUNT";
  const at = { version: BRIDGE_VERSION, account };
  return say("check.admin-old", { ...at, mac: s.name, command: say("check.admin-old-command", at) });
}

// Rows 5 to 12 of the headline: a box by its own status.
export function headline(s: StatusAnswer): Headline {
  const active = s.items.filter((i) => isActive(i.state));
  if (s.install === "not-installed") return { word: "Setting up", detail: say("headline.not-set-up"), action: "Set up" };
  if (s.install === "setting-up") {
    const at = { n: s.setup?.n ?? 1, of: s.setup?.of ?? SETUP_STEPS.length - 1 };
    return { word: "Setting up", detail: s.setup?.waiting ? say("headline.setup-waiting", { ...at, what: s.setup.waiting }) : say("headline.setup-step", at) };
  }
  // A Mac on v4.0.0-rc.5 or earlier, mid-way through its own updater's swap.
  if (s.install === "updating") return { word: "Updating", detail: s.updateTo ? say("headline.updating", { version: s.updateTo }) : "" };
  if (s.install === "removing") return { word: "Removing", detail: s.removing ?? "" };
  if (s.health === "failing") return { word: "Needs you", detail: say("headline.failing"), action: "Report a bug" };
  if (s.health === "needs-you") {
    const c = s.failing.map((f) => CHECK_INFO[f as keyof typeof CHECK_INFO]).find((i) => i?.needsYou && !i.row);
    if (c) return { word: "Needs you", detail: c.text, ...(c.fix ? { action: c.fix } : {}) };
    // A check from an older Mac that this version doesn't have: v4.0.0-rc.5's admin, for its last hop, said
    // with what to do; any other, by its id, rather than "a check failed".
    const old = s.failing.find((f) => !(f in CHECK_INFO));
    if (old === "admin") return { word: "Needs you", detail: adminOld(s), action: "Install as an admin" };
    if (old) return { word: "Needs you", detail: say("headline.check-unknown", { mac: s.name, id: old }), action: "Update" };
    return { word: "Needs you", detail: say("headline.check-failed") };
  }
  if (s.admission === "paused") return { word: "Paused", detail: [say("admission.by", { who: String(s.pausedBy) }), ...(active.length ? [say("headline.finishing", { n: active.length })] : [])].join("; "), since: s.pausedSince, ...(active.length ? {} : { action: "Resume" }) };
  if (s.capacity !== "idle") return { word: "Running", detail: [...running(s), ...s.fullKinds.map((k) => say("room.full", { kind: KIND_WORD[k] }))].join("; ") };
  return { word: "Ready", detail: say("headline.ready") };
}

// "4.0.0-rc.5" before "4.0.0-rc.6" before "4.0.0"; undefined: one doesn't read as a version.
const ORDER = /^v?(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/;
function newer(a: string, b: string): boolean | undefined {
  const [x, y] = [ORDER.exec(a), ORDER.exec(b)];
  if (!x || !y) return undefined;
  const n = (m: RegExpExecArray) => [1, 2, 3].map((i) => Number(m[i])).concat(m[4] === undefined ? Infinity : Number(m[4]));
  const [p, q] = [n(x), n(y)];
  const i = p.findIndex((v, k) => v !== q[k]);
  return i >= 0 && p[i]! > q[i]!;
}

// Another version of taskbox on a paired Mac, said plainly even while the two still talk (the same PROTOCOL), and
// which of the two an update would bring up: undefined while they run the same one, or before it has answered.
export function versionSkew(p: Peer, mine: string): string | undefined {
  const theirs = p.pairing === "paired" ? p.read?.status.version : undefined;
  if (!theirs || !mine || theirs === mine) return undefined;
  const ahead = newer(mine, theirs);
  return say(ahead === true ? "mac.version-behind" : ahead === false ? "mac.version-ahead" : "mac.version-other", { mac: p.name, theirs, mine });
}

// Rows 1 to 4, then the box's own rows from its last read: how this Mac shows a paired Mac.
export function peerHeadline(p: Peer, f: Facts, now: number): Headline | undefined {
  if (p.pairing === "key-changed") return { word: "Needs you", detail: say("mac.new-key", { mac: p.name }), action: "Pair again" };
  const r = reach(p, f, now);
  if (!r) return undefined;
  // It said it was quitting: that holds until it answers again, so it never reads as lost or asleep.
  if (p.read?.status.stopped) return { word: "Stopped", detail: say("mac.stopped", { mac: p.name }), since: p.read.at };
  const since = p.read?.at ?? p.watchingSince;
  const unlock = say("mac.unlock", { mac: p.name });
  if (r === "offline") {
    const s = p.read?.status;
    if (s?.fileVault) return { word: "Offline", detail: s.sleeps ? say("mac.offline-disk-sleeps", { unlock }) : say("mac.offline-disk", { unlock }), since };
    return { word: "Offline", detail: s?.sleeps ? say("mac.asleep", { mac: p.name }) : say("mac.off", { mac: p.name }), since };
  }
  if (r === "not-answering")
    return { word: "Waiting for login", detail: p.read?.status.fileVault ? say("mac.login-disk", { unlock }) : say("mac.login", { mac: p.name }), since };
  if (r === "version-mismatch")
    return p.read!.protocol < PROTOCOL
      ? { word: "Needs you", detail: say("mac.older", { mac: p.name }), action: "Update" }
      : { word: "Needs you", detail: say("mac.newer", { mac: p.name }), action: "Update" };
  if (!p.read) return { word: "Offline", detail: say("mac.no-answer"), grey: true, asOf: p.watchingSince };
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
  command?: string; // a host job asking here: the exact command it would run (the shell adds it)
}
export interface View {
  self: Headline;
  offered: (OfferRow & { name: string; word: string })[]; // this Mac's services, each in its state
  peers: { name: string; reach?: ReachState; headline?: Headline; lostContact: string[]; offers?: string; skew?: string }[];
  needsYou: NeedsYou[];
  alarms: Alarm[];
  banner?: string;
  // Each Mac's storage that this one can use, this Mac's first: from its own engine and paired Macs' status.
  storage?: ({ mac: string } & StorageStatus)[];
}

// The items this Mac sent that a peer held at its last read and that are still open, once that read is 3 min
// old in time this Mac was awake and on the tailnet: "lost contact". None while this Mac is itself cut off: that
// outage is its own, and its banner says so. Other Macs' work and GitHub jobs there are theirs to watch.
export function lostContact(p: Peer, f: Facts, now: number, me: string): string[] {
  if (p.pairing !== "paired" || !p.read || f.cut || !f.tailnet.selfOnline || awakeSince(f, p.read.at, now) < LOST_MS) return [];
  return p.read.status.items.filter((i) => i.from === me && !isFinal(i.state)).map((i) => i.id);
}

export function view(m: Model, now: number): View {
  const mine = status(m, now);
  const self = headline(mine);
  const peers = Object.values(m.peers).map((p) => {
    const offers = p.pairing === "paired" ? peerOffers(p.read?.status) : undefined;
    const skew = versionSkew(p, m.install.version);
    return { name: p.name, reach: reach(p, m.facts, now), headline: peerHeadline(p, m.facts, now), lostContact: lostContact(p, m.facts, now, m.self.name), ...(offers ? { offers } : {}), ...(skew ? { skew } : {}) };
  });
  const needsYou: NeedsYou[] = [];
  const alarms: Alarm[] = [];
  if (self.word === "Needs you") needsYou.push({ mac: m.self.name, text: self.detail, action: self.action ?? "" });
  if (m.install.state === "setting-up")
    for (const s of SETUP_STEPS) if (m.install.setup[s].state === "waiting-on-you" || m.install.setup[s].state === "failed") needsYou.push({ mac: m.self.name, text: m.install.setup[s].detail ?? s, action: s });
  const offered = m.install.state === "not-installed" ? [] : offerRows(m).map((r) => ({ ...r, name: OFFER_NAMES[r.type], word: OFFER_WORDS[r.state] }));
  for (const r of offered) if (r.needsYou) needsYou.push({ mac: m.self.name, text: `${r.name}: ${r.detail}`, action: r.action });
  for (const i of Object.values(m.items)) if (i.state === "asking") needsYou.push({ mac: m.self.name, text: say("item.asks", { id: i.id, from: i.from }), action: "Approve or Deny", id: i.id });
  for (const p of peers) {
    if (p.headline?.word === "Needs you") needsYou.push({ mac: p.name, text: p.headline.detail, action: p.headline.action ?? "" });
    const read = m.peers[p.name]!.read;
    // It still trusts this Mac's old approval key, and no handover can be made for it (src/shell/handover.ts).
    if (m.peers[p.name]!.pairing === "paired" && m.peers[p.name]!.handover === "lost") needsYou.push({ mac: p.name, text: say("mac.handover-lost", { mac: p.name }), action: "" });
    if (m.peers[p.name]!.pairing === "key-changed") alarms.push({ kind: "key-changed", peer: p.name, text: say("pair.new-key-alarm", { mac: p.name }) });
    // One alarm per paired Mac, however many of this Mac's jobs it held: a blip is never a notification per job.
    const lost = p.lostContact;
    if (lost.length) alarms.push({ kind: "lost-contact", peer: p.name, since: read?.at, text: lost.length === 1 ? say("item.lost-contact", { id: lost[0]!, mac: p.name }) : say("item.lost-contact-many", { n: lost.length, mac: p.name }) });
  }
  // Invariant 2 across the network: one id open on two boxes is never guessed away, only shown.
  const holders = new Map<string, string[]>();
  const hold = (id: string, mac: string) => holders.set(id, [...(holders.get(id) ?? []), mac]);
  for (const i of Object.values(m.items)) if (!isFinal(i.state)) hold(i.id, m.self.name);
  for (const p of Object.values(m.peers)) if (p.pairing === "paired") for (const i of p.read?.status.items ?? []) if (!isFinal(i.state)) hold(i.id, p.name);
  for (const [id, macs] of holders) if (macs.length > 1) alarms.push({ kind: "may-run-twice", id, text: say("item.may-run-twice", { id, macs: macs.join(" and ") }) });
  if (mine.health === "failing") alarms.push({ kind: "failing", text: say("alarm.failing") });
  // This Mac's own outage, said as its own: Tailscale down here, or no working network under it.
  const cut = m.facts.cut?.why ?? (!m.facts.tailnet.selfOnline && Object.values(m.peers).some((p) => p.pairing === "paired") ? "signed-out" : undefined);
  const offline = cut && say(cut === "no-network" ? "alarm.no-network" : "alarm.offline");
  if (offline) alarms.push({ kind: "this-mac-offline", text: offline });
  const storage = [
    ...(mine.storage ? [{ mac: m.self.name, ...mine.storage }] : []),
    ...Object.values(m.peers).flatMap((p) => (p.pairing === "paired" && p.read?.status.storage ? [{ mac: p.name, ...p.read.status.storage }] : [])),
  ];
  return { self, offered, peers, needsYou, alarms, ...(offline ? { banner: offline } : {}), ...(storage.length ? { storage } : {}) };
}

// What pairing with peer lets it do here, from this Mac's offers and Ask first: shown wherever a pairing is
// confirmed (Taskbox's Add a Mac and menu, taskbox pair). The other Mac shows what it lets this one do.
export function pairingGrant(o: Pick<Offers, "vm" | "host" | "ask">, peer: string): string {
  const [vm, host] = [say("setting.vm"), say("setting.host")];
  const work = o.vm && o.host ? say("words.and", { all: vm, last: host }) : o.vm ? vm : o.host ? host : "";
  const can = !work ? say("pair.grant-none") : o.host ? say("pair.grant-whole", { work }) : say("pair.grant-work", { work });
  return o.host && o.ask ? say("pair.grant-ask", { mac: peer, can }) : say("pair.grant", { mac: peer, can });
}

// A pairing's six digits as "123 456": the same in Taskbox (spacedCode), taskbox pair and the notice.
export const spaced = (code: string): string => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

// What unpairing ends (P4): the same words in Taskbox's Unpair confirmation (MenuContent.swift) and taskbox unpair.
export const unpairEnds = (peer: string) => say("pair.unpair-ends", { mac: peer });

// Quit: what stopping taskbox on this Mac ends or holds up, one line each, for the confirmation the app and
// the CLI show. Empty: nothing is running, and Quit just quits. Running work is cancelled at once, not waited
// for: a job can run for hours, and Quit should do what it says now.
export const QUIT_SAYS = say("quit.says");
export function quitEnds(m: Model): string[] {
  const me = m.self.name;
  const from = (f: string) => (f === me ? say("quit.from-here") : say("quit.from", { mac: f }));
  const what = (i: Item) => {
    const x = { id: i.id, from: from(i.from) };
    return i.wholeMac ? say("quit.whole-mac", x) : i.shape === "workspace" ? say("quit.workspace", x) : say("quit.job", x);
  };
  const items = Object.values(m.items);
  const out = items.filter((i) => i.state === "starting" || i.state === "running").map((i) => say("quit.cancels", { what: what(i) }));
  out.push(...Object.values(m.services).filter((s) => isOpenService(s.state) && s.state !== "closing").map((s) => (s.url ? say("quit.closes-url", { id: s.id, url: s.url }) : say("quit.closes", { id: s.id }))));
  const queued = items.filter((i) => i.state === "waiting" || i.state === "asking").length;
  if (queued) out.push(queued === 1 ? say("quit.holds-one") : say("quit.holds", { n: queued }));
  for (const p of Object.values(m.peers))
    for (const i of p.read?.status.items ?? [])
      if (i.from === me && !isFinal(i.state)) out.push(say("quit.leaves", { id: i.id, mac: p.name }));
  if (m.install.state === "setting-up") out.push(say("quit.setup"));
  return out;
}
