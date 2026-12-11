// A state saved by an earlier version, brought up to this one's. Steps and offers since cut are dropped. Tools
// and GitHub were setup steps until v4.0.0-rc.3: what they had reached becomes what their services need. Setup
// stopped at the first of them that waited, so the Mac's last steps never ran: the agent reading this state is
// running, and pairing is never required, so they are done here, and the next tick finishes setup (I2) with
// nothing asked of the person. Through v4.0.0-rc.3 every Mac asked a person before host or whole-Mac work from
// another Mac (hostPolicy): now pairing is the consent unless the Mac turns Ask first on, so an upgraded Mac
// asks no more, and what was asking starts at the next tick (W3). Free space was a setup check
// until v4.0.0-rc.4: a checks step that failed is judged again (its words named it), on the agent's next turn,
// so a Mac it held finishes setup by itself. Until v4.0.0-rc.6 taskbox updated itself: a Mac saved mid-update by
// rc.5 is running the version it swapped in, so it is installed, and what that updater kept is dropped. Until
// v4.0.0-rc.6 a paired Mac could hold cancels for Run again elsewhere, which was never offered: they are dropped.
// Finished work older than taskbox now keeps goes at the first tick (B.prune, W.files), with its folders. Until
// v4.0.0-rc.6 there was no whole-Mac account step: see below.
import { say } from "../copy/copy.ts";
import { freshNeeds } from "./tables.ts";
import type { Model, NeedState } from "./types.ts";
import { NEED_STATES, NEEDS, SETUP_STEPS } from "./types.ts";

type Saved = Omit<Model, "facts" | "settings" | "install" | "peers" | "storage"> & {
  storage?: Model["storage"];
  peers: Record<string, Model["peers"][string] & { pendingCancels?: unknown }>;
  install: Omit<Model["install"], "setup" | "state"> & { state: Model["install"]["state"] | "updating"; setup?: Record<string, { state: string; detail?: string } | undefined>; updating?: unknown; pending?: unknown; bad?: unknown; previous?: unknown };
  settings?: Partial<Omit<Model["settings"], "offers">> & { offers?: Partial<Model["settings"]["offers"]>; hostPolicy?: unknown };
};

export function migrate(m: Saved, fresh: Model): Model {
  const old = m.install.setup ?? {};
  const setup = Object.fromEntries(SETUP_STEPS.map((s) => [s, old[s] ?? fresh.install.setup[s]])) as Model["install"]["setup"];
  const { vm, host, github, noSecrets, ask, private: priv, storage } = { ...fresh.settings.offers, ...m.settings?.offers };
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
  const settings = { ...fresh.settings, ...m.settings, offers: { vm, host, github, noSecrets, ask, ...(priv ? { private: true } : {}), ...(storage ? { storage: true } : {}) }, needs };
  delete settings.hostPolicy;
  const { updating: _u, pending: _p, bad: _b, previous: _v, ...install } = m.install;
  if (install.state === "updating") install.state = "installed";
  const peers = Object.fromEntries(Object.entries(m.peers).map(([k, { pendingCancels: _c, ...p }]) => [k, p]));
  // Storage came in v4.0.0-rc.7: a state from before has none.
  return { ...m, install: { ...install, setup }, settings, peers, services: m.services ?? {}, storage: m.storage ?? fresh.storage, facts: fresh.facts } as Model;
}
