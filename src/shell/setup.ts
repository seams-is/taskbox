// Setup as the engine's setup machine, driven from the app's window or the CLI. Each step is reported to the
// engine as a setup-step fact; the engine moves Install to Installed (I2) once every step is done or skipped.
// The steps are judged in the engine's order (SETUP_STEPS, each after those SETUP_AFTER names), one table of
// judges below, and a pass stops at the first step that waits on the person or failed. Steps are idempotent, so
// running setup again resumes there. What each service needs (Tart, GitHub) is judged apart, on the agent's turn
// (resumeNeeds), and never holds the Mac's setup.
import { say } from "../copy/copy.ts";
import { type Account, type Code, type Need, type NeedState, type Offers, type OfferRow, offerRows, SETUP_STEPS, type SetupStep, type StepState } from "../engine/index.ts";
import type { Agent } from "./agent.ts";
import { BOTH, type ProofAction, type Proof } from "./person.ts";
import type { SetupHost } from "./host.ts";
import type { Binding } from "./setup/binding.ts";

export { type Binding, fileBinding, MACHINE_BINDING } from "./setup/binding.ts";

export interface SetupAnswers {
  offers?: Offers;
  account?: boolean; // the person said yes to running work as this account
  wholeMac?: string; // the account whole-Mac work is for, by its short name, picked from the list setup gave
  addUser?: boolean; // open System Settings > Users & Groups, to add an account for whole-Mac work
  tailscale?: "install" | "later"; // open Tailscale's installer again; or finish setup and set Tailscale up before pairing
}

export interface StepView {
  step: SetupStep;
  state: StepState;
  detail?: string;
}

// What setup waits for the person to answer. wholeMac: the accounts on this Mac whole-Mac work may use.
export interface SetupAsk {
  account?: string;
  offers?: boolean;
  wholeMac?: { accounts: string[] };
  tailscale?: boolean;
}
export type SetupResult = { ok: true; steps: StepView[]; offered: OfferRow[]; installed: boolean; ask?: SetupAsk } | { ok: false; why: string; code?: Code; person?: ProofAction };

// refuse: the pass ends with detail as its answer (nothing the person can say here changes it).
type Judged = { state: StepState; detail?: string; ask?: SetupAsk; refuse?: true } | { ok: false; why: string; code?: Code; person?: ProofAction };
type Judge = (x: { a: Agent; h: SetupHost; b: Binding; ans: SetupAnswers; proof?: Proof }) => Promise<Judged>;
const refused = (r: { ok: boolean; why?: string; code?: Code; person?: ProofAction }): Judged | undefined => (r.ok ? undefined : { ok: false, why: r.why ?? "", ...(r.code ? { code: r.code } : {}), ...(r.person ? { person: r.person } : {}) });

// The accounts whole-Mac work may use: this Mac's own people, never the account taskbox runs as.
async function others(a: Agent, h: SetupHost): Promise<Account[] | { why: string }> {
  const list = await h.accounts();
  if ("why" in list) return { why: say("whole.cant-list", { why: list.why }) };
  const own = a.model.install.account;
  return list.filter((x) => x.uid !== a.model.self.uid && x.uid !== own?.uid && x.guid !== own?.guid);
}

// The account whole-Mac work may use, by the name the person picked from the list setup gave, or why not.
export async function wholeMacAccount(a: Agent, h: SetupHost, name: string): Promise<Account | { why: string }> {
  const own = a.model.install.account;
  if (name === own?.name || name === a.model.self.name) return { why: say("whole.own-account", { name }) };
  const list = await others(a, h);
  if ("why" in list) return list;
  return list.find((x) => x.name === name) ?? { why: say("whole.unknown", { name }) };
}

