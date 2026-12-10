// The invariants (listed in docs/state-machine.md), as checks. The engine runs them on every step's result and
// refuses a step that would break one; the tests also try to break each. Invariant 8 is about the tables
// themselves, so it is checked once, here, when the module loads.
import { load } from "./computed.ts";
import { awakeSince, reach } from "./observed.ts";
import { filesKeptMs, oldestFirst, ROWS } from "./tables.ts";
import { CONNECT_MS, KEPT_MAX, KEPT_MS, MACOS_VM_LIMIT, MEMORY_SPARE_GB, SERVICE_CHECK_MS, SERVICE_MAX_MS } from "./time.ts";
import type { Effect, Event, Item, Model, Service } from "./types.ts";
import { ACTIVE, ADMISSION, CONNECTING, EFFECTS, INSTALL, isCommand, isFinal, isOpenService, ITEM, NEED_STATES, PAIRING, SERVICE, SETUP_AFTER, SETUP_STEPS } from "./types.ts";
import { peerHeadline, status } from "./view.ts";

interface StepContext {
  prev: Model;
  now: number;
  event: Event;
  effects: Effect[];
}
interface Broken {
  n: number;
  text: string;
}

const STORED = ["self", "install", "admission", "items", "services", "warm", "peers", "settings", "facts"];
const started = (prev: Model, next: Model): Item[] =>
  Object.values(next.items).filter((i) => (i.state === "starting" || i.state === "running") && !["starting", "running", "ending"].includes(prev.items[i.id]?.state ?? "none"));
const newWarm = (prev: Model, next: Model) => Object.keys(next.warm).filter((v) => !prev.warm[v]);
const newServices = (prev: Model, next: Model): Service[] => Object.values(next.services).filter((s) => !prev.services[s.id]);
const openServices = (m: Model) => Object.values(m.services).filter((s) => isOpenService(s.state));
// W6 starts and new warm VMs take room. A warm VM GitHub hands a job (W16) already held its room.
const tookRoom = (prev: Model, next: Model) =>
  Object.values(next.items).some((i) => i.state === "starting" && prev.items[i.id]?.state !== "starting") || newWarm(prev, next).length > 0 || newServices(prev, next).length > 0;

