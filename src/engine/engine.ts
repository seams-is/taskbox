// The engine: one Mac's state, changed only by step(). An event fires a declared row (tables.ts); a row may
// fire others by cascade; then every row with a "tick" trigger whose guard passes fires, so automatic moves
// (a start, a timeout, an update waiting for an idle moment) follow at once. The invariants are checked on
// the result, and a step that would break one is refused and logged as a bug. Effects come back as data.
import { checkInvariants } from "./invariants.ts";
import { type Cascade, type Ctx, KEEP, keyOf, nameOf, ROWS, type Row, type RowDim, setState, stateOf, freshNeeds, freshSetup, type Why } from "./tables.ts";
import { SKEW_MS } from "./time.ts";
import { say } from "../copy/copy.ts";
import type { Command, Effect, Event, EventType, Item, ItemState, Model } from "./types.ts";
import { isCommand, isCommandType, isFinal, NEEDS, SENDERS, SETUP_STEPS } from "./types.ts";

// What a refusal or error is, for callers and the app to act on: stable, unlike its words (why), which may be
// rewritten at any time. Never match on why; add a code here instead. Older Macs send none.
export const CODES = ["not-taskbox", "too-big", "not-for-here", "clock", "not-paired", "untrusted-key", "replayed", "still-pairing", "wrong-account", "here-only", "unknown-request", "bad-request", "pairing-busy", "no-approval-key", "needs-person", "busy", "not-shared"] as const;
export type Code = (typeof CODES)[number];
export const isCode = (v: unknown): v is Code => typeof v === "string" && (CODES as readonly string[]).includes(v);

export interface Refusal {
  why: string;
  code?: Code;
  bug: boolean; // a person's request that doesn't apply now is not a bug; a fact that breaks the model is
  late?: true; // a fact about something that had already moved on (a beat after its job ended): expected, not a bug
  from?: string; // the state the event met, as "item j1 running": what a bug line says it was refused from
}
export interface Result {
  model: Model;
  effects: Effect[];
  fired: string[]; // the rows that fired, as "W6(job-1)"
  storedChanged: boolean; // whether what stored() gives changed: the shell saves only then
  refused?: Refusal;
}

export function create(self: Model["self"], version = "0.0.0"): Model {
  return {
    self,
    install: { state: "not-installed", version, setup: freshSetup() },
    admission: { state: "open", generation: 0, since: 0, by: "" },
    items: {},
    services: {},
    warm: {},
    machines: {},
    settings: { offers: { vm: false, host: false, github: false, noSecrets: false }, caps: { macos: 2, linux: 2, host: 1 }, needs: freshNeeds() },
    facts: { vms: [], ramGB: 0, failing: [], network: { selfOnline: true, peers: {} }, sleeps: false },
  };
}

// A deep copy of the model, or any part of it. The model is plain data (objects, arrays, strings, numbers,
// booleans, undefined), so this walk does what structuredClone does, about 5x faster: at 5,000 items 1 ms, not 5.
export function copy<T>(v: T): T {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) {
    const a = new Array(v.length);
    for (let i = 0; i < v.length; i++) a[i] = copy(v[i]);
    return a as T;
  }
  const o: Record<string, unknown> = {};
  for (const k of Object.keys(v)) o[k] = copy((v as Record<string, unknown>)[k]);
  return o as T;
}

// What the shell writes to disk: the stored dimensions only. Facts, reads and everything computed are left out.
// storedView shares the model's own objects, for a save that only serialises it; stored is a copy.
export function storedView(m: Model): Omit<Model, "facts"> {
  const machines = Object.fromEntries(Object.entries(m.machines).map(([k, p]) => [k, { ...p, read: undefined }]));
  const items = Object.fromEntries(Object.entries(m.items).map(([k, i]) => [k, { ...i, progress: undefined }]));
  return { self: m.self, install: m.install, admission: m.admission, items, services: m.services, warm: m.warm, machines, settings: m.settings };
}
export const stored = (m: Model): Omit<Model, "facts"> => copy(storedView(m));

// What stored() keeps of a and b is the same: compared in place, with no copy or JSON. A key that is missing and
// one that is undefined are the same, as in the saved JSON; a peer's read and an item's progress aren't stored.
function sameStored(a: Model, b: Model): boolean {
  return (["self", "install", "admission", "services", "warm", "settings"] as const).every((k) => same(a[k], b[k])) && sameMap(a.items, b.items, "progress") && sameMap(a.machines, b.machines, "read");
}
function sameMap(a: Record<string, object>, b: Record<string, object>, skip: string): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && same(a[k], b[k], skip));
}
function same(a: unknown, b: unknown, skip?: string): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => same(x, (b as unknown[])[i]));
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = (r: Record<string, unknown>) => Object.keys(r).filter((k) => k !== skip && r[k] !== undefined);
  const ka = keys(ra);
  return ka.length === keys(rb).length && ka.every((k) => same(ra[k], rb[k]));
}

