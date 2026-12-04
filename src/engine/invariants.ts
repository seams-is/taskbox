// The 14 invariants (state-machine.md section 5), as checks. The engine runs them on every step's result and
// refuses a step that would break one; the tests also try to break each. Invariant 8 is about the tables
// themselves, so it is checked once, here, when the module loads.
import { load } from "./computed.ts";
import { reach } from "./observed.ts";
import { ROWS } from "./tables.ts";
import { MACOS_VM_LIMIT, MEMORY_SPARE_GB } from "./time.ts";
import type { Effect, Event, Item, Model } from "./types.ts";
import { ACTIVE, ADMISSION, EFFECTS, INSTALL, isCommand, isFinal, ITEM, PAIRING, UPDATE_PHASES } from "./types.ts";
import { peerHeadline } from "./view.ts";

export interface StepContext {
  prev: Model;
  now: number;
  event: Event;
  effects: Effect[];
}
export interface Broken {
  n: number;
  text: string;
}

const STORED = ["self", "install", "admission", "items", "warm", "peers", "settings", "facts"];
const started = (prev: Model, next: Model): Item[] =>
  Object.values(next.items).filter((i) => (i.state === "starting" || i.state === "running") && !["starting", "running", "ending"].includes(prev.items[i.id]?.state ?? "none"));
const newWarm = (prev: Model, next: Model) => Object.keys(next.warm).filter((v) => !prev.warm[v]);
// W6 starts and new warm VMs take room. A warm VM GitHub hands a job (W16) already held its room.
const tookRoom = (prev: Model, next: Model) => Object.values(next.items).some((i) => i.state === "starting" && prev.items[i.id]?.state !== "starting") || newWarm(prev, next).length > 0;