type Check = (m: Model, c: StepContext) => string | undefined;
export const INVARIANTS: { n: number; name: string; check: Check }[] = [
  {
    n: 1, name: "One writer per fact",
    check: (m) => {
      const extra = Object.keys(m).filter((k) => !STORED.includes(k));
      if (extra.length) return `computed state stored: ${extra.join(", ")}`;
      const other = [...Object.values(m.items), ...Object.values(m.services)].find((i) => i.holder !== m.self.name);
      return other ? `${other.id} is held by ${other.holder}, not this Mac` : m.peers[m.self.name] ? "this Mac is listed as its own peer" : undefined;
    },
  },
  {
    // An item or service leaves the model only through B.prune: finished, and past its 30 days or (an item) among
    // the oldest beyond the 5,000 kept. So an id is never forgotten while a signed retry of it could still come.
    n: 2, name: "An item runs at most once",
    check: (m, c) => {
      let oldestKept: Item | undefined | null = null;
      const overCap = (p: Item) => {
        if (oldestKept === null) {
          const kept = Object.values(m.items).filter((i) => isFinal(i.state));
          oldestKept = kept.length >= KEPT_MAX ? kept.reduce((a, i) => (oldestFirst(i, a) < 0 ? i : a)) : undefined;
        }
        return !!oldestKept && oldestFirst(p, oldestKept) < 0;
      };
      for (const p of Object.values(c.prev.items)) {
        const i = m.items[p.id];
        if (!i && !isFinal(p.state)) return `${p.id} vanished while ${p.state}`;
        if (!i && c.now - p.since <= KEPT_MS && !overCap(p)) return `${p.id} vanished before its 30 days, with fewer than ${KEPT_MAX} newer kept`;
        if (!i) continue;
        if (isFinal(p.state) && (i.state !== p.state || i.reason !== p.reason)) return `${p.id} left ${p.state}`;
        if (p.ran && !i.ran) return `${p.id} forgot it ran`;
      }
      const again = Object.values(m.items).find((i) => i.ran && ["asking", "waiting", "starting"].includes(i.state));
      if (again) return `${again.id} ran and would start again`;
      // A service ends once: closed or failed stays so, and it never comes back.
      for (const p of Object.values(c.prev.services)) {
        const s = m.services[p.id];
        if (!s && (isOpenService(p.state) || c.now - p.since <= KEPT_MS)) return `${p.id} vanished before its 30 days`;
        if (!s) continue;
        if (!isOpenService(p.state) && (s.state !== p.state || s.reason !== p.reason)) return `${p.id} left ${p.state}`;
      }
      return undefined;
    },
  },
  {
    n: 3, name: "A paused box admits nothing new",
    check: (m, c) => (m.admission.state === "paused" && (started(c.prev, m).length || newWarm(c.prev, m).length || newServices(c.prev, m).length) ? "work started while paused" : undefined),
  },
  {
    n: 4, name: "Only Installed admits",
    check: (m, c) => {
      if ((started(c.prev, m).length || newWarm(c.prev, m).length || newServices(c.prev, m).length) && (m.install.state !== "installed" || m.facts.session !== "logged-in"))
        return `work started while ${m.install.state}`;
      const open = [...Object.values(m.items).filter((i) => !isFinal(i.state)), ...openServices(m)];
      if ((m.install.state === "not-installed" || m.install.state === "setting-up") && open.length) return `${open.length} open items while ${m.install.state}`;
      if (m.install.state === "removing" && open.some((i) => i.state !== "ending" && i.state !== "closing")) return "removing with items not yet ended";
      return undefined;
    },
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
      const noLease = [...Object.values(m.items).filter((i) => ["asking", "starting", "running", "ending"].includes(i.state)), ...openServices(m)].find((i) => i.lease === undefined);
      if (noLease) return `${noLease.id} is ${noLease.state} with no lease`;
      if (c.event.type === "service-lost") {
        const s = m.services[c.event.id];
        if (s && (s.ending?.to ?? s.state) !== "failed") return `${s.id} was lost but isn't failing`;
      }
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
  {
    n: 15, name: "A service never outlives its lifetime",
    check: (m, c) => {
      for (const s of openServices(m)) {
        if (s.state !== "closing" && c.now >= s.until) return `${s.id} is ${s.state} past its time`;
        if (s.until - c.now > SERVICE_MAX_MS) return `${s.id} would live more than 24 h from now`;
      }
      return undefined;
    },
  },
  {
    n: 16, name: "A tokened service is never on a no-secrets box",
    check: (m) => {
      const bad = openServices(m).find((s) => s.token && s.state !== "closing" && (s.noSecrets || m.settings.offers.noSecrets));
      return bad ? `${bad.id} holds a tunnel token on a no-secrets box` : undefined;
    },
  },
  {
    // Time the Mac slept isn't counted: no check could reach it then (SV.woke).
    n: 17, name: "Live needs a passing check",
    check: (m, c) => {
      const bad = Object.values(m.services).find((s) => s.state === "live" && (!s.url || s.checkedAt === undefined || awakeSince(m.facts, s.checkedAt, c.now) > SERVICE_CHECK_MS));
      return bad ? `${bad.id} is live with no passing check in the last 2 min it was awake` : undefined;
    },
  },
  {
    // What every Mac is told of a private job: that it runs, its size, who sent it, how far it has got. Never
    // its step names, its text, or a reason in its executor's own words.
    n: 18, name: "A private job shows no content",
    check: (m, c) => {
      const lost = Object.values(c.prev.items).find((i) => i.private && m.items[i.id] && !m.items[i.id]!.private);
      if (lost) return `${lost.id} stopped being private`;
      const shown = status(m, c.now, false).items.find((i) => i.private && (i.step !== undefined || i.text !== undefined));
      if (shown) return `${shown.id} is private but its status names its step or text`;
      const e = c.event;
      const it = e.type === "item-start-failed" ? m.items[e.id] : undefined;
      return it?.private && e.type === "item-start-failed" && e.why && e.why !== e.reason && it.ending?.reason === e.why ? `${it.id} is private but its reason is its executor's words` : undefined;
    },
  },
  {
    // Each deadline runs on time the Mac was awake: a wake moves every lease still running on by the sleep, so
    // nothing times out for it. Work that really died fails at once with its true reason (item-lost).
    n: 19, name: "Nothing times out for time the Mac slept",
    check: (m, c) => {
      const e = c.event;
      if (e.type !== "woke") return undefined;
      const short = (p: Item | Service, n?: Item | Service) => p.lease !== undefined && n?.state === p.state && (n.lease ?? 0) < p.lease + e.slept;
      const bad = Object.values(c.prev.items).find((p) => short(p, m.items[p.id])) ?? Object.values(c.prev.services).find((p) => short(p, m.services[p.id]));
      return bad ? `${bad.id} is ${bad.state} and its lease didn't move on by the sleep` : undefined;
    },
  },
  {
    // What a Mac keeps of finished work: records 30 days and at most 5,000 finished jobs, folders 7 days (a private
    // job's 24 h); each folder that goes is one the shell is told to delete.
    n: 20, name: "Finished work is kept for its time, and no longer",
    check: (m, c) => {
      const done = Object.values(m.items).filter((i) => isFinal(i.state));
      if (done.length > KEPT_MAX) return `${done.length} finished jobs kept, over ${KEPT_MAX}`;
      const old = [...done, ...Object.values(m.services).filter((s) => !isOpenService(s.state))].find((i) => c.now - i.since > KEPT_MS);
      if (old) return `${old.id} is kept past its 30 days`;
      const files = done.find((i) => !i.filesGone && c.now - i.since > filesKeptMs(i));
      if (files) return `${files.id}'s folder is kept past its time`;
      const told = new Set(c.effects.flatMap((e) => (e.do === "remove-folder" ? [e.id] : [])));
      const gone = [...Object.values(c.prev.items), ...Object.values(c.prev.services)].find((p) => {
        if ((p as Item).filesGone || told.has(p.id)) return false;
        const next = m.items[p.id] ?? m.services[p.id];
        return !next || (next as Item).filesGone;
      });
      return gone ? `${gone.id}'s folder went from the model, but the shell wasn't told to delete it` : undefined;
    },
  },
  {
    // Setup goes in order (SETUP_AFTER): a step that has started comes after steps that have all started too. A
    // step only starts once those before it are done or skipped (row SU); none goes back to pending but by a fresh setup.
    n: 21, name: "Setup goes in order",
    check: (m) => {
      if (m.install.state !== "setting-up") return undefined;
      const s = m.install.setup;
      for (const step of SETUP_STEPS) {
        const early = s[step].state !== "pending" && SETUP_AFTER[step].find((b) => s[b].state === "pending");
        if (early) return `${step} is ${s[step].state} before ${early} started`;
      }
      return undefined;
    },
  },
  {
    // Whole-Mac work is for a separate account the person chose here, never the one taskbox runs as; and whole-Mac
    // work is taken only once there is one.
    n: 22, name: "Whole-Mac work is never in taskbox's own account",
    check: (m, c) => {
      const w = m.settings.wholeMac;
      if (w && (w.uid === m.self.uid || w.uid === m.install.account?.uid)) return `whole-Mac work is for ${w.name}, the account taskbox runs as`;
      const took = Object.values(m.items).find((i) => i.wholeMac && !c.prev.items[i.id]);
      return took && !w ? `${took.id} is whole-Mac work, taken with no account for it` : undefined;
    },
  },
  {
    // GitHub's page to make an App opens only when a person here asked (C1), and a connect under way is GitHub's,
    // with its attempt and a lease no longer than the browser's time; Tart's need never connects.
    n: 23, name: "GitHub is connected only when a person here asks",
    check: (m, c) => {
      if (CONNECTING.includes(m.settings.needs.tools.state)) return `Tart's need is ${m.settings.needs.tools.state}`;
      const g = m.settings.needs.github;
      const on = CONNECTING.includes(g.state);
      if (on !== (g.attempt !== undefined && g.until !== undefined)) return `GitHub's need is ${g.state} ${on ? "without" : "with"} a connect under way`;
      if (on && g.until! > c.now + CONNECT_MS) return "the connect's lease reaches past the browser's time";
      const e = c.event;
      const asked = e.type === "connect-github" && isCommand(e) && e.by.mac === m.self.name;
      if (c.effects.some((x) => x.do === "connect-github") && !asked) return "GitHub's page opened with no one here asking";
      if (g.state === "waiting-for-browser" && g.attempt !== c.prev.settings.needs.github.attempt && !asked) return "a connect started with no one here asking";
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
    install: INSTALL,
    admission: ADMISSION,
    item: ITEM,
    service: SERVICE,
    pairing: PAIRING,
    need: NEED_STATES,
  };
  const out: string[] = [];
  for (const r of ROWS) {
    const known = states[r.dim];
    if (known) for (const f of r.from) if (f !== "none" && !known.includes(f)) out.push(`${r.id} leaves unknown state ${f}`);
  }
  for (const [dim, list] of Object.entries(states))
    for (const s of list) {
      if (dim === "item" && isFinal(s as Item["state"])) continue;
      if (dim === "service" && !isOpenService(s as Service["state"])) continue;
      const leaves = ROWS.some((r) => r.dim === dim && r.from.includes(s) && r.to !== s && r.to !== "=" && r.on.some((t) => t !== "cascade"));
      if (!leaves) out.push(`${dim} ${s} can't be left by an action or by itself`);
    }
  return out;
}
const TABLE_PROBLEMS = checkTables();