class Stop extends Error {
  constructor(
    readonly why: string,
    readonly bug: boolean,
    readonly code?: Code,
    readonly late?: true,
  ) {
    super(why);
  }
}
const whyOf = (w: Why) => (typeof w === "string" ? w : w.why);

// Invariant 11: the engine takes nothing at all while it runs as another user than the box's. A fact, which only
// this machine's own observers report, is never taken from anyone; a command goes through may.
function authorize(m: Model, e: Event, now: number): Refusal | undefined {
  const a = m.install.account;
  if (a && a.uid !== m.self.uid && e.type !== "set-up-again") return { why: say("engine.wrong-account", { name: a.name }), code: "wrong-account", bug: false };
  return isCommand(e) ? may(m, e, now) : undefined;
}

// Who may send what, the one check (invariant 9): SENDERS says owner or trusted. The owner is this machine. A
// trusted machine is a ready one, with its pinned key, signed within 5 min, and it acts only on its own: the tasks
// and services it placed, its own pairing and its own person key. Rows check state only.
function may(m: Model, e: Command, now: number): Refusal | undefined {
  const from = e.by.machine;
  const sender = nameOf(m, from);
  const no = (why: string, code?: Code): Refusal => ({ why, ...(code ? { code } : {}), bug: false });
  if (!isCommandType(e.type)) return { why: say("engine.unknown-request", { sender: from === m.self.id ? say("words.this-mac") : sender, type: String(e.type), me: m.self.name }), code: "unknown-request", bug: true };
  // An id is one sender's: a retry of the same submit is taken, anyone else's is refused, here too.
  const held = e.type === "submit" ? m.items[e.item.id] : undefined;
  const taken = held && (held.from !== from || held.github) ? no(say("item.id-taken", { id: held.id })) : undefined;
  if (from === m.self.id) return taken;
  if (SENDERS[e.type] === "owner") return no(say("engine.here-only", { type: e.type, me: m.self.name }), "here-only");
  const p = m.machines[from];
  if (p?.state !== "ready") return no(say("peer.not-paired", { peer: sender, me: m.self.name }), "not-paired");
  if (e.by.key !== p.key) return no(say("engine.untrusted-key", { mac: sender, me: m.self.name }), "untrusted-key");
  if (m.facts.failing.includes("clock") || Math.abs(now - e.by.at) > SKEW_MS) return no(say("check.clock"), "clock");
  const placed = (x: { from: string } | undefined, words: string) => (x && x.from !== from ? no(words) : undefined);
  switch (e.type) {
    case "submit":
      return taken;
    case "cancel":
    case "end":
      return placed(m.items[e.id], say("item.only-sender", { from: nameOf(m, m.items[e.id]?.from ?? ""), id: e.id, me: m.self.name, type: e.type }));
    case "close":
    case "extend": {
      const sv = m.services[e.id];
      return placed(sv, say(sv?.from === m.self.id ? "service.only-starter" : "service.only-starter-or", { id: e.id, from: nameOf(m, sv?.from ?? ""), me: m.self.name, type: e.type }));
    }
    case "unpair":
      return e.peer === from ? undefined : no(say("pair.only-ends", { me: m.self.name, mac: nameOf(m, e.peer) }));
    case "hand-over":
      return e.peer === from ? undefined : no(say("pair.handover-not-own", { mac: sender, peer: nameOf(m, e.peer) }));
    default:
      return undefined;
  }
}

// Why a person's request doesn't apply now, in their words.
function notNow(m: Model, e: Event, dim: RowDim, key: string, cur: string): string {
  if (e.type === "pause" || (e.type === "pause-now" && cur === "paused")) return say("engine.already-paused", { by: nameOf(m, m.admission.by) });
  if (e.type === "resume") return say("engine.not-paused");
  if (dim === "item") {
    const it = m.items[key];
    if (!it) return say("engine.no-item", { id: key, me: m.self.name });
    return isWhy(key, it);
  }
  if (dim === "service") {
    const sv = m.services[key];
    return sv ? isWhy(key, sv) : say("engine.no-service", { id: key, me: m.self.name });
  }
  const state = cur.replace(":", ", ");
  return dim === "machine" ? say("engine.cant-while-pairing", { type: e.type, mac: nameOf(m, key), state }) : say("engine.cant-while", { type: e.type, state });
}
const isWhy = (id: string, x: { state: string; reason?: string }) => (x.reason ? say("engine.is-why", { id, state: x.state, reason: x.reason }) : say("engine.is", { id, state: x.state }));

