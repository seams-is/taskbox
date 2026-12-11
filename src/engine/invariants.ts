// The invariants (listed in docs/state-machine.md), as checks. The engine runs them on every step's result and
// refuses a step that would break one; the tests also try to break each. Invariant 8 is about the tables
// themselves, so it is checked once, here, when the module loads.
import { say } from "../copy/copy.ts";
import { load } from "./computed.ts";
import { reach } from "./observed.ts";
import { filesKeptMs, oldestFirst, ROWS } from "./tables.ts";
import { CONNECT_MS, KEPT_MAX, KEPT_MS, MACOS_VM_LIMIT, MEMORY_SPARE_GB, SERVICE_MAX_MS } from "./time.ts";
import type { Effect, Event, Item, Model, Service } from "./types.ts";
import { ACTIVE, ADMISSION, BUCKET, CONNECTING, STORAGE, EFFECTS, INSTALL, isCommand, isFinal, isOpenService, ITEM, NEED_STATES, PAIRING, SERVICE, SETUP_AFTER, SETUP_STEPS } from "./types.ts";
import { peerHeadline, status } from "./view.ts";

interface StepContext {
  prev: Model;
  now: number;
  event: Event;
  effects: Effect[];
  loading?: boolean; // a saved state is being read: see checkLoaded
}
interface Broken {
  n: number;
  text: string;
}

const STORED = ["self", "install", "admission", "items", "services", "warm", "peers", "settings", "storage", "facts"];
const started = (prev: Model, next: Model): Item[] =>
  Object.values(next.items).filter((i) => (i.state === "starting" || i.state === "running") && !["starting", "running", "ending"].includes(prev.items[i.id]?.state ?? "none"));
const newWarm = (prev: Model, next: Model) => Object.keys(next.warm).filter((v) => !prev.warm[v]);
const newServices = (prev: Model, next: Model): Service[] => Object.values(next.services).filter((s) => !prev.services[s.id]);
const openServices = (m: Model) => Object.values(m.services).filter((s) => isOpenService(s.state));
// W6 starts and new warm VMs take room. A warm VM GitHub hands a job (W16) already held its room.
const tookRoom = (prev: Model, next: Model) =>
  Object.values(next.items).some((i) => i.state === "starting" && prev.items[i.id]?.state !== "starting") || newWarm(prev, next).length > 0 || newServices(prev, next).length > 0;

