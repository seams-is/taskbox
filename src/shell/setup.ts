// Setup as the engine's setup machine, driven from the CLI for now (the app's window comes later). Each step
// is reported to the engine as a setup-step fact; the engine moves Install to Installed (I2) once every step
// is done or skipped. Steps are idempotent, so running setup again resumes at the first step not done.
import { type Offers, SETUP_STEPS, type SetupStep, type StepState } from "../engine/index.ts";
import type { Agent } from "./agent.ts";
import type { Proof } from "./person.ts";
import type { SetupHost } from "./host.ts";
import type { Binding } from "./setup/binding.ts";

export { type Binding, fileBinding, MACHINE_BINDING } from "./setup/binding.ts";

export interface SetupAnswers {
  offers?: Offers;
  account?: boolean; // the person said yes to running work as this account
}

export interface StepView {
  step: SetupStep;
  state: StepState;
  detail?: string;
}

export type SetupResult = { ok: true; steps: StepView[]; installed: boolean; ask?: { account?: string; offers?: boolean } } | { ok: false; why: string };

// One pass: the pkg's stand-in (I1), the person's answers, then every step it can judge, in order, stopping at
// the first one that waits on the person or failed.
export async function setup(a: Agent, h: SetupHost, b: Binding, version: string, ans: SetupAnswers, proof?: Proof): Promise<SetupResult> {
  const m = () => a.model;
  const bound = m().install.account;
  if (bound && bound.uid !== m().self.uid) {
    const me = await h.account();
    if ("why" in me) return { ok: false, why: me.why };
    const gone = await h.accountGone(bound);
    const r = a.local({ type: "set-up-again", account: me, boundAccountGone: gone }, proof);
    if (!r.ok) return r;
  }
  if (m().install.state === "not-installed") {
    // The pkg reports I1 when it has placed the app; until it exists, setup stands in for it.
    const kept = b.read();
    const r = a.fact({ type: "pkg-installed", version, macos: await h.macos(), kept: !!kept && kept.uid === m().self.uid });
    if (!r.ok) return r;
  }
  if (m().install.state !== "setting-up") return { ok: true, steps: steps(a), installed: m().install.state === "installed" };

  const put = (step: SetupStep, state: StepState, detail?: string) => {
    const cur = m().install.setup[step];
    if (cur.state === state && cur.detail === detail) return true;
    if (cur.state === state) return true; // a detail alone can't change (the engine's step moves)
    return a.fact({ type: "setup-step", step, state, ...(detail ? { detail } : {}) }).ok;
  };
  const ask: { account?: string; offers?: boolean } = {};

  if (ans.offers) {
    const r = a.local({ type: "set-offers", offers: ans.offers });
    if (!r.ok) return r;
    put("offers", "done");
  }
  if (m().install.setup.offers.state !== "done") {
    put("offers", "waiting-on-you", "choose what this Mac offers: VM work, host work, GitHub jobs, no secrets");
    ask.offers = true;
  }
  const me = await h.account();
  if ("why" in me) return { ok: false, why: me.why };
  // The pkg recorded this Mac's one account: setup runs only there.
  const rec = b.machine() ? b.read() : undefined;
  if (b.machine() && (!rec || rec.uid !== me.uid || rec.guid !== me.guid)) {
    const why = rec ? `taskbox on this Mac runs as ${rec.name}. Log in as ${rec.name} and open Taskbox there; to use ${me.name} instead, remove taskbox and install it again from ${me.name}.` : "the installer's record of this Mac's account can't be read: install taskbox again.";
    put("account", "waiting-on-you", why);
    return { ok: false, why };
  }
  if (ans.account && m().install.setup.account.state !== "done") {
    b.write(me);
    const r = a.fact({ type: "account-read", account: me });
    if (!r.ok) return r;
    put("account", "done", `work runs as ${me.name}`);
  }
  if (m().install.setup.account.state !== "done") {
    put("account", "waiting-on-you", `run work as ${me.name}?`);
    ask.account = me.name;
  }
  if (ask.offers || ask.account) return { ok: true, steps: steps(a), installed: false, ask };

  const o = m().settings.offers;
  const order: [SetupStep, () => Promise<[StepState, string?]>][] = [
    [
      "checks",
      async () => {
        const c = await h.checks(o);
        const shown = c.shown.length ? ` (${c.shown.join("; ")}: shown, not changed)` : "";
        return c.failed.length ? ["failed", `${c.failed.map((f) => `${f.text}: ${f.fix}`).join("; ")}${shown}`] : ["done", `checks pass${shown}`];
      },
    ],
    // Tailscale is a step of pairing (gap 2): checked here, never needed until a Mac pairs.
    [
      "tailscale",
      async () => {
        const t = await h.tailscale();
        if (t === "up") return ["done", "Tailscale is up"];
        const how = t === "no-app" ? "install Tailscale's app from https://tailscale.com/download/mac and sign in" : "open the Tailscale app and sign in (and approve its VPN in System Settings if it asks)";
        return ["skipped", `not needed until this Mac pairs; to pair, ${how}`];
      },
    ],
    [
      "tools",
      async () => {
        if (!o.vm && !o.github) return ["skipped", "VM work isn't offered"];
        const t = await h.tools(o);
        return [t.state, t.detail];
      },
    ],
    ["agent", async () => ["done", "taskbox runs in the background"]],
    [
      "github",
      async () => {
        if (!o.github) return ["skipped", "GitHub jobs aren't offered"];
        const g = await h.github();
        return [g.state, g.detail];
      },
    ],
    ["permissions", async () => (o.gui ? ["waiting-on-you", "Screen Recording and Accessibility are granted to Taskbox.app, which comes later"] : ["skipped", "GUI host work isn't offered"])],
    // The engine pairs only an Installed Mac, so pairing follows setup rather than ending it.
    ["pair", async () => (Object.values(m().peers).some((p) => p.pairing === "paired") ? ["done", "paired"] : ["skipped", "pair any time: taskbox pair HOST"])],
  ];
  for (const [step, judge] of order) {
    const cur = m().install.setup[step].state;
    if (cur === "done") continue;
    if (cur === "pending") put(step, "doing");
    const [state, detail] = await judge();
    put(step, state, detail);
    if (state !== "done" && state !== "skipped") break;
  }
  return { ok: true, steps: steps(a), installed: m().install.state === "installed" };
}

export const steps = (a: Agent): StepView[] => SETUP_STEPS.map((s) => ({ step: s, ...a.model.install.setup[s] }));
