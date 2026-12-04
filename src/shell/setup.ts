// Setup as the engine's setup machine, driven from the CLI for now (the app's window comes later). Each step
// is reported to the engine as a setup-step fact; the engine moves Install to Installed (I2) once every step
// is done or skipped. Steps are idempotent, so running setup again resumes at the first step not done.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Account, type Offers, SETUP_STEPS, type SetupStep, type StepState } from "../engine/index.ts";
import type { Agent } from "./agent.ts";
import type { SetupHost } from "./host.ts";

// The account bound to this Mac, by UID and GeneratedUID, never by name. Machine-wide storage needs root, so
// the pkg's postinstall writes it (MACHINE_BINDING, root-owned, world-readable). Until the pkg exists this
// reads that file if it is there and otherwise keeps a stand-in in the user's own folder: a second account on
// the same Mac isn't stopped from setting up a second box until the pkg lands.
export const MACHINE_BINDING = "/Library/Application Support/taskbox/binding.json";

export interface Binding {
  read(): Account | undefined;
  write(a: Account): void;
}

const parse = (path: string): Account | undefined => {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as Account;
    return Number.isInteger(v.uid) && typeof v.guid === "string" && typeof v.name === "string" ? { uid: v.uid, guid: v.guid, name: v.name } : undefined;
  } catch {
    return undefined;
  }
};

export const fileBinding = (userPath: string, machinePath = MACHINE_BINDING): Binding => ({
  read: () => (existsSync(machinePath) ? parse(machinePath) : parse(userPath)),
  write(a) {
    if (existsSync(machinePath)) return; // the pkg's binding is the one; it changes only by Remove and reinstall
    mkdirSync(dirname(userPath), { recursive: true, mode: 0o700 });
    writeFileSync(userPath, `${JSON.stringify(a)}\n`, { mode: 0o600 });
  },
});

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
export async function setup(a: Agent, h: SetupHost, b: Binding, version: string, ans: SetupAnswers): Promise<SetupResult> {
  const m = () => a.model;
  const bound = m().install.account;
  if (bound && bound.uid !== m().self.uid) {
    const me = await h.account();
    if ("why" in me) return { ok: false, why: me.why };
    const gone = await h.accountGone(bound);
    const r = a.local({ type: "set-up-again", account: me, boundAccountGone: gone }, true);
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
    const r = a.local({ type: "set-offers", offers: ans.offers }, true);
    if (!r.ok) return r;
    put("offers", "done");
  }
  if (m().install.setup.offers.state !== "done") {
    put("offers", "waiting-on-you", "choose what this Mac offers: VM work, host work, GitHub jobs, no secrets");
    ask.offers = true;
  }
  const me = await h.account();
  if ("why" in me) return { ok: false, why: me.why };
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
    ["tailscale", async () => ((await h.tailscale()) === "up" ? ["done", "Tailscale is up"] : ["skipped", "not needed until this Mac pairs: taskbox pair asks for it"])],
    [
      "tools",
      async () => {
        if (!o.vm && !o.github) return ["skipped", "VM work isn't offered"];
        const t = await h.tools(o);
        return [t.state, t.detail];
      },
    ],
    ["agent", async () => ["done", "taskbox runs in the background"]],
    ["github", async () => (o.github ? ["waiting-on-you", "Connect GitHub: not built in this version yet"] : ["skipped", "GitHub jobs aren't offered"])],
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
