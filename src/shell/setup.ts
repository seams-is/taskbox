// Setup as the engine's setup machine, driven from the app's window or the CLI. Each step is reported to the
// engine as a setup-step fact; the engine moves Install to Installed (I2) once every step is done or skipped.
// Steps are idempotent, so running setup again resumes at the first step not done. What each service needs
// (Tart, GitHub) is judged apart, on the agent's turn (resumeNeeds), and never holds the Mac's setup.
import { type Need, type NeedState, type Offers, type OfferRow, offerRows, SETUP_STEPS, type SetupStep, type StepState } from "../engine/index.ts";
import type { Agent } from "./agent.ts";
import type { Proof } from "./person.ts";
import type { SetupHost } from "./host.ts";
import type { Binding } from "./setup/binding.ts";
import { BUG } from "./report.ts";
import { type Clock, within } from "./clock.ts";

export { type Binding, fileBinding, MACHINE_BINDING } from "./setup/binding.ts";

export interface SetupAnswers {
  offers?: Offers;
  account?: boolean; // the person said yes to running work as this account
  tailscale?: "install" | "later"; // open Tailscale's installer again; or finish setup and set Tailscale up before pairing
}

export interface StepView {
  step: SetupStep;
  state: StepState;
  detail?: string;
}

export type SetupResult = { ok: true; steps: StepView[]; offered: OfferRow[]; installed: boolean; ask?: { account?: string; offers?: boolean; tailscale?: boolean } } | { ok: false; why: string };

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
  if (m().install.state !== "setting-up") return { ok: true, steps: steps(a), offered: offerRows(a.model), installed: m().install.state === "installed" };

  // Why the engine refused to record the step, or undefined once it shows state and detail as they are now.
  const put = (step: SetupStep, state: StepState, detail?: string): string | undefined => {
    const cur = m().install.setup[step];
    if (cur.state === state && cur.detail === detail) return undefined;
    const r = a.fact({ type: "setup-step", step, state, ...(detail ? { detail } : {}) });
    return r.ok ? undefined : `setup couldn't record its ${step} step (${r.why}): ${BUG}`;
  };
  const failed = (why: string): SetupResult => ({ ok: false, why });
  const ask: { account?: string; offers?: boolean } = {};

  if (ans.offers) {
    const r = a.local({ type: "set-offers", offers: ans.offers });
    if (!r.ok) return r;
    const no = put("offers", "done");
    if (no) return failed(no);
  }
  if (m().install.setup.offers.state !== "done") {
    const no = put("offers", "waiting-on-you", "choose what this Mac offers: VM work, host work, GitHub jobs, no secrets");
    if (no) return failed(no);
    ask.offers = true;
  }
  const me = await h.account();
  if ("why" in me) return { ok: false, why: me.why };
  // The pkg recorded this Mac's one account: setup runs only there.
  const rec = b.machine() ? b.read() : undefined;
  if (b.machine() && (!rec || rec.uid !== me.uid || rec.guid !== me.guid)) {
    const why = rec ? `taskbox on this Mac runs as ${rec.name}. Log in as ${rec.name} and open Taskbox there; to use ${me.name} instead, remove taskbox and install it again from ${me.name}.` : "the installer's record of this Mac's account can't be read: install taskbox again.";
    return failed(put("account", "waiting-on-you", why) ?? why);
  }
  if (ans.account && m().install.setup.account.state !== "done") {
    b.write(me);
    const r = a.fact({ type: "account-read", account: me });
    if (!r.ok) return r;
    const no = put("account", "done", `work runs as ${me.name}`);
    if (no) return failed(no);
  }
  if (m().install.setup.account.state !== "done") {
    const no = put("account", "waiting-on-you", `run work as ${me.name}?`);
    if (no) return failed(no);
    ask.account = me.name;
  }
  if (ask.offers || ask.account) return { ok: true, steps: steps(a), offered: offerRows(a.model), installed: false, ask };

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
    // Macs reach each other only over the tailnet. Without Tailscale up, setup opens what the person needs
    // (once, or when they ask again) and waits; the agent's turn re-judges it, so it ticks off by itself.
    [
      "tailscale",
      async () => {
        const t = await h.tailscale();
        if (t === "up") return ["done", "Tailscale is up"];
        const cur = m().install.setup.tailscale;
        const later = "Set up later: this Mac pairs once Tailscale is up (Taskbox's menu, Add a Mac, opens it)";
        if (ans.tailscale === "later") return ["skipped", later];
        if (cur.state === "skipped" && ans.tailscale !== "install") return ["skipped", cur.detail ?? later];
        if (cur.state === "waiting-on-you" && cur.detail && ans.tailscale !== "install") return ["waiting-on-you", cur.detail];
        return ["waiting-on-you", h.installTailscale ? await h.installTailscale() : "Install Tailscale from https://tailscale.com/download/mac, then open it and sign in."];
      },
    ],
    ["agent", async () => ["done", "taskbox runs in the background"]],
    // The engine pairs only an Installed Mac, so pairing follows setup rather than ending it.
    ["pair", async () => (Object.values(m().peers).some((p) => p.pairing === "paired") ? ["done", "paired"] : ["skipped", "pair with another Mac any time"])],
  ];
  for (const [step, judge] of order) {
    const cur = m().install.setup[step].state;
    if (cur === "done") continue;
    const no = cur === "pending" ? put(step, "doing") : undefined;
    if (no) return failed(no);
    const [state, detail] = await judge();
    const not = put(step, state, detail);
    if (not) return failed(not);
    if (state !== "done" && state !== "skipped") break;
  }
  const waitsOnTailscale = m().install.setup.tailscale.state === "waiting-on-you";
  return { ok: true, steps: steps(a), offered: offerRows(a.model), installed: m().install.state === "installed", ...(waitsOnTailscale ? { ask: { tailscale: true } } : {}) };
}