// Best class first, then oldest: the order W6 starts them in, with later ones backfilling.
const itemOrder = (a: Item, b: Item) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.queuedAt - b.queuedAt || (a.id < b.id ? -1 : 1);

function instances(m: Model, dim: RowDim): string[] {
  switch (dim) {
    case "item":
      return Object.values(m.items)
        .sort(itemOrder)
        .map((i) => i.id);
    case "service":
      return Object.keys(m.services);
    case "warm":
      return Object.keys(m.warm);
    case "machine":
      return Object.keys(m.machines);
    case "setup":
      return [...SETUP_STEPS];
    case "need":
      return [...NEEDS];
    default:
      return [""];
  }
}

// Rows on items, per round: the items as the round began, by state. An item changes state only through fire,
// which notes it in moved, and no row a round runs adds one (submit and W16 do, as one event's row; B.prune drops
// them as the round's last row). test/engine-random.test.ts proves the rounds fire what stepScanningAll does.
interface Round {
  byState: Map<string, Item[]>;
  moved: Set<string>;
}
function round(m: Model): Round {
  const byState = new Map<string, Item[]>();
  for (const it of Object.values(m.items)) {
    const b = byState.get(it.state);
    if (b) b.push(it);
    else byState.set(it.state, [it]);
  }
  return { byState, moved: new Set() };
}

// Guards checked by the rows a step runs on every instance (all, below): what test/bench.test.ts counts.
export const scan = { checked: 0 };

export function step(m: Model, e: Event, now: number): Result {
  return run(m, e, now, false);
}
// step as it scanned before the per-round indexes: every row on every item, sorted again for each row, and no
// row skipped before its due time. Only for test/engine-random.test.ts, which proves both fire the same rows.
export function stepScanningAll(m: Model, e: Event, now: number): Result {
  return run(m, e, now, true);
}

function run(m: Model, e: Event, now: number, everything: boolean): Result {
  const no = authorize(m, e, now);
  if (no) return refuse(m, no, e);
  // Guards only read, so the model is copied when the first row fires: a tick that moves nothing copies nothing.
  let draft = m;
  const out: Effect[] = [];
  const fired: string[] = [];
  const ctx = (key: string, data?: Cascade): Ctx => ({ m: draft, e, now, key, data, out, go });
  const fire = (r: Row, key: string, data?: Cascade) => {
    if (draft === m) draft = copy(m);
    const c = ctx(key, data);
    const cur = stateOf(draft, r.dim, key);
    const to = r.to === KEEP ? cur : typeof r.to === "function" ? r.to(c) : r.to;
    fired.push(key ? `${r.id}(${key})` : r.id);
    if (r.dim === "item") items?.moved.add(key);
    r.run?.(c);
    setState(draft, r.dim, key, to, now);
  };
  // A cascade must find its declared row, from the state the instance is in, with its guard passing.
  function go(id: string, key: string, data?: Cascade): void {
    const r = ROWS.find((x) => x.id === id && x.on.includes("cascade") && x.from.includes(stateOf(draft, x.dim, key)));
    if (!r) throw new Stop(say("engine.cascade-no-row", { row: id, key }), true);
    const why = r.guard?.(ctx(key, data));
    if (why) throw new Stop(say("engine.cascade-refused", { row: id, key, why: whyOf(why) }), true);
    fire(r, key, data);
  }
  // Every row with this trigger, on every instance, whose guard passes. A row on items walks, in instances()
  // order, only the items in its from states as the round began and those that moved since, each checked again
  // as it comes, just as a walk of every item would find them. A row whose due time (Row.idle) hasn't come, on
  // the model as the step was given it, is skipped.
  let items: Round | undefined;
  const check = (r: Row, key: string): number => {
    scan.checked++;
    if (r.from.includes(stateOf(draft, r.dim, key)) && !r.guard?.(ctx(key))) {
      fire(r, key);
      return 1;
    }
    return 0;
  };
  const walkItems = (r: Row): number => {
    const at = (items ??= round(draft));
    const seen = new Set<string>();
    const todo: Item[] = [];
    const add = (id: string) => {
      const it = draft.items[id];
      if (it && !seen.has(id)) (seen.add(id), todo.push(it));
    };
    for (const s of r.from) for (const it of at.byState.get(s) ?? []) add(it.id);
    for (const id of at.moved) add(id);
    todo.sort(itemOrder);
    let n = 0;
    for (let i = 0; i < todo.length; i++) {
      const moved = at.moved.size;
      n += check(r, todo[i]!.id);
      // What a fire moved, and comes later in the order, is checked too, as the walk of every item would.
      if (at.moved.size > moved) {
        const after: Item[] = [];
        for (const id of at.moved) {
          const it = draft.items[id];
          if (it && !seen.has(id) && itemOrder(it, todo[i]!) > 0) (seen.add(id), after.push(it));
        }
        if (after.length) todo.push(...[...todo.splice(i + 1), ...after].sort(itemOrder));
      }
    }
    return n;
  };
  const all = (t: EventType): number => {
    let n = 0;
    items = undefined;
    for (const r of ROWS.filter((x) => x.on.includes(t))) {
      if (!everything && r.idle && draft === m && now <= r.idle(m)) continue;
      if (r.dim === "item" && !everything) n += walkItems(r);
      else for (const key of instances(draft, r.dim)) n += check(r, key);
    }
    return n;
  };
  try {
    // A start and a wake act on every instance their rows declare; any other event names one.
    if (e.type === "agent-started" || e.type === "woke") all(e.type);
    else if (e.type !== "tick") one(draft, e, ctx, fire);
    let rounds = 0;
    while (all("tick") > 0) if (++rounds > 20) throw new Stop(say("engine.unsettled"), true);
  } catch (x) {
    if (x instanceof Stop) return refuse(m, { why: x.why, bug: x.bug, ...(x.code ? { code: x.code } : {}), ...(x.late ? { late: x.late } : {}) }, e);
    throw x;
  }
  const broken = checkInvariants(draft, { prev: m, now, event: e, effects: out });
  if (broken.length) return refuse(m, { why: say("engine.would-break", { broken: broken.map((b) => say("engine.invariant", { n: b.n, text: b.text })).join("; ") }), bug: true }, e);
  return { model: draft, effects: out, fired, storedChanged: fired.length > 0 && !sameStored(draft, m) };
}

