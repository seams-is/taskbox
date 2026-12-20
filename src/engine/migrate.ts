// A state saved by an earlier version, brought up to this one's. Steps and offers since cut are dropped. Tools
// and GitHub were setup steps until v4.0.0-rc.3: what they had reached becomes what their services need. Setup
// stopped at the first of them that waited, so the Mac's last steps never ran: the agent reading this state is
// running, and pairing is never required, so they are done here, and the next tick finishes setup (I2) with
// nothing asked of the person. Through v4.0.0-rc.3 every Mac asked a person before host or whole-Mac work from
// another Mac (hostPolicy): now pairing is the consent, so an upgraded Mac asks no more. Free space was a setup check
// until v4.0.0-rc.4: a checks step that failed is judged again (its words named it), on the agent's next turn,
// so a Mac it held finishes setup by itself. Until v4.0.0-rc.6 taskbox updated itself: a Mac saved mid-update by
// rc.5 is running the version it swapped in, so it is installed, and what that updater kept is dropped. Until
// v4.0.0-rc.6 a paired Mac could hold cancels for Run again elsewhere, which was never offered: they are dropped.
// Finished work older than taskbox now keeps goes at the first tick (B.prune, W.files), with its folders. Until
// v4.0.0-rc.6 there was no whole-Mac account step: see below. Until v4.0.0-rc.8 machines were named by their names
// and a person here could Ask first: see machinesOf and itemsOf.
import { say } from "../copy/copy.ts";
import { freshNeeds } from "./tables.ts";
import type { Item, Machine, Model, NeedState, Service } from "./types.ts";
import { machineId, personId } from "./ids.ts";
import { NEED_STATES, NEEDS, SETUP_STEPS } from "./types.ts";

type OldPeer = { name: string; pairing?: string; key?: string; personKey?: string; handover?: "due" | "lost"; watchingSince: number; told?: string[] };
type Saved = Omit<Model, "facts" | "settings" | "install" | "machines" | "self" | "items" | "services"> & {
  self: { id?: string; name: string; uid: number };
  machines?: Model["machines"];
  peers?: Record<string, OldPeer>;
  items: Record<string, Omit<Item, "state"> & { state: Item["state"] | "asking" | "denied"; holder?: unknown; approvedBy?: unknown }>;
  services?: Record<string, Service & { holder?: unknown }>;
  install: Omit<Model["install"], "setup" | "state"> & { state: Model["install"]["state"] | "updating"; setup?: Record<string, { state: string; detail?: string } | undefined>; updating?: unknown; pending?: unknown; bad?: unknown; previous?: unknown };
  settings?: Partial<Omit<Model["settings"], "offers">> & { offers?: Partial<Model["settings"]["offers"]>; hostPolicy?: unknown };
};