type Check = (m: Model, c: StepContext) => string | undefined;
export const INVARIANTS: { n: number; name: string; check: Check }[] = [
  {
    n: 1, name: "One writer per fact",
    check: (m) => {
      const extra = Object.keys(m).filter((k) => !STORED.includes(k));
      if (extra.length) return `computed state stored: ${extra.join(", ")}`;
      const other = Object.values(m.items).find((i) => i.holder !== m.self.name);
      return other ? `${other.id} is held by ${other.holder}, not this Mac` : m.peers[m.self.name] ? "this Mac is listed as its own peer" : undefined;
    },
  },
  {
    n: 2, name: "An item runs at most once",
    check: (m, c) => {
      for (const p of Object.values(c.prev.items)) {
        const i = m.items[p.id];
        if (!i) return `${p.id} vanished`;
        if (isFinal(p.state) && (i.state !== p.state || i.reason !== p.reason)) return `${p.id} left ${p.state}`;
        if (p.ran && !i.ran) return `${p.id} forgot it ran`;
      }
      const again = Object.values(m.items).find((i) => i.ran && ["asking", "waiting", "starting"].includes(i.state));
      return again ? `${again.id} ran and would start again` : undefined;
    },
  },
  {
    n: 3, name: "A paused box admits nothing new",
    check: (m, c) => (m.admission.state === "paused" && (started(c.prev, m).length || newWarm(c.prev, m).length) ? "work started while paused" : undefined),
  },
  {
    n: 4, name: "Only Installed admits",
    check: (m, c) => {
      if ((started(c.prev, m).length || newWarm(c.prev, m).length) && (m.install.state !== "installed" || m.facts.session !== "logged-in")) return `work started while ${m.install.state}`;
      const open = Object.values(m.items).filter((i) => !isFinal(i.state));
      if ((m.install.state === "not-installed" || m.install.state === "setting-up") && open.length) return `${open.length} open items while ${m.install.state}`;
      if (m.install.state === "removing" && open.some((i) => i.state !== "ending")) return "removing with items not yet ended";
      return undefined;
    },
  },
  {
    n: 5, name: "Updating waits for work",
    check: (m) => (m.install.state === "updating" && m.install.updating?.phase !== "waiting-for-work" && Object.values(m.items).some((i) => ACTIVE.includes(i.state)) ? "the app is being replaced under running work" : undefined),
  },
  {
    n: 6, name: "Capacity is never exceeded",
    check: (m, c) => {
      const l = load(m);
      const ours = Object.values(m.items).filter((i) => ACTIVE.includes(i.state));
      if (l.wholeMac && ours.length + Object.keys(m.warm).length > 1) return "whole-Mac work isn't alone";
      if (l.perKind.macos > MACOS_VM_LIMIT) return `${l.perKind.macos} macOS VMs`;
      for (const k of ["macos", "linux", "host"] as const) if (l.perKind[k] > m.settings.caps[k]) return `${k} over its cap`;
      // A start must have fitted with everything else that runs, outside VMs included.
      if (tookRoom(c.prev, m) && (l.macosVms > MACOS_VM_LIMIT || l.memoryGB + MEMORY_SPARE_GB > m.facts.ramGB)) return "a start went over the room there was";
      return undefined;
    },
  },
  {
    n: 7, name: "Silence is never success",
    check: (m, c) => {
      const noLease = Object.values(m.items).find((i) => ["asking", "starting", "running", "ending"].includes(i.state) && i.lease === undefined);
      if (noLease) return `${noLease.id} is ${noLease.state} with no lease`;
      const done = Object.values(m.items).find((i) => i.state === "done" && c.prev.items[i.id]?.state !== "done" && c.prev.items[i.id]?.ending?.to !== "done");
      if (done) return `${done.id} became Done without running to its end`;
      // A VM, runner or process that ended by itself is lost: it ends Failed, never Done or still Running.
      if (c.event.type === "item-lost") {
        const i = m.items[c.event.id];
        if (i && !(i.state === "ending" && i.ending?.to === "failed") && !(i.state === "failed" && i.reason?.startsWith("lost: "))) return `${i.id} was lost but isn't failing`;
      }
      const lostDone = Object.values(m.items).find((i) => (i.ending?.reason ?? i.reason ?? "").startsWith("lost: ") && (i.ending?.to ?? i.state) === "done");
      return lostDone ? `${lostDone.id} was lost but heads for Done` : undefined;
    },
  },
  { n: 8, name: "No state needs the terminal or sudo to leave", check: () => TABLE_PROBLEMS[0] },
  {
    n: 9, name: "Every change is signed",
    check: (m, c) => {
      const e = c.event;
      if (!isCommand(e) || e.by.mac === m.self.name || JSON.stringify(m) === JSON.stringify(c.prev)) return undefined;
      const p = c.prev.peers[e.by.mac];
      return p?.pairing === "paired" && p.key === e.by.key ? undefined : `a change from ${e.by.mac}, which isn't paired with that key`;
    },
  },
  {
    n: 10, name: "No secrets holds at both ends",
    check: (m, c) => {
      const bad = Object.values(m.items).find((i) => !c.prev.items[i.id] && i.secrets && (i.noSecrets || m.settings.offers.noSecrets));
      return bad ? `${bad.id} carries secrets into a no-secrets box or item` : undefined;
    },
  },
  {
    n: 11, name: "One account per box",
    check: (m, c) => {
      const a = c.prev.install.account;
      return a && a.uid !== m.self.uid && c.event.type !== "set-up-again" && JSON.stringify(m) !== JSON.stringify(c.prev) ? "a change while running as another account" : undefined;
    },
  },
  {
    n: 12, name: "taskbox changes no macOS settings",
    check: (_m, c) => c.effects.find((e) => !EFFECTS.includes(e.do))?.do,
  },
  {
    n: 13, name: "There is always an app that starts",
    check: (m, c) => {
      const u = m.install.updating;
      if (m.install.state === "updating" && (!u || !u.from)) return "updating with no previous copy to go back to";
      const prune = c.effects.some((e) => e.do === "prune-copies");
      return prune && !(c.prev.install.updating?.phase === "proving" && m.install.state === "installed") ? "the kept copy pruned before the new one proved itself" : undefined;
    },
  },
  {
    n: 14, name: "Every state is visible on every paired Mac",
    check: (m, c) => {
      for (const p of Object.values(m.peers)) {
        if (p.pairing !== "paired") continue;
        const r = reach(p, m.facts, c.now);
        const h = peerHeadline(p, m.facts, c.now);
        if (!h) return `${p.name} has no headline`;
        if (r === "stale" && h.asOf === undefined) return `${p.name} is stale but shown without its age`;
      }
      return undefined;
    },
  },
];

export function checkInvariants(m: Model, c: StepContext): Broken[] {
  return INVARIANTS.flatMap((i) => {
    const t = i.check(m, c);
    return t ? [{ n: i.n, text: t }] : [];
  });
}

// Invariant 8 over the tables: every stored state can be left by a person's one action or by itself, except the
// final item states, which are records. And every row names states its dimension has.
export function checkTables(): string[] {
  const states: Record<string, readonly string[]> = {
    install: [...INSTALL.filter((s) => s !== "updating"), ...UPDATE_PHASES.map((p) => `updating:${p}`)],
    admission: ADMISSION,
    item: ITEM,
    pairing: PAIRING,
  };
  const out: string[] = [];
  for (const r of ROWS) {
    const known = states[r.dim];
    if (known) for (const f of r.from) if (f !== "none" && !known.includes(f)) out.push(`${r.id} leaves unknown state ${f}`);
  }
  for (const [dim, list] of Object.entries(states))
    for (const s of list) {
      if (dim === "item" && isFinal(s as Item["state"])) continue;
      const leaves = ROWS.some((r) => r.dim === dim && r.from.includes(s) && r.to !== s && r.to !== "=" && r.on.some((t) => t !== "cascade"));
      if (!leaves) out.push(`${dim} ${s} can't be left by an action or by itself`);
    }
  return out;
}
const TABLE_PROBLEMS = checkTables();