type Check = (m: Model, c: StepContext) => string | undefined;
// timed: it can fail only because time passed (a record grew old, a lease ran out), which a tick row puts right
// in the very next step. A state read from disk isn't judged by these (checkLoaded).
export const INVARIANTS: { n: number; name: string; timed?: true; check: Check }[] = [
  {
    n: 1, name: "One writer per fact",
    check: (m) => {
      const extra = Object.keys(m).filter((k) => !STORED.includes(k));
      if (extra.length) return say("invariant.computed-stored", { keys: extra.join(", ") });
      const other = [...Object.values(m.items), ...Object.values(m.services)].find((i) => i.holder !== m.self.name);
      return other ? say("invariant.held-elsewhere", { id: other.id, holder: other.holder }) : m.peers[m.self.name] ? say("invariant.self-paired") : undefined;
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
        if (!i && !isFinal(p.state)) return say("invariant.vanished", { id: p.id, state: p.state });
        if (!i && c.now - p.since <= KEPT_MS && !overCap(p)) return say("invariant.vanished-early", { id: p.id, max: KEPT_MAX });
        if (!i) continue;
        if (isFinal(p.state) && (i.state !== p.state || i.reason !== p.reason)) return say("invariant.left-final", { id: p.id, state: p.state });
        if (p.ran && !i.ran) return say("invariant.forgot-ran", { id: p.id });
      }
      const again = Object.values(m.items).find((i) => i.ran && ["asking", "waiting", "starting"].includes(i.state));
      if (again) return say("invariant.runs-again", { id: again.id });
      // A service ends once: closed or failed stays so, and it never comes back.
      for (const p of Object.values(c.prev.services)) {
        const s = m.services[p.id];
        if (!s && (isOpenService(p.state) || c.now - p.since <= KEPT_MS)) return say("invariant.vanished-service", { id: p.id });
        if (!s) continue;
        if (!isOpenService(p.state) && (s.state !== p.state || s.reason !== p.reason)) return say("invariant.left-final", { id: p.id, state: p.state });
      }
      return undefined;
    },
  },
  {
    n: 3, name: "A paused Mac admits nothing new",
    check: (m, c) => (m.admission.state === "paused" && (started(c.prev, m).length || newWarm(c.prev, m).length || newServices(c.prev, m).length) ? say("invariant.started-paused") : undefined),
  },
  {
    n: 4, name: "Only Installed admits",
    check: (m, c) => {
      if ((started(c.prev, m).length || newWarm(c.prev, m).length || newServices(c.prev, m).length) && m.install.state !== "installed")
        return say("invariant.started-while", { state: m.install.state });
      const open = [...Object.values(m.items).filter((i) => !isFinal(i.state)), ...openServices(m)];
      if ((m.install.state === "not-installed" || m.install.state === "setting-up") && open.length) return say("invariant.open-while", { n: open.length, state: m.install.state });
      if (m.install.state === "removing" && open.some((i) => i.state !== "ending" && i.state !== "closing")) return say("invariant.removing-open");
      return undefined;
    },
  },
  {
    n: 6, name: "Capacity is never exceeded",
    check: (m, c) => {
      const l = load(m);
      const ours = Object.values(m.items).filter((i) => ACTIVE.includes(i.state));
      if (l.wholeMac && ours.length + Object.keys(m.warm).length > 1) return say("invariant.whole-mac-not-alone");
      if (l.perKind.macos > MACOS_VM_LIMIT) return say("invariant.macos-vms", { n: l.perKind.macos });
      for (const k of ["macos", "linux", "host"] as const) if (l.perKind[k] > m.settings.caps[k]) return say("invariant.over-cap", { kind: k });
      // A start must have fitted with everything else that runs, outside VMs included.
      if (tookRoom(c.prev, m) && (l.macosVms > MACOS_VM_LIMIT || l.memoryGB + MEMORY_SPARE_GB > m.facts.ramGB)) return say("invariant.over-room");
      return undefined;
    },
  },
  {
    n: 7, name: "Silence is never success",
    check: (m, c) => {
      const noLease = [...Object.values(m.items).filter((i) => ["asking", "starting", "running", "ending"].includes(i.state)), ...openServices(m)].find((i) => i.lease === undefined);
      if (noLease) return say("invariant.no-lease", { id: noLease.id, state: noLease.state });
      if (c.event.type === "service-lost") {
        const s = m.services[c.event.id];
        if (s && (s.ending?.to ?? s.state) !== "failed") return say("invariant.lost-not-failing", { id: s.id });
      }
      const done = Object.values(m.items).find((i) => i.state === "done" && c.prev.items[i.id]?.state !== "done" && c.prev.items[i.id]?.ending?.to !== "done");
      if (done) return say("invariant.done-unrun", { id: done.id });
      // A VM, runner or process that ended by itself is lost: it ends Failed, never Done or still Running.
      if (c.event.type === "item-lost") {
        const i = m.items[c.event.id];
        if (i && !(i.state === "ending" && i.ending?.to === "failed") && !(i.state === "failed" && i.reason?.startsWith("lost: "))) return say("invariant.lost-not-failing", { id: i.id });
      }
      const lostDone = Object.values(m.items).find((i) => (i.ending?.reason ?? i.reason ?? "").startsWith("lost: ") && (i.ending?.to ?? i.state) === "done");
      return lostDone ? say("invariant.lost-done", { id: lostDone.id }) : undefined;
    },
  },
  { n: 8, name: "No state needs the terminal or an admin command to leave", check: () => TABLE_PROBLEMS[0] },
  {
    n: 9, name: "Every change is signed",
    check: (m, c) => {
      const e = c.event;
      if (!isCommand(e) || e.by.mac === m.self.name || JSON.stringify(m) === JSON.stringify(c.prev)) return undefined;
      const p = c.prev.peers[e.by.mac];
      return p?.pairing === "paired" && p.key === e.by.key ? undefined : say("invariant.unsigned", { mac: e.by.mac });
    },
  },
  {
    n: 10, name: "No secrets holds at both ends",
    check: (m, c) => {
      const bad = Object.values(m.items).find((i) => !c.prev.items[i.id] && i.secrets && (i.noSecrets || m.settings.offers.noSecrets));
      return bad ? say("invariant.secrets", { id: bad.id }) : undefined;
    },
  },
  {
    n: 11, name: "One account per Mac",
    check: (m, c) => {
      const a = c.prev.install.account;
      return a && a.uid !== m.self.uid && c.event.type !== "set-up-again" && JSON.stringify(m) !== JSON.stringify(c.prev) ? say("invariant.other-account") : undefined;
    },
  },
  {
    n: 12, name: "taskbox changes no macOS settings",
    check: (_m, c) => c.effects.find((e) => !EFFECTS.includes(e.do))?.do,
  },
  {
    n: 14, name: "Every state is visible on every paired Mac", timed: true,
    check: (m, c) => {
      for (const p of Object.values(m.peers)) {
        if (p.pairing !== "paired") continue;
        const r = reach(p, m.facts, c.now);
        const h = peerHeadline(p, m.facts, c.now);
        if (!h) return say("invariant.no-headline", { mac: p.name });
        if (r === "stale" && h.asOf === undefined) return say("invariant.stale-no-age", { mac: p.name });
      }
      return undefined;
    },
  },
  {
    n: 15, name: "A service never outlives its lifetime", timed: true,
    check: (m, c) => {
      for (const s of openServices(m)) {
        if (s.state !== "closing" && c.now >= s.until) return say("invariant.past-time", { id: s.id, state: s.state });
        // Judged when its time is set or moved, never after: a clock set back later mustn't refuse every step.
        if (s.until !== c.prev.services[s.id]?.until && s.until - c.now > SERVICE_MAX_MS) return say("invariant.over-24h", { id: s.id });
      }
      return undefined;
    },
  },
  {
    n: 16, name: "A tokened service is never on a no-secrets Mac",
    check: (m) => {
      const bad = openServices(m).find((s) => s.token && s.state !== "closing" && (s.noSecrets || m.settings.offers.noSecrets));
      return bad ? say("invariant.token-no-secrets", { id: bad.id }) : undefined;
    },
  },
  {
    // Judged by its lease: a passing check sets it SERVICE_CHECK_MS on, and so does one that couldn't leave this Mac
    // (SV3), as does each sleep (SV.woke), since no check could reach the Mac then. SV8 ends it the moment the
    // lease runs out.
    n: 17, name: "Live needs a passing check", timed: true,
    check: (m, c) => {
      const bad = Object.values(m.services).find((s) => s.state === "live" && (!s.url || s.checkedAt === undefined || s.lease === undefined || c.now > s.lease));
      return bad ? say("invariant.live-unchecked", { id: bad.id }) : undefined;
    },
  },
  {
    // What every Mac is told of a private job: that it runs, its size, who sent it, how far it has got. Never
    // its step names, its text, or a reason in its executor's own words.
    n: 18, name: "A private job shows no content",
    check: (m, c) => {
      const lost = Object.values(c.prev.items).find((i) => i.private && m.items[i.id] && !m.items[i.id]!.private);
      if (lost) return say("invariant.not-private", { id: lost.id });
      const shown = status(m, c.now, false).items.find((i) => i.private && (i.step !== undefined || i.text !== undefined));
      if (shown) return say("invariant.private-shown", { id: shown.id });
      const e = c.event;
      const it = e.type === "item-start-failed" ? m.items[e.id] : undefined;
      return it?.private && e.type === "item-start-failed" && e.why && e.why !== e.reason && it.ending?.reason === e.why ? say("invariant.private-words", { id: it.id }) : undefined;
    },
  },
  {
    // Each deadline runs on time the Mac was awake: a wake moves every lease still running on by the sleep, so
    // nothing times out for it. Work that really died fails at once with its true reason (item-lost).
    n: 19, name: "Nothing times out for time the Mac slept", timed: true,
    check: (m, c) => {
      const e = c.event;
      if (e.type !== "woke") return undefined;
      const short = (p: Item | Service, n?: Item | Service) => p.lease !== undefined && n?.state === p.state && (n.lease ?? 0) < p.lease + e.slept;
      const bad = Object.values(c.prev.items).find((p) => short(p, m.items[p.id])) ?? Object.values(c.prev.services).find((p) => short(p, m.services[p.id]));
      return bad ? say("invariant.sleep-lease", { id: bad.id, state: bad.state }) : undefined;
    },
  },
  {
    // What a Mac keeps of finished work: records 30 days and at most 5,000 finished jobs, folders 7 days (a private
    // job's 24 h); each folder that goes is one the shell is told to delete.
    n: 20, name: "Finished work is kept for its time, and no longer", timed: true,
    check: (m, c) => {
      const done = Object.values(m.items).filter((i) => isFinal(i.state));
      if (done.length > KEPT_MAX) return say("invariant.kept-over", { n: done.length, max: KEPT_MAX });
      const old = [...done, ...Object.values(m.services).filter((s) => !isOpenService(s.state))].find((i) => c.now - i.since > KEPT_MS);
      if (old) return say("invariant.kept-old", { id: old.id });
      const files = done.find((i) => !i.filesGone && c.now - i.since > filesKeptMs(i));
      if (files) return say("invariant.folder-old", { id: files.id });
      const told = new Set(c.effects.flatMap((e) => (e.do === "remove-folder" ? [e.id] : [])));
      const gone = [...Object.values(c.prev.items), ...Object.values(c.prev.services)].find((p) => {
        if ((p as Item).filesGone || told.has(p.id)) return false;
        const next = m.items[p.id] ?? m.services[p.id];
        return !next || (next as Item).filesGone;
      });
      return gone ? say("invariant.folder-orphan", { id: gone.id }) : undefined;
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
        if (early) return say("invariant.setup-order", { step, state: s[step].state, before: early });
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
      if (w && (w.uid === m.self.uid || w.uid === m.install.account?.uid)) return say("invariant.whole-mac-own", { name: w.name });
      const took = Object.values(m.items).find((i) => i.wholeMac && !c.prev.items[i.id]);
      return took && !w ? say("invariant.whole-mac-none", { id: took.id }) : undefined;
    },
  },
  {
    // GitHub's page to make an App opens only when a person here asked (GH1), and a connect under way is GitHub's,
    // with its attempt and a lease no longer than the browser's time; Tart's need never connects.
    n: 23, name: "GitHub is connected only when a person here asks",
    check: (m, c) => {
      if (CONNECTING.includes(m.settings.needs.tools.state)) return say("invariant.tools-connecting", { state: m.settings.needs.tools.state });
      const g = m.settings.needs.github;
      const on = CONNECTING.includes(g.state);
      if (on !== (g.attempt !== undefined && g.until !== undefined)) return on ? say("invariant.connect-unleased", { state: g.state }) : say("invariant.connect-stray", { state: g.state });
      // Judged when the lease is set or moved, as for a service's time (15): never because the clock went back.
      if (on && !c.loading && g.until !== c.prev.settings.needs.github.until && g.until! > c.now + CONNECT_MS) return say("invariant.connect-long");
      const e = c.event;
      const asked = e.type === "connect-github" && isCommand(e) && e.by.mac === m.self.name;
      if (c.effects.some((x) => x.do === "connect-github") && !asked) return say("invariant.connect-unasked");
      if (g.state === "waiting-for-browser" && g.attempt !== c.prev.settings.needs.github.attempt && !asked) return say("invariant.connect-unasked");
      return undefined;
    },
  },
  {
    // A paired Mac's person key, pinned at pairing, moves only by that Mac's own handover from the key pinned:
    // sent with its pinned device key, and signed by the old person key with its person's yes.
    n: 24, name: "A paired Mac's approval key moves only by its own signed handover",
    check: (m, c) => {
      const e = c.event;
      for (const p of Object.values(m.peers)) {
        const was = c.prev.peers[p.name];
        if (was?.pairing !== "paired" || p.pairing !== "paired" || was.personKey === p.personKey) continue;
        const ok = e.type === "hand-over" && e.peer === p.name && e.by.mac === p.name && e.by.key === was.key && e.by.person === true && e.old === was.personKey && e.new === p.personKey;
        if (!ok) return say("invariant.person-key-swapped", { mac: p.name });
      }
      return undefined;
    },
  },
  {
    // Storage (docs/storage.md): a bucket is made only while storage is on, and none is kept once the store is gone.
    n: 25, name: "Buckets are made only while storage is on",
    check: (m, c) => {
      const made = Object.keys(m.storage.buckets).find((b) => !c.prev.storage.buckets[b]);
      if (made && m.storage.state !== "on") return say("invariant.bucket-not-on", { name: made, state: m.storage.state });
      const n = Object.keys(m.storage.buckets).length;
      return m.storage.state === "off" && n ? say("invariant.bucket-without-store", { n }) : undefined;
    },
  },
  {
    // Every owner Mac was given a date to bring its buckets back: closing comes only on that date, or by a person's yes.
    n: 26, name: "Storage closes only on its date or a person's yes",
    check: (m, c) => {
      if (m.storage.state !== "closing" || c.prev.storage.state === "closing") return undefined;
      const e = c.event;
      // Its date comes on any turn: each one catches up with the time before its event.
      const dated = c.prev.storage.until !== undefined && c.now >= c.prev.storage.until;
      return dated || (isCommand(e) && e.by.person === true) ? undefined : say("invariant.closed-unasked");
    },
  },
  {
    // The store holds every bucket's data: it leaves disk only as storage enters Off, and a bucket's data only
    // while that bucket is being removed by its owner.
    n: 27, name: "Data leaves disk only by its own flow",
    check: (m, c) => {
      for (const e of c.effects) {
        if (e.do === "delete-store" && !(m.storage.state === "off" && c.prev.storage.state !== "off")) return say("invariant.store-deleted");
        if (e.do === "delete-bucket" && m.storage.buckets[e.name]?.state !== "removing") return say("invariant.bucket-deleted", { name: e.name });
      }
      return undefined;
    },
  },
];