export function migrate(m: Saved, fresh: Model): Model {
  const old = m.install.setup ?? {};
  const setup = Object.fromEntries(SETUP_STEPS.map((s) => [s, old[s] ?? fresh.install.setup[s]])) as Model["install"]["setup"];
  const { vm, host, github, noSecrets, private: priv, diagnostics } = { ...fresh.settings.offers, ...m.settings?.offers };
  // An old step's state carries over; its words don't (they named a placeholder): the shell judges it again.
  const needs = m.settings?.needs ?? freshNeeds();
  if (!m.settings?.needs)
    for (const n of NEEDS) {
      const s = old[n]?.state;
      if (s && s !== "skipped" && NEED_STATES.includes(s as NeedState)) needs[n] = { state: s as NeedState };
    }
  const mac = ["installer", "offers", "account", "checks", "tailscale"] as const;
  const held = m.install.state === "setting-up" && !!m.install.account && ("tools" in old || "github" in old) && mac.every((s) => ["done", "skipped"].includes(setup[s].state));
  if (m.install.state === "setting-up" && setup.checks.state === "failed") setup.checks = { state: "doing" };
  // Until v4.0.0-rc.6 there was no whole-Mac account step: a Mac past it is never sent back, and its whole-Mac
  // work waits for an account chosen with taskbox setup --whole-mac-account (accepts). A Mac still setting up
  // with Host work on, and not held by the steps above, is asked for the account now: setup judges it again.
  if (!old["whole-mac"] && (m.install.state !== "setting-up" || SETUP_STEPS.slice(SETUP_STEPS.indexOf("whole-mac") + 1).some((s) => setup[s].state !== "pending")))
    setup["whole-mac"] = m.install.state === "setting-up" && host && !held ? { state: "doing" } : { state: "skipped", detail: say("whole.choose") };
  if (held) {
    if (setup.agent.state !== "done") setup.agent = { state: "done", detail: say("setup.agent-done") };
    if (setup.pair.state !== "done") setup.pair = { state: "skipped", detail: say("setup.pair-later") };
  }
  const settings = { ...fresh.settings, ...m.settings, offers: { vm, host, github, noSecrets, ...(priv ? { private: true } : {}), ...(diagnostics ? { diagnostics: true } : {}) }, needs };
  delete settings.hostPolicy;
  const { updating: _u, pending: _pending, bad: _b, previous: _v, ...install } = m.install;
  if (install.state === "updating") install.state = "installed";
  delete (settings.offers as { ask?: unknown }).ask;
  const ids = idsOf(m, fresh.self.id);
  const to = (name: string) => ids[name] ?? name;
  const items = Object.fromEntries(Object.entries(m.items).map(([k, i]) => [k, itemOf(i, to)]));
  const services = Object.fromEntries(Object.entries(m.services ?? {}).map(([k, { holder: _h, ...v }]) => [k, { ...v, from: to(v.from) }]));
  const { peers: _p, ...rest } = m;
  return { ...rest, self: fresh.self, install: { ...install, setup }, admission: { ...m.admission, by: to(m.admission.by) }, settings, items, services, machines: m.machines ?? machinesOf(m.peers ?? {}), facts: fresh.facts } as Model;
}

// Each name a saved state used for a machine, to its id: this one's, GitHub's (its jobs are this machine's), and
// each paired one's by the key it pinned. Both ends compute the same ids, so every pairing survives.
// This one's and GitHub's go last: a paired Mac that had either name never takes this machine's work.
export function idsOf(m: { self: { name: string }; peers?: Record<string, OldPeer> }, self: string): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const [name, p] of Object.entries(m.peers ?? {})) if (p.key && (p.pairing === "paired" || p.pairing === "key-changed")) ids[name] = machineId(p.key);
  return { ...ids, [m.self.name]: self, github: self };
}

// Paired ones stay ready on the key they pinned (one whose key had changed too); one under way ends, as a restart ends
// it; an unpaired one, whose key is gone, is dropped.
function machinesOf(peers: Record<string, OldPeer>): Model["machines"] {
  const out: Model["machines"] = {};
  for (const p of Object.values(peers)) {
    if (!p.key || (p.pairing !== "paired" && p.pairing !== "key-changed")) continue;
    const id = machineId(p.key);
    const m: Machine = { id, name: p.name, via: "paired", state: "ready", key: p.key, watchingSince: p.watchingSince ?? 0 };
    if (p.personKey) Object.assign(m, { personKey: p.personKey, owner: personId(p.personKey) });
    if (p.handover) m.handover = p.handover;
    if (p.told) m.told = p.told;
    out[id] = m;
  }
  return out;
}

// What was denied was cancelled. What was still asking had no yes, so it never runs unasked: it is cancelled
// too, saying so, and its sender sends it again.
function itemOf(i: Saved["items"][string], to: (name: string) => string): Item {
  const { holder: _h, approvedBy: _a, ...it } = i;
  const state = it.state === "asking" || it.state === "denied" ? "cancelled" : it.state;
  const out = { ...it, state, from: to(it.from) } as Item;
  if (i.state === "asking") {
    delete out.lease;
    out.reason = say("item.asking-dropped");
  }
  return out;
}