// One pass at a time per Mac: the person's (the app or the CLI) and the agent's own re-judging take turns.
const passes = new WeakMap<Agent, { last: Promise<unknown>; open: number }>();
export function setupPass(a: Agent, h: SetupHost, b: Binding, version: string, ans: SetupAnswers, proof?: Proof): Promise<SetupResult> {
  const q = passes.get(a) ?? { last: Promise.resolve(), open: 0 };
  passes.set(a, q);
  q.open++;
  const next = q.last.catch(() => undefined).then(() => setup(a, h, b, version, ans, proof));
  q.last = next.finally(() => void q.open--);
  return next;
}

// The agent's turn, while setup waits on the person in Tailscale: judged again, so the step ticks off live
// and setup carries on to the next step without anyone pressing anything.
export async function resumeSetup(a: Agent, h: SetupHost, b: Binding, version: string): Promise<void> {
  if (a.model.install.state !== "setting-up" || a.model.install.setup.tailscale.state !== "waiting-on-you" || (passes.get(a)?.open ?? 0) > 0) return;
  await setupPass(a, h, b, version, {});
}

export const steps = (a: Agent): StepView[] => SETUP_STEPS.map((s) => ({ step: s, ...a.model.install.setup[s] }));

// What each offered service needs, judged on the agent's turn, so it ticks off by itself: Tart downloads while
// setup goes on, and GitHub ticks off once it's connected. One judging of each at a time; one waiting on the
// person is judged again every 15 s, a failed one each minute. GitHub is read again each minute once met too, as
// nothing else tells taskbox its installation changed (repositories, uninstalled, suspended); force reads it now,
// when the person looks (recheckNeeds). Each judging is recorded with its time, even when nothing changed.
const AGAIN_MS: Record<Need, Partial<Record<NeedState, number>>> = {
  tools: { "waiting-on-you": 15_000, failed: 60_000, done: Infinity },
  github: { "waiting-on-you": 15_000, failed: 60_000, done: 60_000 },
};
const judging = new WeakMap<Agent, { busy: Map<Need, Promise<void>>; tried: Partial<Record<Need, number>> }>();
export async function resumeNeeds(a: Agent, h: SetupHost, now: number, force: readonly Need[] = []): Promise<void> {
  const m = a.model;
  if (!m.install.account || !["setting-up", "installed", "updating"].includes(m.install.state)) return;
  const o = m.settings.offers;
  const j = judging.get(a) ?? { busy: new Map<Need, Promise<void>>(), tried: {} };
  judging.set(a, j);
  const wanted: Need[] = [...(o.vm || o.github ? (["tools"] as const) : []), ...(o.github ? (["github"] as const) : [])];
  const put = (need: Need, r: { state: NeedState; detail?: string }) => void a.fact({ type: "requirement", need, state: r.state, ...(r.detail ? { detail: r.detail } : {}) });
  await Promise.all(
    wanted.map(async (need) => {
      const cur = a.model.settings.needs[need];
      const going = j.busy.get(need);
      if (going) return force.includes(need) ? going : undefined;
      if (!force.includes(need) && now - (j.tried[need] ?? 0) < (AGAIN_MS[need][cur.state] ?? 0)) return;
      j.tried[need] = now;
      const run = (async () => {
        if (cur.state === "pending") put(need, { state: "doing" });
        put(need, need === "tools" ? await h.tools(o) : await h.github((r) => put(need, r)));
      })().finally(() => j.busy.delete(need));
      j.busy.set(need, run);
      return run;
    }),
  );
}

// The person looks (taskbox status or check, the app's menu, taskbox connect github): GitHub is read now. What is
// shown waits for the read at most a few seconds; a slower one lands when it's done.
export const RECHECK_WAIT_MS = 5_000;
export async function recheckNeeds(a: Agent, h: SetupHost, now: number, clock: Pick<Clock, "sleep">): Promise<void> {
  await within(clock, resumeNeeds(a, h, now, ["github"]), RECHECK_WAIT_MS);
}