// An event that names one instance: the first declared row from its state whose guard passes.
function one(m: Model, e: Event, ctx: (key: string) => Ctx, fire: (r: Row, key: string) => void): void {
  const rows = ROWS.filter((r) => r.on.includes(e.type));
  const dim = rows[0]?.dim;
  if (!dim) throw new Stop(say("engine.no-row", { type: e.type }), true);
  const key = keyOf(dim, e);
  if (key === undefined) throw new Stop(say("engine.names-none", { type: e.type, dim }), true);
  const cur = stateOf(m, dim, key);
  const from = rows.filter((r) => r.from.includes(cur));
  if (!from.length) {
    if (isCommand(e)) throw new Stop(notNow(m, e, dim, key, cur), false);
    // A fact about a job, service, warm VM, machine or connect that has moved on since (a beat after its job
    // ended, an answer from a Mac unpaired meanwhile) is a race the shell can't help: late, not a bug.
    const late = dim === "machine" || dim === "need" || (dim === "warm" && cur === "none") || (dim === "item" && (cur === "ending" || isFinal(cur as ItemState))) || (dim === "service" && cur !== "none" && cur !== "starting" && cur !== "live");
    throw new Stop(late ? say("engine.late", { type: e.type, what: `${dim} ${key}`, state: cur }) : say("engine.no-row", { type: e.type }), !late, undefined, late || undefined);
  }
  let first: Why | undefined;
  for (const r of from) {
    const why = r.guard?.(ctx(key));
    if (!why) return fire(r, key);
    first ??= why;
  }
  const late = typeof first === "object" && first.late;
  throw new Stop(whyOf(first!), !isCommand(e) && !late, typeof first === "string" ? undefined : first!.code, late || undefined);
}

// Where the event met the model: the state of the one thing it names, as "item j1 running".
function fromOf(m: Model, e: Event): string | undefined {
  const dim = ROWS.find((r) => r.on.includes(e.type))?.dim;
  const key = dim && keyOf(dim, e);
  if (!dim || key === undefined) return undefined;
  return `${dim}${key ? ` ${key}` : ""} ${stateOf(m, dim, key)}`;
}

function refuse(m: Model, r: Refusal, e: Event): Result {
  r = { ...r, from: fromOf(m, e) };
  return { model: m, effects: [{ do: r.bug ? "log-bug" : "log", text: say("engine.refused", { why: r.why }) }], fired: [], storedChanged: false, refused: r };
}