export function checkInvariants(m: Model, c: StepContext): Broken[] {
  return INVARIANTS.flatMap((i) => {
    if (c.loading && i.timed) return [];
    const t = i.check(m, c);
    return t ? [{ n: i.n, text: t }] : [];
  });
}

// A state read from disk, judged by what can't have changed while taskbox wasn't running: its shape. Time did
// pass (a week off, a reboot with a service live, an upgrade from a version that kept no folders' times), and
// that is no damage: the first step (agent-started, then the tick rows) prunes, closes and fails what is due.
export function checkLoaded(m: Model, now: number): Broken[] {
  return checkInvariants(m, { prev: m, now, event: { type: "tick" }, effects: [], loading: true });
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
    storage: STORAGE,
    bucket: BUCKET,
  };
  const out: string[] = [];
  for (const r of ROWS) {
    const known = states[r.dim];
    if (known) for (const f of r.from) if (f !== "none" && !known.includes(f)) out.push(say("invariant.unknown-state", { row: r.id, state: f }));
  }
  for (const [dim, list] of Object.entries(states))
    for (const s of list) {
      if (dim === "item" && isFinal(s as Item["state"])) continue;
      if (dim === "service" && !isOpenService(s as Service["state"])) continue;
      // Storage is off until a person turns its offer on: set-offers (B.offers) opens it through ST1.
      if (dim === "storage" && s === "off") continue;
      const leaves = ROWS.some((r) => r.dim === dim && r.from.includes(s) && r.to !== s && r.to !== "=" && r.on.some((t) => t !== "cascade"));
      if (!leaves) out.push(say("invariant.stuck", { dim, state: s }));
    }
  return out;
}
const TABLE_PROBLEMS = checkTables();