// The person's pick, or Add a user: the account is set (B.wholeMac), or System Settings opens for a new one.
// Read-only: taskbox lists the accounts and never makes, changes or logs in to one. The pick is a safety setting,
// so it comes with the person's yes (person.ts); without one the answer is needs-person, and the app or the
// command line asks for it.
async function chooseWholeMac(a: Agent, h: SetupHost, ans: SetupAnswers, proof?: Proof): Promise<{ ok: false; why: string; code?: Code; person?: ProofAction } | { ok: true; added?: true } | undefined> {
  if (ans.addUser) return await h.openUsers(), { ok: true, added: true };
  if (ans.wholeMac === undefined) return undefined;
  const pick = await wholeMacAccount(a, h, ans.wholeMac);
  if ("why" in pick) return { ok: false, why: pick.why };
  // The account it is already: nothing changes, so there is nothing to say yes to.
  const was = a.model.settings.wholeMac;
  if (was && was.uid === pick.uid && was.guid === pick.guid && was.name === pick.name) return { ok: true };
  const r = a.local({ type: "set-whole-mac", account: pick }, proof?.action === "set-whole-mac" || proof?.action === BOTH ? proof : undefined);
  return r.ok ? { ok: true } : r;
}

// Each step's judge, in SETUP_STEPS's order. "installer" is the pkg's (I1).
const JUDGES: Record<Exclude<SetupStep, "installer">, Judge> = {
  async offers({ a, h, ans, proof }) {
    if (ans.offers) {
      // Host jobs with the whole-Mac account picked too: both are set now, on one yes (BOTH), so the person is
      // asked once. The account is checked first, so a bad pick changes nothing.
      const whole = ans.offers.host && ans.wholeMac !== undefined && !ans.addUser ? await wholeMacAccount(a, h, ans.wholeMac) : undefined;
      if (whole && "why" in whole) return { ok: false, why: whole.why };
      // What it offers lowers safety from nothing offered: the person's yes comes with it (B.offers).
      // A yes to both must name this account: otherwise neither changes.
      if (whole && proof?.action === BOTH && !proof.id.endsWith(`|${whole.name}`)) return { ok: false, why: say("person.other-approval", { type: "set-whole-mac" }) };
      const yes = proof?.action === "set-offers" || (whole && proof?.action === BOTH) ? proof : undefined;
      const no = refused(a.local({ type: "set-offers", offers: ans.offers }, yes));
      // Without the yes: the one it needs names both, when both were picked.
      if (no) return "ok" in no && no.code === "needs-person" && whole ? { ...no, person: BOTH } : no;
      if (whole) {
        const chose = await chooseWholeMac(a, h, ans, proof);
        if (chose && !chose.ok) return chose;
      }
      return { state: "done" };
    }
    if (a.model.install.setup.offers.state === "done") return { state: "done" };
    // The accounts whole-Mac work may use come with the question, so the person picks both at once.
    const list = await others(a, h);
    return { state: "waiting-on-you", detail: say("setup.choose-offers"), ask: { offers: true, ...("why" in list ? {} : { wholeMac: { accounts: list.map((x) => x.name) } }) } };
  },
  async account({ a, h, b, ans }) {
    const me = await h.account();
    if ("why" in me) return { ok: false, why: me.why };
    // The pkg recorded this Mac's one account: setup runs only there.
    const rec = b.machine() ? b.read() : undefined;
    if (b.machine() && (!rec || rec.uid !== me.uid || rec.guid !== me.guid)) {
      const why = rec ? say("setup.other-account", { name: rec.name, me: me.name }) : say("setup.no-record");
      return { state: "waiting-on-you", detail: why, refuse: true };
    }
    if (a.model.install.setup.account.state === "done") return { state: "done", detail: a.model.install.setup.account.detail };
    if (!ans.account) return { state: "waiting-on-you", detail: say("setup.run-as", { name: me.name }), ask: { account: me.name } };
    b.write(me);
    const no = refused(a.fact({ type: "account-read", account: me }));
    return no ?? { state: "done", detail: say("setup.runs-as", { name: me.name }) };
  },
  // Whole-Mac work runs in a separate account the person picks here, or adds in System Settings: never theirs.
  async "whole-mac"({ a, h, ans, proof }) {
    if (!a.model.settings.offers.host) return { state: "skipped", detail: say("whole.not-needed") };
    const chose = await chooseWholeMac(a, h, ans, proof);
    if (chose && !chose.ok) return chose;
    const w = a.model.settings.wholeMac;
    if (w) return { state: "done", detail: say("whole.chosen", { name: w.name }) };
    const list = await others(a, h);
    if ("why" in list) return { state: "failed", detail: list.why };
    return { state: "waiting-on-you", detail: chose?.ok && chose.added ? say("whole.added") : say("whole.choose"), ask: { wholeMac: { accounts: list.map((x) => x.name) } } };
  },
  // This Mac's own settings, read and never changed: what failed with its fix, and each result plainly.
  async checks({ a, h }) {
    const c = await h.checks(a.model.settings.offers);
    return c.failed.length ? { state: "failed", detail: c.failed.join("; ") } : { state: "done", ...(c.shown.length ? { detail: c.shown.join("; ") } : {}) };
  },
  // Tailscale is optional and recommended: Macs also reach each other directly (direct.ts). Without Tailscale up,
  // setup offers it, saying what each way means, and opens nothing until the person chooses it: then it opens
  // what they need (the app, its checked installer or its App Store page) and waits; the agent's turn re-judges
  // it, so it ticks off by itself once Tailscale is up. Without Tailscale (later) skips it.
  async tailscale({ a, h, ans }) {
    const t = await h.tailscale();
    if (t === "up") return { state: "done", detail: say("setup.tailscale-up") };
    const cur = a.model.install.setup.tailscale;
    const later = say("setup.tailscale-later");
    if (ans.tailscale === "later") return { state: "skipped", detail: later };
    if (ans.tailscale === "install") {
      const opened = h.installTailscale ? await h.installTailscale() : say("tailscale.install");
      return { state: "waiting-on-you", detail: `${opened} ${say("setup.tailscale-opened")}`, ask: { tailscale: true } };
    }
    if (cur.state === "skipped") return { state: "skipped", detail: cur.detail ?? later };
    // Opened, it keeps saying what was opened; any other wait (an older version's words) shows the offer as it is now.
    if (cur.state === "waiting-on-you" && cur.detail?.endsWith(say("setup.tailscale-opened"))) return { state: "waiting-on-you", detail: cur.detail, ask: { tailscale: true } };
    return { state: "waiting-on-you", detail: say("setup.tailscale-offer", { with: say("network.with-tailscale"), without: say("network.without-tailscale") }), ask: { tailscale: true } };
  },
  agent: async () => ({ state: "done", detail: say("setup.agent-done") }),
  // The engine pairs only an Installed Mac, so pairing follows setup rather than ending it.
  pair: async ({ a }) => (Object.values(a.model.machines).some((p) => p.state === "ready") ? { state: "done", detail: say("setup.paired") } : { state: "skipped", detail: say("setup.pair-later") }),
};

// One pass: the pkg's stand-in (I1), then every step in order, each judged with the person's answers, stopping at
// the first one that waits on the person or failed.
export async function setup(a: Agent, h: SetupHost, b: Binding, version: string, ans: SetupAnswers, proof?: Proof): Promise<SetupResult> {
  const m = () => a.model;
  const bound = m().install.account;
  if (bound && bound.uid !== m().self.uid) {
    const me = await h.account();
    if ("why" in me) return { ok: false, why: me.why };
    const gone = await h.accountGone(bound);
    const r = a.local({ type: "set-up-again", account: me, boundAccountGone: gone }, proof?.action === "set-up-again" ? proof : undefined);
    if (!r.ok) return r;
  }
  if (m().install.state === "not-installed") {
    // The pkg reports I1 when it has placed the app; until it exists, setup stands in for it.
    const kept = b.read();
    const r = a.fact({ type: "pkg-installed", version, macos: await h.macos(), kept: !!kept && kept.uid === m().self.uid });
    if (!r.ok) return r;
  }
  const done = (ask?: SetupAsk): SetupResult => ({ ok: true, steps: steps(a), offered: offerRows(a.model), installed: m().install.state === "installed", ...(ask ? { ask } : {}) });
  if (m().install.state !== "setting-up") {
    // Set up already: the whole-Mac account can still be chosen (taskbox setup --whole-mac-account, an older Mac).
    const chose = await chooseWholeMac(a, h, ans, proof);
    return chose && !chose.ok ? chose : done();
  }

  // Why the engine refused to record the step, or undefined once it shows state and detail as they are now.
  const put = (step: SetupStep, state: StepState, detail?: string): string | undefined => {
    const cur = m().install.setup[step];
    if (cur.state === state && cur.detail === detail) return undefined;
    const r = a.fact({ type: "setup-step", step, state, ...(detail ? { detail } : {}) });
    return r.ok ? undefined : say("setup.cant-record", { step, why: r.why });
  };
  for (const step of SETUP_STEPS) {
    if (step === "installer") continue;
    const cur = m().install.setup[step].state;
    // A step done stays done; a skipped one is judged again (Tailscale set up later, host jobs turned on).
    if (cur === "done") continue;
    const start = cur === "pending" ? put(step, "doing") : undefined;
    if (start) return { ok: false, why: start };
    const j = await JUDGES[step]({ a, h, b, ans, ...(proof ? { proof } : {}) });
    if ("ok" in j) return j;
    const no = put(step, j.state, j.detail);
    if (no) return { ok: false, why: no };
    if (j.refuse) return { ok: false, why: j.detail ?? "" };
    if (j.state !== "done" && j.state !== "skipped") return done(j.ask);
  }
  return done();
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

// The agent's turn, once the person has answered setup's questions: a step not done yet (a check, Tailscale) is
// judged again, so it ticks off live and setup carries on without anyone pressing anything.
export async function resumeSetup(a: Agent, h: SetupHost, b: Binding, version: string): Promise<void> {
  const s = a.model.install.setup;
  // Only once the person has answered what setup asks them (what it offers, the account, the whole-Mac account).
  if (a.model.install.state !== "setting-up" || (["offers", "account", "whole-mac"] as const).some((x) => !["done", "skipped"].includes(s[x].state)) || (passes.get(a)?.open ?? 0) > 0) return;
  await setupPass(a, h, b, version, {});
}

export const steps = (a: Agent): StepView[] => SETUP_STEPS.map((s) => ({ step: s, ...a.model.install.setup[s] }));

// What each offered service needs, judged on the agent's turn, so it ticks off by itself: Tart downloads while
// setup goes on, and GitHub ticks off once it's connected. One judging of each at a time; one waiting on the
// person is judged again every 15 s, a failed one each minute. GitHub is read again each minute once met too, as
// nothing else tells taskbox its installation changed (repositories, uninstalled, suspended); force reads it now,
// when the person looks (the recheck op). Each judging is recorded with its time, even when nothing changed.
const AGAIN_MS: Record<Need, Partial<Record<NeedState, number>>> = {
  tools: { "waiting-on-you": 15_000, failed: 60_000, done: Infinity },
  // While GitHub's page is open in the browser the connect has the word (RQ3): only a forced read goes ahead.
  github: { "waiting-on-you": 15_000, failed: 60_000, done: 60_000, "waiting-for-browser": Infinity, created: Infinity },
};
// GitHub met, then a read that failed by itself (not reached, a server error): the need stays met, and warm VMs
// stay up, until this many such reads in a row. A short outage is quiet; a long one shows as Error.
export const GITHUB_BLIPS = 3;
const judging = new WeakMap<Agent, { busy: Map<Need, Promise<void>>; tried: Partial<Record<Need, number>>; blips: number }>();
export async function resumeNeeds(a: Agent, h: SetupHost, now: number, force: readonly Need[] = []): Promise<void> {
  const m = a.model;
  if (!m.install.account || !["setting-up", "installed"].includes(m.install.state)) return;
  const o = m.settings.offers;
  const j = judging.get(a) ?? { busy: new Map<Need, Promise<void>>(), tried: {}, blips: 0 };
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
        if (need === "tools") return put(need, await h.tools(o));
        const r = await h.github((p) => put(need, p));
        if (r.blip && a.model.settings.needs.github.state === "done" && ++j.blips < GITHUB_BLIPS) {
          if (j.blips === 1) a.d.log(say("need.github-blip", { why: r.detail, n: GITHUB_BLIPS }));
          return;
        }
        if (!r.blip) j.blips = 0;
        put(need, { state: r.state, detail: r.detail });
      })().finally(() => j.busy.delete(need));
      j.busy.set(need, run);
      return run;
    }),
  );
}
