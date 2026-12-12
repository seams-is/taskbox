// The declared transitions of the stored dimensions, as one plain table. Each row has its spec id, the trigger
// (an event, a turn of the clock, or a cascade from another row), the states it leaves, the state it reaches,
// a guard that may refuse with a reason, and a run that writes the row's data and returns its effects.
// Rows that keep the state (".x" ids) change data only, such as a lease renewed or a peer's latest read.
import { say } from "../copy/copy.ts";
import { blockedBy, failingNow, reasonText, load, lowered, loweredText, needText, OFFER_NAMES, room, unmet } from "./computed.ts";
import type { Code } from "./engine.ts";
import { cutOff } from "./observed.ts";
import {
  BUCKETS_MAX, DAY_MS, EXPIRE_MAX_DAYS, HISTORY_MAX_DAYS, STORE_KEPT_MS, WIND_DOWN_DAYS, WIND_DOWN_MAX_DAYS,
  ASK_MS, CODE_MS, CONNECT_CHECK_MS, CONNECT_MS, ENDING_MS, FILES_KEPT_MS, JOB_MAX_MS, KEPT_MAX, LOST_MS, NO_ROOM_MAX_MS, NO_ROOM_MS, KEPT_MS, PRIVATE_FILES_KEPT_MS, RUN_LEASE_MS, SERVICE_CHECK_MS, SERVICE_CLOSING_MS, SERVICE_MAX_MS, SERVICE_MIN_MS, SERVICE_START_MS, START_MS,
} from "./time.ts";
import type { BucketSpec, BucketState, Effect, Event, EventType, Item, ItemSpec, ItemState, JobProgress, Model, Need, NeedState, Service, ServiceSpec, ServiceState, SetupStep, StepState, StorageState } from "./types.ts";
import { ACTIVE, BUCKET_ID, BUCKET_LEVELS, CONNECTING, FINAL, isCommand, isFinal, isOpenService, ITEM, JOB_STEP_STATES, NEED_STATES, NEEDS, QUEUED_MAX, RANDOM_ID, SERVICE_EXITS, SETUP_AFTER, SETUP_STEPS, STEP_NAME_MAX, STEP_STATES, STEPS_MAX, VM_MEMORY_MIN_GB, WORK_KINDS } from "./types.ts";

type Trigger = EventType | "cascade";
export type RowDim = "install" | "setup" | "need" | "admission" | "item" | "service" | "warm" | "pairing" | "storage" | "bucket" | "box";
export interface Cascade {
  to: "done" | "failed" | "cancelled" | "closed";
  reason: string;
}
export interface Ctx {
  m: Model; // the draft: a row writes its data here
  e: Event;
  now: number;
  key: string; // the item id, VM, peer or setup step the row acts on; "" for the box
  data?: Cascade;
  out: Effect[];
  go: (id: string, key: string, data?: Cascade) => void; // fire another declared row
}
// A guard's refusal: its words, and a code when a caller acts on it (engine.ts CODES). late: a fact that came
// after what it reports on had moved on (a connect's answer after a newer one began): expected, never a bug.
export type Why = string | { why: string; code?: Code; late?: true };
export interface Row {
  id: string;
  dim: RowDim;
  on: readonly Trigger[];
  from: readonly string[];
  to: string | ((c: Ctx) => string);
  reaches?: readonly string[]; // a "to" worked out as the row fires: every state it may give (test/engine-random checks it)
  guard?: (c: Ctx) => Why | undefined;
  run?: (c: Ctx) => void;
}

type Of<T extends EventType> = Extract<Event, { type: T }>;
const E = <T extends EventType>(c: Ctx) => c.e as Of<T>;
const who = (c: Ctx) => (isCommand(c.e) ? c.e.by.mac : "taskbox");
const item = (c: Ctx) => c.m.items[c.key]!;
// Only from this Mac itself, never from a paired Mac: what it offers, removal and pairing.
const here = (why: string) => (c: Ctx) => (isCommand(c.e) && c.e.by.mac === c.m.self.name ? undefined : why);
// A row whose "to" is KEEP leaves the state as it is and changes data only.
export const KEEP = "=";

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// Ids taskbox gives its own: a warm VM is tb-warm-HEX, and the GitHub job it takes gh-warm-HEX (work/vm.ts). No
// job or service sent here may take one, so none shares a VM name or an id with GitHub's runners. Any case: the
// disk under Tart's VMs ignores it.
const RESERVED_ID = /^(gh|warm)-/i;
// A macOS short name, as the pkg's postinstall takes one: never anything a shell or a path reads as more.
export const ACCOUNT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const ALL_INSTALL = ["not-installed", "setting-up", "installed", "removing"];
const ALL_ITEM: readonly ItemState[] = ITEM;
const takesWork = (m: Model) => m.install.state === "installed";
const activeItems = (m: Model) => Object.values(m.items).filter((i) => ACTIVE.includes(i.state));
export const openServices = (m: Model) => Object.values(m.services).filter((s) => isOpenService(s.state));
// What runs: an agent restart waits for it, and removal ends it first.
export const busyWith = (m: Model) => activeItems(m).length + openServices(m).length;

export function stateOf(m: Model, dim: RowDim, key: string): string {
  switch (dim) {
    case "install":
      return m.install.state;
    case "setup":
      return m.install.setup[key as SetupStep]?.state ?? "none";
    case "need":
      return m.settings.needs[key as Need]?.state ?? "none";
    case "admission":
      return m.admission.state;
    case "item":
      return m.items[key]?.state ?? "none";
    case "service":
      return m.services[key]?.state ?? "none";
    case "warm":
      return m.warm[key] ? "warm" : "none";
    case "pairing":
      return m.peers[key]?.pairing ?? "not-paired";
    case "storage":
      return m.storage.state;
    case "bucket":
      return m.storage.buckets[key]?.state ?? "none";
    case "box":
      return "box";
  }
}

export function setState(m: Model, dim: RowDim, key: string, to: string, now: number): void {
  switch (dim) {
    case "install":
      m.install.state = to as Model["install"]["state"];
      return;
    case "setup":
      m.install.setup[key as SetupStep].state = to as StepState;
      return;
    case "need":
      m.settings.needs[key as Need].state = to as NeedState;
      return;
    case "admission":
      m.admission.state = to as Model["admission"]["state"];
      return;
    case "item": {
      const it = m.items[key];
      if (!it) return;
      if (it.state !== to) it.since = now;
      it.state = to as ItemState;
      if (isFinal(it.state)) delete it.lease;
      return;
    }
    case "service": {
      const sv = m.services[key];
      if (!sv) return;
      if (sv.state !== to) sv.since = now;
      sv.state = to as ServiceState;
      if (!isOpenService(sv.state)) delete sv.lease;
      return;
    }
    case "warm":
      if (to === "none") delete m.warm[key];
      return;
    case "pairing":
      if (m.peers[key]) m.peers[key]!.pairing = to as Model["peers"][string]["pairing"];
      return;
    case "storage":
      if (m.storage.state !== to) m.storage.since = now;
      m.storage.state = to as StorageState;
      return;
    case "bucket":
      if (to === "none") delete m.storage.buckets[key];
      else if (m.storage.buckets[key]) m.storage.buckets[key]!.state = to as BucketState;
      return;
    case "box":
      return;
  }
}

export const freshSetup = (): Model["install"]["setup"] => Object.fromEntries(SETUP_STEPS.map((s) => [s, { state: "pending" as StepState }])) as Model["install"]["setup"];
// What the shell's judging may say of a need: anything but the connect's own states.
const JUDGED = NEED_STATES.filter((s) => !CONNECTING.includes(s));
export const freshNeeds = (): Model["settings"]["needs"] => Object.fromEntries(NEEDS.map((n) => [n, { state: "pending" as NeedState }])) as Model["settings"]["needs"];

// --- Install ---------------------------------------------------------------------------------------------

// No item and no service runs: what a restart onto a new version of the app waits for. Waiting work doesn't
// hold it: it stays in state, and while the restart is due (facts.restarting) none of it starts.
export const idle = (m: Model) => busyWith(m) === 0;
// Ends every item still open, through its own declared row, as removal or a lost account needs.
function endAll(c: Ctx, cause: "cancel" | "interrupt", reason: string): void {
  for (const it of Object.values(c.m.items)) {
    const via: Record<string, string | undefined> =
      cause === "cancel" ? { asking: "W5", waiting: "W7", starting: "W9", running: "W10" } : { asking: "W5", waiting: "W7", starting: "W14a", running: "W14b", ending: "W14c" };
    const id = via[it.state];
    if (id) c.go(id, it.id, { to: cause === "cancel" || it.state === "asking" || it.state === "waiting" ? "cancelled" : "failed", reason });
  }
  if (cause === "cancel") closeServices(c, "closed", reason);
  else
    // Interrupted: the shell ends what runs itself, so a service is over at once, not closing.
    for (const sv of Object.values(c.m.services)) if (["starting", "live", "closing"].includes(sv.state)) c.go("SV15", sv.id, { to: "failed", reason });
}
// Closes every service that is starting or live, through its own declared row (SV13).
function closeServices(c: Ctx, to: "closed" | "failed", reason: string, only: (s: Service) => boolean = () => true): void {
  for (const sv of Object.values(c.m.services)) if ((sv.state === "starting" || sv.state === "live") && only(sv)) c.go("SV13", sv.id, { to, reason });
}

const installRows: Row[] = [
  {
    id: "I1", dim: "install", on: ["pkg-installed"], from: ["not-installed"],
    to: (c) => (E<"pkg-installed">(c).kept && c.m.install.account ? "installed" : "setting-up"), reaches: ["installed", "setting-up"],
    guard: (c) => (E<"pkg-installed">(c).macos < 26 ? say("install.macos-old") : undefined),
    run: (c) => {
      const e = E<"pkg-installed">(c);
      c.m.install.version = e.version;
      if (e.kept && c.m.install.account) return;
      c.m.install.setup = freshSetup();
      c.m.settings.needs = freshNeeds();
      c.m.install.setup.installer.state = "done";
      c.out.push({ do: "open-setup" });
    },
  },
  // Setup is done once the Mac's own steps are: what a service needs (Tart, GitHub) never holds it.
  {
    id: "I2", dim: "install", on: ["tick"], from: ["setting-up"], to: "installed",
    guard: (c) => {
      if (!c.m.install.account) return "no-account";
      const open = SETUP_STEPS.filter((s) => !["done", "skipped"].includes(c.m.install.setup[s].state));
      return open.length ? `steps-left: ${open.join(", ")}` : undefined;
    },
    run: (c) => {
      c.m.admission = { state: "open", generation: c.m.admission.generation, since: c.now, by: c.m.self.name };
      c.out.push({ do: "announce", what: "installed" });
    },
  },
  {
    id: "I3", dim: "install", on: ["cancel-setup"], from: ["setting-up"], to: "not-installed",
    run: (c) => {
      delete c.m.install.account;
      delete c.m.settings.wholeMac;
      c.m.install.setup = freshSetup();
      c.m.settings.needs = freshNeeds();
      c.out.push({ do: "unregister-agent" }, { do: "delete-own-files" });
    },
  },
  {
    id: "I8", dim: "install", on: ["remove"], from: ["installed"], to: "removing",
    guard: (c) => {
      const e = E<"remove">(c);
      if (e.by.mac !== c.m.self.name) return say("install.remove-here");
      if (!e.by.person) return say("install.remove-person");
      // Storage holds other Macs' data: it closes first, by its own flow (ST rows), and a kept store stays.
      if (c.m.storage.state !== "off" && c.m.storage.state !== "off-kept") return say("storage.close-first", { mac: c.m.self.name });
      const n = busyWith(c.m);
      return n && !E<"remove">(c).now ? (n === 1 ? say("install.remove-running-one") : say("install.remove-running", { n })) : undefined;
    },
    run: (c) => {
      endAll(c, "cancel", say("install.removed-by", { who: who(c) }));
      stopWarm(c, "removing");
      const everything = !!E<"remove">(c).everything;
      c.m.install.removal = { everything };
      c.out.push({ do: "run-removal", everything });
    },
  },
  {
    id: "I9", dim: "install", on: ["removal-done"], from: ["removing"], to: "not-installed",
    guard: (c) => (busyWith(c.m) ? say("install.still-cleaning") : undefined),
    run: (c) => {
      delete c.m.install.account;
      delete c.m.install.removal;
      delete c.m.settings.wholeMac;
      c.m.install.setup = freshSetup();
      c.m.settings.needs = freshNeeds();
      // The app's --remove does the rest: this account's files and keys, the root parts with one admin
      // approval, then the app to the Trash, and it says what was removed and what stays.
      c.out.push({ do: "announce", what: "removed" }, { do: "unregister-agent" });
    },
  },
  {
    id: "I9.step", dim: "install", on: ["removal-step"], from: ["removing"], to: KEEP,
    run: (c) => {
      c.m.install.removal = { everything: !!c.m.install.removal?.everything, step: E<"removal-step">(c).text.slice(0, 200) };
    },
  },
  {
    id: "I11", dim: "install", on: ["set-up-again"], from: ["installed"], to: "setting-up",
    guard: (c) => {
      const e = E<"set-up-again">(c);
      if (e.by.mac !== c.m.self.name || !e.by.person) return say("install.again-person");
      // Only the user now at the Mac, and only once the bound account is gone: never a takeover of a live box.
      if (e.account.uid !== c.m.self.uid || c.m.self.uid === c.m.install.account?.uid || !e.boundAccountGone) return say("install.account-still-here", { name: String(c.m.install.account?.name) });
      return undefined;
    },
    run: (c) => {
      endAll(c, "interrupt", say("install.account-removed"));
      stopWarm(c, say("install.account-removed"));
      delete c.m.install.account;
      delete c.m.settings.wholeMac; // chosen again, beside the new account

      c.m.install.setup = freshSetup();
      c.m.settings.needs = freshNeeds();
      c.m.install.setup.installer.state = "done";
      c.out.push({ do: "open-setup" });
    },
  },
  {
    id: "I.account", dim: "install", on: ["account-read"], from: ["setting-up", "installed"], to: KEEP,
    guard: (c) => {
      const a = E<"account-read">(c).account;
      const b = c.m.install.account;
      if (c.m.install.state === "setting-up") return a.uid === c.m.self.uid ? undefined : say("install.account-not-at-screen");
      return b && b.uid === a.uid && b.guid === a.guid ? undefined : say("install.account-different");
    },
    run: (c) => {
      // Bound by UID and GeneratedUID, never by name: a rename only changes what peers are told.
      c.m.install.account = { ...E<"account-read">(c).account };
    },
  },
  {
    id: "REC", dim: "install", on: ["agent-started"], from: ALL_INSTALL, to: KEEP,
    // Recovery at every agent start. W14 fires beside it; this re-asks the shell for the idempotent step the
    // stored state is part way through, and sweeps. An update (Sparkle) or a pkg replaced the app: the version
    // that starts is the one installed.
    run: (c) => {
      if (c.m.install.state === "removing") c.out.push({ do: "run-removal", everything: !!c.m.install.removal?.everything });
      c.m.install.version = E<"agent-started">(c).version;
      for (const w of Object.keys(c.m.warm)) if (!E<"agent-started">(c).alive.includes(w)) c.go("WV2", w);
      c.out.push({ do: "delete-stale-runners" });
      sweep(c);
    },
  },
];

// The VM leak sweep: stop taskbox-named VMs that no open item or warm VM owns. Never touches the person's own.
export function sweep(c: Ctx): void {
  const owned = new Set([...Object.values(c.m.items).filter((i) => !isFinal(i.state)).map((i) => i.vm), ...openServices(c.m).map((s) => s.vm), ...Object.keys(c.m.warm)]);
  for (const v of c.m.facts.vms) if (v.taskbox && !owned.has(v.name)) c.out.push({ do: "stop-vm", vm: v.name, why: say("vm.leak") });
}

// --- Connect GitHub --------------------------------------------------------------------------------------

// Connect GitHub, at this Mac only: GitHub's page to make the App opens in the person's browser (waiting-for-browser),
// GitHub sends the App back and taskbox checks it (created), and once it is kept the GitHub need is judged as ever
// (doing, then waiting-on-you until the person installs it, then done). Asked again, a connect starts over; its
// facts name the connect they belong to, so an earlier one's are refused.
const GITHUB_ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const gh = (c: Ctx) => c.m.settings.needs.github;
const ours = (c: Ctx): Why | undefined => (gh(c).attempt === E<"connect-back" | "connect-made" | "connect-failed">(c).attempt ? undefined : { why: "earlier-connect", late: true });
// The connect ends, here or the way it failed: its lease and attempt go with it. A failure waits for the person.
// last: the connect that ended, so its own answer, come too late, still counts (GH3 from failed).
const ended = (c: Ctx, detail: string, failed = false) => {
  const { attempt, until: _u, connectFailed: _f, ...rest } = gh(c);
  c.m.settings.needs.github = { ...rest, detail, ...(attempt !== undefined ? { last: attempt } : {}), ...(failed ? { connectFailed: true as const } : {}) };
};
function failedText(c: Ctx): string {
  const e = E<"connect-failed">(c);
  const org = gh(c).org!;
  switch (e.reason) {
    case "timeout":
      return say("connect.timeout", { org });
    case "unreachable":
      return say("connect.unreachable", { app: e.app, why: e.why, org });
    case "refused":
      return say("connect.refused", { app: e.app, why: e.why, org });
    case "wrong-account":
      return say("connect.wrong-account", { app: e.app, owner: e.owner, org });
  }
}
function connectRows(): Row[] {
  return [
    {
      id: "GH1", dim: "need", on: ["connect-github"], from: NEED_STATES, to: "waiting-for-browser",
      guard: (c) => {
        const org = E<"connect-github">(c).org;
        if (c.key !== "github") return "not-github";
        if (!c.m.install.account) return say("install.not-set-up");
        if (!c.m.settings.offers.github) return say("connect.not-offered");
        return GITHUB_ORG.test(org) ? undefined : say("connect.bad-org", { org: org.slice(0, 60) });
      },
      run: (c) => {
        const org = E<"connect-github">(c).org;
        const { connectFailed: _f, ...was } = gh(c);
        c.m.settings.needs.github = { ...was, org, attempt: c.now, until: c.now + CONNECT_MS, detail: say("connect.browser", { org }) };
        c.out.push({ do: "connect-github", org, attempt: c.now });
      },
    },
    {
      id: "GH2", dim: "need", on: ["connect-back"], from: ["waiting-for-browser"], to: "created", guard: ours,
      run: (c) => void Object.assign(gh(c), { until: c.now + CONNECT_CHECK_MS, detail: say("connect.checking") }),
    },
    { id: "GH3", dim: "need", on: ["connect-made"], from: CONNECTING, to: "doing", guard: ours, run: (c) => ended(c, say("connect.made", { app: E<"connect-made">(c).slug })) },
    // The App came back and was kept just after the connect timed out (GH5): it is GitHub's answer all the same.
    {
      id: "GH3", dim: "need", on: ["connect-made"], from: ["failed"], to: "doing",
      guard: (c) => (gh(c).connectFailed && gh(c).last === E<"connect-made">(c).attempt ? undefined : { why: "earlier-connect", late: true }),
      run: (c) => ended(c, say("connect.made", { app: E<"connect-made">(c).slug })),
    },
    { id: "GH4", dim: "need", on: ["connect-failed"], from: CONNECTING, to: "failed", guard: ours, run: (c) => ended(c, failedText(c), true) },
    // The lease ran out: the browser never sent the App back, or checking it took too long.
    {
      id: "GH5", dim: "need", on: ["tick"], from: CONNECTING, to: "failed",
      guard: (c) => (c.now >= (gh(c).until ?? 0) ? undefined : "lease-current"),
      run: (c) => ended(c, gh(c).state === "created" ? say("connect.slow", { org: gh(c).org! }) : say("connect.timeout", { org: gh(c).org! }), true),
    },
    // taskbox restarted: the page that waited for GitHub went with it.
    { id: "GH6", dim: "need", on: ["agent-started"], from: CONNECTING, to: "failed", guard: (c) => (c.key === "github" ? undefined : "not-github"), run: (c) => ended(c, say("connect.restarted", { org: gh(c).org! }), true) },
    // The Mac slept: the connect's time moves on by it, as the shell's own wait does.
    {
      id: "GH.woke", dim: "need", on: ["woke"], from: CONNECTING, to: KEEP,
      guard: (c) => asleep(c) ?? (c.key === "github" ? undefined : "not-github"),
      // Never past the browser's time from now: a clock set back before the sleep mustn't stretch it further.
      run: (c) => void (gh(c).until = Math.min(gh(c).until! + E<"woke">(c).slept, c.now + CONNECT_MS)),
    },
  ];
}

// --- Setup steps -----------------------------------------------------------------------------------------

// A step may stay where it is with a new detail (what it waits for, or why it failed, changed); done is final.
const STEP_MOVES: Record<StepState, StepState[]> = {
  pending: ["doing", "waiting-on-you", "failed", "done", "skipped"],
  doing: ["doing", "waiting-on-you", "failed", "done", "skipped"],
  "waiting-on-you": ["doing", "waiting-on-you", "failed", "done", "skipped"],
  failed: ["doing", "waiting-on-you", "failed", "done", "skipped"],
  done: [],
  // A skipped step is judged again when what skipped it changes (Host work turned on: the whole-Mac account).
  skipped: ["doing", "waiting-on-you", "failed", "skipped", "done"],
};
const setupRows: Row[] = [
  {
    id: "SU", dim: "setup", on: ["setup-step"], from: ["pending", "doing", "waiting-on-you", "failed", "done", "skipped"], to: (c) => E<"setup-step">(c).state, reaches: STEP_STATES,
    guard: (c) => {
      const e = E<"setup-step">(c);
      if (c.m.install.state !== "setting-up") return say("setup.not-setting-up");
      if (e.step === "account" && e.state === "done" && !c.m.install.account) return say("setup.confirm-account");
      if (e.step === "whole-mac" && e.state === "done" && !c.m.settings.wholeMac) return say("whole.choose");
      if (e.step === "whole-mac" && e.state === "skipped" && c.m.settings.offers.host) return say("whole.choose");
      // A step starts only once the steps it comes after are done or skipped (SETUP_AFTER).
      const open = SETUP_AFTER[e.step].filter((s) => !["done", "skipped"].includes(c.m.install.setup[s].state));
      if (e.state !== "pending" && c.m.install.setup[e.step].state === "pending" && open.length) return say("setup.out-of-order", { step: e.step, before: open.join(", ") });
      return STEP_MOVES[c.m.install.setup[e.step].state].includes(e.state) ? undefined : say("setup.cant-move", { step: e.step, from: c.m.install.setup[e.step].state, to: e.state });
    },
    run: (c) => {
      const d = E<"setup-step">(c).detail;
      c.m.install.setup[E<"setup-step">(c).step].detail = d;
    },
  },
  // What a service needs, judged by the shell whenever it likes: met, waiting, failed, or met no longer. While
  // GitHub is being connected in the browser, the connect's rows write it instead (RQ3, GH1-GH6).
  // A read after a connect failed keeps the failure's words and its retry until GitHub is found connected.
  {
    id: "RQ4", dim: "need", on: ["requirement"], from: ["failed"], to: KEEP,
    guard: (c) => (c.m.settings.needs[E<"requirement">(c).need].connectFailed && E<"requirement">(c).state !== "done" ? undefined : "not-a-failed-connect"),
  },
  {
    id: "RQ", dim: "need", on: ["requirement"], from: JUDGED, to: (c) => E<"requirement">(c).state, reaches: JUDGED,
    guard: (c) => (!c.m.install.account ? say("install.not-set-up") : CONNECTING.includes(E<"requirement">(c).state) ? "connect-only" : undefined),
    run: (c) => {
      const e = E<"requirement">(c);
      if (e.detail) c.m.settings.needs[e.need].detail = e.detail;
      else delete c.m.settings.needs[e.need].detail;
      c.m.settings.needs[e.need].at = c.now;
      delete c.m.settings.needs[e.need].connectFailed;
    },
  },
  // GitHub's side can change while taskbox isn't running (the App uninstalled, its key revoked), and a state
  // saved by an earlier version may carry a "connected" it never proved: each start proves it again before
  // any warm VM starts. Tart is on this Mac, and is checked where it's used.
  {
    id: "RQ2", dim: "need", on: ["agent-started"], from: ["done"], to: "doing",
    guard: (c) => (c.key === "github" ? undefined : "not-github"),
    run: (c) => void (c.m.settings.needs.github.detail = say("need.github-checking")),
  },
  // A read of GitHub that lands while the connect is under way changes nothing: the connect has the word until it ends.
  { id: "RQ3", dim: "need", on: ["requirement"], from: CONNECTING, to: KEEP },
  ...connectRows(),
];

// --- Admission -------------------------------------------------------------------------------------------

const pause = (c: Ctx) => {
  c.m.admission = { ...c.m.admission, generation: c.m.admission.generation + 1, since: c.now, by: who(c) };
  stopWarm(c, "paused");
};
const pausable = (c: Ctx) => (takesWork(c.m) ? undefined : say("install.not-set-up"));
// Pause cancels only what runs: waiting items stay queued while paused.
const endRunning = (c: Ctx) => {
  for (const it of Object.values(c.m.items)) if (it.state === "starting" || it.state === "running") c.go(it.state === "starting" ? "W9" : "W10", it.id, { to: "cancelled", reason: say("admission.paused-now", { who: who(c) }) });
  closeServices(c, "closed", say("admission.paused-now", { who: who(c) }));
};
const admissionRows: Row[] = [
  { id: "A1", dim: "admission", on: ["pause"], from: ["open"], to: "paused", guard: pausable, run: pause },
  { id: "A2", dim: "admission", on: ["pause-now"], from: ["open"], to: "paused", guard: pausable, run: (c) => {
      pause(c);
      endRunning(c);
    },
  },
  { id: "A3", dim: "admission", on: ["pause-now"], from: ["paused"], to: "paused", guard: pausable, run: (c) => {
      pause(c);
      endRunning(c);
    },
  },
  {
    id: "A4", dim: "admission", on: ["resume"], from: ["paused"], to: "open",
    guard: (c) => (E<"resume">(c).generation === c.m.admission.generation ? undefined : say("admission.paused-again", { by: c.m.admission.by })),
    run: (c) => {
      c.m.admission = { ...c.m.admission, since: c.now, by: who(c) };
    },
  },
];

// --- Items -----------------------------------------------------------------------------------------------

function accepts(m: Model, s: ItemSpec, from: string): string | undefined {
  if (!ID.test(s.id)) return say("item.bad-id");
  if (RESERVED_ID.test(s.id)) return say("item.reserved-id", { id: s.id });
  if (m.services[s.id]) return say("item.id-is-service", { id: s.id });
  if (!takesWork(m)) return say("item.not-set-up");
  const o = m.settings.offers;
  if (s.kind === "host" ? !o.host : s.github ? !o.github : !o.vm) return say("item.not-offered", { what: s.kind === "host" ? say("setting.host") : s.github ? say("setting.github") : say("setting.vm") });
  if (s.wholeMac && (s.kind !== "host" || s.shape !== "workspace")) return say("item.whole-mac-host-only");
  if (s.wholeMac && !m.settings.wholeMac) return say("whole.none", { mac: m.self.name });
  if (!Number.isFinite(s.memoryGB) || s.memoryGB < 0) return say("item.bad-memory");
  if (s.kind !== "host" && s.memoryGB < VM_MEMORY_MIN_GB) return say("bounds.vm-memory", { min: VM_MEMORY_MIN_GB });
  if (s.secrets && (o.noSecrets || s.noSecrets)) return say("item.no-secrets");
  // A chosen id could say what the job is about, and every Mac sees it.
  if (o.private && !RANDOM_ID.test(s.id)) return say("item.private-random-id", { mac: m.self.name });
  if (from !== m.self.name && Object.values(m.items).filter((i) => i.from === from && (i.state === "asking" || i.state === "waiting")).length >= QUEUED_MAX)
    return say("bounds.queue-full", { peer: from, me: m.self.name, max: QUEUED_MAX });
  return undefined;
}
// Host work, the whole Mac included, from a paired Mac waits for a person here only when this Mac asks first.
const needsPerson = (m: Model, s: ItemSpec, from: string) => m.settings.offers.ask && s.kind === "host" && from !== m.self.name;
const create = (c: Ctx, s: ItemSpec, from: string): Item => {
  const it: Item = { ...s, state: "waiting", holder: c.m.self.name, from, queuedAt: c.now, since: c.now, ran: false };
  // A box that makes every job private makes this one so; a job the sender made private stays so either way.
  if (s.private || c.m.settings.offers.private) it.private = true;
  else delete it.private;
  c.m.items[s.id] = it;
  return it;
};
// Each kind of work starts only while its own offer is on: host work needs host work, a GitHub job GitHub jobs, and
// anything else (a VM job, a service) VM work. Turning one off holds what is queued of it.
const offered = (o: Model["settings"]["offers"], it: Pick<Item, "kind" | "github">) => (it.kind === "host" ? o.host : it.github ? o.github : o.vm);
export function canStart(m: Model, it: Pick<Item, "kind" | "memoryGB" | "github" | "wholeMac">, now: number): string | undefined {
  if (m.install.state !== "installed") return say("item.wait-not-installed");
  if (m.facts.quitting) return QUITTING;
  if (m.facts.restarting) return say("item.wait-restart");
  if (m.admission.state === "paused") return say("item.wait-paused");
  if (failingNow(m, now)) return say("item.wait-failing");
  const b = blockedBy(m, it);
  if (b) return say("item.wait-blocked", { check: b });
  if (!offered(m.settings.offers, it)) return say("item.wait-not-offered");
  const need = unmet(m, it);
  if (need) return say("item.wait-setup", { offer: OFFER_NAMES[it.github ? "github" : "vm"], need: needText(m, need) });
  return room(m, it);
}
const toEnding = (c: Ctx, to: Cascade["to"], reason: string) => {
  const it = item(c);
  delete it.doing;
  it.ending = { to: to === "closed" ? "cancelled" : to, reason };
  it.lease = c.now + ENDING_MS;
  c.out.push({ do: "clean-up", id: it.id });
};
const finish = (c: Ctx, reason: string) => {
  const it = item(c);
  delete it.noRoom;
  // Its room is free again: work held for room is tried at once.
  for (const w of Object.values(c.m.items)) if (w.state === "waiting" && w.noRoom) w.noRoom.until = c.now;
  it.reason = reason;
  // A step still open as the job ends another way (cancelled, timed out, lost) is shown as stopped there.
  for (const s of it.progress?.steps ?? []) if (s.state === "doing") Object.assign(s, { state: "stopped", end: c.now });
  delete it.ending;
  if (it.from !== c.m.self.name && it.from !== "github") c.out.push({ do: "tell", mac: it.from, id: it.id, text: reason });
};
// An item is cancelled, ended or moved only by the Mac that placed it, or by the box that holds it.
// Held after the executor found no room (W15), until its time is up or room frees.
export const noRoomYet = (it: Item, now: number) => (it.noRoom && now < it.noRoom.until ? say("item.wait-no-room", { why: it.noRoom.why }) : undefined);
const mayCancel = (c: Ctx) => (who(c) === item(c).from || who(c) === c.m.self.name ? undefined : say("item.only-sender", { from: item(c).from, id: c.key, me: c.m.self.name, type: c.e.type }));
const endTo = (to: Cascade["to"]) => (c: Ctx) => (item(c).ending?.to === to ? undefined : "other-outcome");
const pastLease = (c: Ctx) => (item(c).lease !== undefined && c.now > item(c).lease! ? undefined : "lease-current");
// The Mac slept: a sleep is some time. Each deadline that was running moves on by it (W.woke, SV.woke).
const asleep = (c: Ctx) => (Number.isFinite(E<"woke">(c).slept) && E<"woke">(c).slept > 0 ? undefined : "no-sleep");
const newestRunning = (m: Model) => Object.values(m.items).filter((i) => i.state === "running").sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];

const itemRows: Row[] = [
  {
    id: "W1", dim: "item", on: ["submit"], from: ["none"], to: "asking",
    guard: (c) => accepts(c.m, E<"submit">(c).item, who(c)) ?? (needsPerson(c.m, E<"submit">(c).item, who(c)) ? undefined : "allowed"),
    run: (c) => {
      const it = create(c, E<"submit">(c).item, who(c));
      it.lease = c.now + ASK_MS;
      c.out.push({ do: "ask-approval", id: it.id });
    },
  },
  {
    id: "W2", dim: "item", on: ["submit"], from: ["none"], to: "waiting",
    guard: (c) => accepts(c.m, E<"submit">(c).item, who(c)),
    run: (c) => void create(c, E<"submit">(c).item, who(c)),
  },
  {
    // The same id again returns the same item: a lost reply is retried safely.
    id: "W2.x", dim: "item", on: ["submit"], from: ALL_ITEM, to: KEEP,
    guard: (c) => (item(c).from === who(c) ? undefined : say("item.id-taken", { id: c.key })),
  },
  {
    // Only from this Mac's own person (SENDERS: approve and deny are here-only): never the Mac that sent the job.
    id: "W3", dim: "item", on: ["approve"], from: ["asking"], to: "waiting",
    guard: (c) => (E<"approve">(c).by.person ? undefined : say("item.approve-person")),
    run: (c) => {
      item(c).approvedBy = who(c);
      delete item(c).lease;
    },
  },
  {
    // Asking first turned off here (or an update from when every Mac asked): pairing is the consent.
    id: "W3", dim: "item", on: ["tick"], from: ["asking"], to: "waiting",
    guard: (c) => (c.m.settings.offers.ask ? "asks-first" : undefined),
    run: (c) => void delete item(c).lease,
  },
  { id: "W4", dim: "item", on: ["deny"], from: ["asking"], to: "denied", guard: (c) => (E<"deny">(c).by.person ? undefined : say("item.deny-person")), run: (c) => finish(c, say("item.denied-by", { who: who(c) })) },
  { id: "W4", dim: "item", on: ["tick"], from: ["asking"], to: "denied", guard: pastLease, run: (c) => finish(c, say("item.no-answer")) },
  { id: "W5", dim: "item", on: ["cancel"], from: ["asking"], to: "cancelled", guard: mayCancel, run: (c) => finish(c, say("item.withdrawn", { who: who(c) })) },
  { id: "W5", dim: "item", on: ["cascade"], from: ["asking"], to: "cancelled", run: (c) => finish(c, c.data!.reason) },
  { id: "W7", dim: "item", on: ["cancel"], from: ["waiting"], to: "cancelled", guard: mayCancel, run: (c) => finish(c, say("item.cancelled", { who: who(c) })) },
  {
    id: "W7", dim: "item", on: ["move"], from: ["waiting", "asking"], to: "cancelled",
    guard: (c) => mayCancel(c) ?? (E<"move">(c).to === c.m.self.name ? say("item.move-here") : undefined),
    run: (c) => finish(c, say("item.moved", { mac: E<"move">(c).to })),
  },
  { id: "W7", dim: "item", on: ["cascade"], from: ["waiting"], to: "cancelled", run: (c) => finish(c, c.data!.reason) },
  {
    id: "W6", dim: "item", on: ["tick"], from: ["waiting"], to: "starting",
    guard: (c) => canStart(c.m, item(c), c.now) ?? noRoomYet(item(c), c.now),
    run: (c) => {
      const it = item(c);
      it.startedAt = c.now;
      it.lease = c.now + START_MS;
      delete it.reason;
      if (it.kind !== "host") it.vm = `tb-${it.id}`;
      c.out.push({ do: "start-item", id: it.id, ...(it.vm ? { vm: it.vm } : {}) });
    },
  },
  {
    id: "W15", dim: "item", on: ["item-no-room"], from: ["starting"], to: "waiting",
    run: (c) => {
      const it = item(c);
      // Held until room may have changed, so the executor's look and the engine's count can't flap it: logged
      // once per new reason, not at each try.
      const why = (E<"item-no-room">(c).why ?? say("item.outside-vm")).slice(0, 200);
      const tries = (it.noRoom?.tries ?? 0) + 1;
      if (it.noRoom?.why !== why) c.out.push({ do: "log", text: say("item.no-room-yet", { id: it.id, why }) });
      it.noRoom = { why, tries, until: c.now + Math.min(NO_ROOM_MS * 2 ** (tries - 1), NO_ROOM_MAX_MS) };
      it.reason = why;
      delete it.doing;
      delete it.lease;
      delete it.vm;
      delete it.startedAt;
    },
  },
  {
    id: "W8", dim: "item", on: ["item-up"], from: ["starting"], to: "running",
    run: (c) => {
      const it = item(c);
      it.ran = true;
      delete it.doing;
      delete it.noRoom;
      it.lease = c.now + RUN_LEASE_MS;
      if (it.shape === "job") it.deadline = c.now + JOB_MAX_MS;
      // The person here sees another Mac take this whole Mac, and how to end it.
      if (it.wholeMac && it.from !== c.m.self.name)
        c.out.push({ do: "notify", text: say("item.whole-mac-started", { from: it.from, id: it.id }) });
    },
  },
  // A private job's reason is the plain word: the executor's own words (its image, its code) stay in its log.
  { id: "W9", dim: "item", on: ["item-start-failed"], from: ["starting"], to: "ending", run: (c) => toEnding(c, "failed", (!item(c).private && E<"item-start-failed">(c).why) || E<"item-start-failed">(c).reason) },
  { id: "W9", dim: "item", on: ["cancel"], from: ["starting"], to: "ending", guard: mayCancel, run: (c) => toEnding(c, "cancelled", say("item.cancelled", { who: who(c) })) },
  { id: "W9", dim: "item", on: ["tick"], from: ["starting"], to: "ending", guard: pastLease, run: (c) => toEnding(c, "failed", "prestart") },
  { id: "W9", dim: "item", on: ["cascade"], from: ["starting"], to: "ending", run: (c) => toEnding(c, c.data!.to, c.data!.reason) },
  { id: "W10", dim: "item", on: ["item-finished"], from: ["running"], to: "ending", run: (c) => toEnding(c, "done", E<"item-finished">(c).result) },
  { id: "W10", dim: "item", on: ["end"], from: ["running"], to: "ending", guard: mayCancel, run: (c) => toEnding(c, "done", say("item.ended", { who: who(c) })) },
  { id: "W10", dim: "item", on: ["cancel"], from: ["running"], to: "ending", guard: mayCancel, run: (c) => toEnding(c, "cancelled", say("item.cancelled", { who: who(c) })) },
  { id: "W10", dim: "item", on: ["item-over-limit"], from: ["running"], to: "ending", run: (c) => toEnding(c, "failed", E<"item-over-limit">(c).reason) },
  // Its VM, runner or process ended by itself: failed at once with the true reason, not at its lease.
  { id: "W10", dim: "item", on: ["item-lost"], from: ["running"], to: "ending", run: (c) => toEnding(c, "failed", `lost: ${E<"item-lost">(c).reason}`) },
  { id: "W10", dim: "item", on: ["tick"], from: ["running"], to: "ending", guard: pastLease, run: (c) => toEnding(c, "failed", "timed-out") },
  {
    id: "W10", dim: "item", on: ["tick"], from: ["running"], to: "ending",
    // One at a time: the next newest ends only once the last one's cleanup has freed what it could.
    guard: (c) =>
      c.m.facts.failing.includes("disk-hard") && newestRunning(c.m)?.id === c.key && !Object.values(c.m.items).some((i) => i.state === "ending" && i.ending?.reason === "disk") ? undefined : "disk-fine",
    run: (c) => toEnding(c, "failed", "disk"),
  },
  { id: "W10", dim: "item", on: ["cascade"], from: ["running"], to: "ending", run: (c) => toEnding(c, c.data!.to, c.data!.reason) },
  // Cleanup has its own deadline: after it the VM is force-stopped, and the sweep stops it if it survives.
  ...(["W11", "W12", "W13"] as const).flatMap((id, n): Row[] => {
    const to = (["done", "failed", "cancelled"] as const)[n]!;
    return [
      { id, dim: "item", on: ["cleaned-up"], from: ["ending"], to, guard: endTo(to), run: (c) => finish(c, item(c).ending!.reason) },
      {
        id, dim: "item", on: ["tick"], from: ["ending"], to,
        guard: (c) => endTo(to)(c) ?? pastLease(c),
        run: (c) => {
          if (item(c).vm) c.out.push({ do: "force-stop", vm: item(c).vm! });
          finish(c, item(c).ending!.reason);
        },
      },
    ];
  }),
  ...(["W14a", "W14b", "W14c"] as const).flatMap((id, n): Row[] => {
    const from = (["starting", "running", "ending"] as const)[n]!;
    return [
      from === "ending"
        ? {
            // Its outcome was known before the restart: only its cleanup was cut short, and the sweep stops a VM left.
            id, dim: "item", on: ["agent-started"], from: [from], to: (c) => item(c).ending!.to, reaches: ["done", "failed", "cancelled"],
            guard: (c) => (E<"agent-started">(c).alive.includes(c.key) ? "still-running" : undefined),
            run: (c) => finish(c, say("item.cleanup-interrupted", { reason: item(c).ending!.reason })),
          }
        : {
            id, dim: "item", on: ["agent-started"], from: [from], to: "failed",
            guard: (c) => (E<"agent-started">(c).alive.includes(c.key) ? "still-running" : undefined),
            run: (c) => finish(c, "interrupted"),
          },
      { id, dim: "item", on: ["cascade"], from: [from], to: "failed", run: (c) => finish(c, c.data!.reason) },
    ];
  }),
  {
    // Still running through the restart: its executor beats again within a minute, so the time the agent was down
    // never times it out in this very step (W9, W10).
    id: "W14.x", dim: "item", on: ["agent-started"], from: ["starting", "running"], to: KEEP,
    guard: (c) => (E<"agent-started">(c).alive.includes(c.key) && item(c).lease !== undefined ? undefined : "not-alive"),
    run: (c) => {
      const it = item(c);
      it.lease = Math.min(Math.max(it.lease!, c.now + RUN_LEASE_MS), it.deadline ?? Infinity);
    },
  },
  {
    id: "W16", dim: "item", on: ["warm-took-job"], from: ["none"], to: "running",
    guard: (c) => {
      const e = E<"warm-took-job">(c);
      const w = c.m.warm[e.vm];
      if (!w) return say("item.not-warm", { vm: e.vm });
      if (c.m.install.state !== "installed") return say("item.warm-not-taking");
      if (c.m.admission.state === "paused") return say("item.wait-paused");
      // Told to stop already (GitHub jobs off, Quit, a pause): the job GitHub handed it in the meantime isn't taken.
      const unwanted = w.ending ?? warmUnwanted(c.m);
      if (unwanted) return unwanted;
      if (c.m.settings.offers.noSecrets && e.repoUsesSecrets) return say("item.warm-no-secrets");
      return ID.test(e.item.id) ? undefined : say("item.warm-bad-id");
    },
    run: (c) => {
      const e = E<"warm-took-job">(c);
      const w = c.m.warm[e.vm]!;
      delete c.m.warm[e.vm];
      // A GitHub job runs in the warm VM that took it: its kind and size are the VM's, and it is never whole-Mac.
      const { wholeMac: _, ...spec } = e.item;
      const it = create(c, { ...spec, kind: w.kind, github: true, memoryGB: w.memoryGB }, "github");
      it.vm = e.vm;
      it.ran = true;
      it.startedAt = c.now;
      it.lease = c.now + RUN_LEASE_MS;
      it.deadline = c.now + JOB_MAX_MS;
    },
  },
  {
    // GitHub gave a job to a runner this box no longer admits, or under an id already here: stop it rather than run
    // it unadmitted, or let two writers share one item.
    id: "W16.x", dim: "item", on: ["warm-took-job"], from: ["none", ...ALL_ITEM], to: KEEP,
    guard: (c) => (c.m.warm[E<"warm-took-job">(c).vm] ? undefined : say("item.not-a-warm-vm")),
    run: (c) => {
      const vm = E<"warm-took-job">(c).vm;
      delete c.m.warm[vm];
      c.out.push({ do: "stop-vm", vm, why: say("warm.not-admitting") });
    },
  },
  {
    id: "W.beat", dim: "item", on: ["item-beat"], from: ["starting", "running"], to: KEEP,
    guard: (c) => (E<"item-beat">(c).until > c.now ? undefined : say("lease.beat-past")),
    run: (c) => {
      const it = item(c);
      const { until, doing } = E<"item-beat">(c);
      // A job's beats renew it up to its ceiling, never past: then it times out (W10) and is cleaned up.
      it.lease = Math.min(Math.max(it.lease ?? 0, until), it.deadline ?? Infinity);
      if (doing && it.state === "starting") it.doing = doing;
      else if (doing !== undefined) delete it.doing;
    },
  },
  {
    // The Mac slept, and its VMs with it: no item times out for time the Mac slept. One that really ended
    // while it slept fails with its true reason when its executor says so (item-lost), not as timed out.
    // Asking moves on too: nobody could answer this Mac while it slept.
    id: "W.woke", dim: "item", on: ["woke"], from: ["asking", "starting", "running", "ending"], to: KEEP,
    guard: (c) => asleep(c) ?? (item(c).lease === undefined ? "no-lease" : undefined),
    run: (c) => {
      const it = item(c);
      it.lease! += E<"woke">(c).slept;
      if (it.deadline !== undefined) it.deadline += E<"woke">(c).slept;
    },
  },
  {
    // The job's checklist: shown, never stored, and it moves nothing. What a job says about itself changes only
    // what it shows, never its result or its lease.
    id: "W.progress", dim: "item", on: ["item-progress"], from: ["starting", "running", "ending"], to: KEEP,
    guard: (c) => progressProblem(E<"item-progress">(c).progress),
    run: (c) => void (item(c).progress = structuredClone(E<"item-progress">(c).progress)),
  },
  {
    // A finished job's folder (its code, log and outputs) goes 7 days after it ended, a private job's after 24 h;
    // its record stays (B.prune). The shell deletes the folder; a read after that says why it's gone.
    id: "W.files", dim: "item", on: ["tick"], from: FINAL, to: KEEP,
    guard: (c) => (!item(c).filesGone && c.now - item(c).since > filesKeptMs(item(c)) ? undefined : "files-kept"),
    run: (c) => {
      item(c).filesGone = true;
      c.out.push({ do: "remove-folder", id: c.key });
    },
  },
];

export const filesKeptMs = (it: Item) => (it.private ? PRIVATE_FILES_KEPT_MS : FILES_KEPT_MS);

// Why a checklist isn't one the engine takes: the shell cuts it to these limits (work/progress.ts) first.
export function progressProblem(p: JobProgress): string | undefined {
  if (!p || !Array.isArray(p.steps) || p.steps.length > STEPS_MAX) return say("progress.too-many", { max: STEPS_MAX });
  for (const s of p.steps)
    if (typeof s?.name !== "string" || !s.name || s.name.length > STEP_NAME_MAX || !JOB_STEP_STATES.includes(s.state) || !Number.isFinite(s.at) || (s.end !== undefined && !Number.isFinite(s.end)))
      return say("progress.bad-step", { max: STEP_NAME_MAX });
  if (p.more !== undefined && !(Number.isInteger(p.more) && p.more > 0)) return say("progress.bad-more");
  if (p.percent !== undefined && !(Number.isInteger(p.percent) && p.percent >= 0 && p.percent <= 100)) return say("progress.bad-percent");
  if (p.text !== undefined && (typeof p.text !== "string" || p.text.length > STEP_NAME_MAX)) return say("progress.bad-text", { max: STEP_NAME_MAX });
  return undefined;
}

// --- Services (a server in its own Linux VM, reached from outside for a set time) ------------------------

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
function serviceProblem(m: Model, s: ServiceSpec): string | undefined {
  if (!ID.test(s.id)) return say("service.bad-id");
  if (RESERVED_ID.test(s.id)) return say("item.reserved-id", { id: s.id });
  if (m.items[s.id]) return say("service.id-is-item", { id: s.id });
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return say("service.bad-port");
  if (!Number.isFinite(s.memoryGB) || s.memoryGB <= 0) return say("service.bad-memory");
  if (!Number.isFinite(s.forMs) || s.forMs < SERVICE_MIN_MS || s.forMs > SERVICE_MAX_MS) return say("service.bad-time");
  if (!SERVICE_EXITS.includes(s.exit)) return say("service.bad-exit", { exits: SERVICE_EXITS.join(", ") });
  if (s.exit === "cloudflare-named" && !(s.domain && HOSTNAME.test(s.domain) && s.token)) return say("service.domain-needs");
  if (s.exit === "cloudflare-quick" && (s.domain || s.token)) return say("service.quick-no-domain");
  if (s.token && (m.settings.offers.noSecrets || s.noSecrets)) return say("service.no-secrets");
  return undefined;
}
const svc = (c: Ctx) => c.m.services[c.key]!;
const closeTo = (c: Ctx, to: "closed" | "failed", reason: string) => {
  const sv = svc(c);
  delete sv.doing;
  delete sv.counted;
  sv.ending = { to, reason };
  sv.lease = c.now + SERVICE_CLOSING_MS;
  c.out.push({ do: "close-service", id: sv.id });
};
const closedAs = (c: Ctx) => {
  const sv = svc(c);
  sv.reason = sv.ending!.reason;
  delete sv.ending;
  if (sv.from !== c.m.self.name) c.out.push({ do: "tell", mac: sv.from, id: sv.id, text: sv.reason });
};
// The time it asked for is time live: what Starting takes (an image's download, say) is given back to it.
// Never more than its 24 h from now, whatever the clock did meanwhile.
const credit = (c: Ctx) => {
  const sv = svc(c);
  sv.until = Math.min(sv.until + c.now - (sv.counted ?? sv.startedAt), c.now + SERVICE_MAX_MS);
  sv.counted = c.now;
};
const svcPastLease = (c: Ctx) => (svc(c).lease !== undefined && c.now > svc(c).lease! ? undefined : "lease-current");
const OPEN: readonly ServiceState[] = ["starting", "live"];
// A service is extended or closed only by the Mac that asked for it, or by the box that runs it.
const mayClose = (c: Ctx) => {
  const from = svc(c).from;
  const me = c.m.self.name;
  if (who(c) === from || who(c) === me) return undefined;
  return from === me ? say("service.only-starter", { id: c.key, from, type: c.e.type }) : say("service.only-starter-or", { id: c.key, from, me, type: c.e.type });
};

const serviceRows: Row[] = [
  {
    // No waiting: like ngrok, a service starts now or says why not.
    id: "SV1", dim: "service", on: ["serve"], from: ["none"], to: "starting",
    guard: (c) => {
      const s = E<"serve">(c).service;
      const why = serviceProblem(c.m, s);
      if (why) return why;
      const no = canStart(c.m, { kind: "linux", memoryGB: s.memoryGB }, c.now);
      return no ? say("service.cant-start", { me: c.m.self.name, why: no }) : undefined;
    },
    run: (c) => {
      const s = E<"serve">(c).service;
      const sv: Service = { ...s, state: "starting", holder: c.m.self.name, from: who(c), since: c.now, startedAt: c.now, until: c.now + s.forMs, vm: `tb-${s.id}`, lease: c.now + SERVICE_START_MS };
      c.m.services[s.id] = sv;
      c.out.push({ do: "start-service", id: sv.id, vm: sv.vm });
    },
  },
  {
    // Live only once a check from outside reached the server through its URL.
    id: "SV2", dim: "service", on: ["service-live"], from: ["starting"], to: "live",
    guard: (c) => (/^https:\/\/[^\s/]+\/?$/.test(E<"service-live">(c).url) ? undefined : say("service.bad-url")),
    run: (c) => {
      const sv = svc(c);
      credit(c);
      delete sv.counted;
      sv.url = E<"service-live">(c).url;
      delete sv.doing;
      sv.checkedAt = c.now;
      sv.lease = c.now + SERVICE_CHECK_MS;
    },
  },
  {
    // Each later check: a pass renews the lease; a fail leaves it to run out. One that couldn't leave this Mac
    // (no internet here) isn't counted: the lease is kept from running out, as for a sleep, so a service fails
    // only once checks run again and still don't reach it. Its lifetime still ends it (SV6).
    id: "SV3", dim: "service", on: ["service-check"], from: ["live", "closing"], to: KEEP,
    run: (c) => {
      const sv = svc(c);
      const e = E<"service-check">(c);
      if (sv.state !== "live") return;
      if (e.ok) sv.checkedAt = c.now;
      if (e.ok || e.offline) sv.lease = c.now + SERVICE_CHECK_MS;
    },
  },
  {
    id: "SV4", dim: "service", on: ["extend"], from: OPEN, to: KEEP,
    guard: (c) => {
      const no = mayClose(c);
      if (no) return no;
      const ms = E<"extend">(c).forMs;
      if (!Number.isFinite(ms) || ms <= 0) return say("service.extend-some");
      return svc(c).until + ms - c.now > SERVICE_MAX_MS ? say("service.extend-less") : undefined;
    },
    run: (c) => {
      svc(c).until += E<"extend">(c).forMs;
    },
  },
  { id: "SV5", dim: "service", on: ["close"], from: OPEN, to: "closing", guard: mayClose, run: (c) => closeTo(c, "closed", say("service.closed-by", { who: who(c) })) },
  { id: "SV.wait", dim: "service", on: ["tick"], from: ["starting"], to: KEEP, guard: (c) => (c.now > (svc(c).counted ?? svc(c).startedAt) ? undefined : "counted-to-now"), run: credit },
  { id: "SV6", dim: "service", on: ["tick"], from: OPEN, to: "closing", guard: (c) => (c.now >= svc(c).until ? undefined : "time-left"), run: (c) => closeTo(c, "closed", say("service.time-out")) },
  { id: "SV7", dim: "service", on: ["tick"], from: ["starting"], to: "closing", guard: svcPastLease, run: (c) => closeTo(c, "failed", say("service.never-live")) },
  { id: "SV8", dim: "service", on: ["tick"], from: ["live"], to: "closing", guard: svcPastLease, run: (c) => closeTo(c, "failed", say("service.stopped-answering")) },
  {
    id: "SV.beat", dim: "service", on: ["service-beat"], from: ["starting"], to: KEEP,
    guard: (c) => (E<"service-beat">(c).until > c.now ? undefined : say("lease.beat-past")),
    run: (c) => {
      const sv = svc(c);
      const { until, doing } = E<"service-beat">(c);
      sv.lease = until;
      if (doing) sv.doing = doing;
      else if (doing !== undefined) delete sv.doing;
    },
  },
  // The Mac slept: its outside checks and deadlines move on by the sleep. Its lifetime doesn't: a service closes
  // at its time and never later (invariant 15), so one whose time passed while the Mac slept closes now (SV6).
  { id: "SV.woke", dim: "service", on: ["woke"], from: ["starting", "live", "closing"], to: KEEP, guard: (c) => asleep(c) ?? (svc(c).lease === undefined ? "no-lease" : undefined), run: (c) => void (svc(c).lease! += E<"woke">(c).slept) },
  { id: "SV9", dim: "service", on: ["service-start-failed"], from: ["starting"], to: "closing", run: (c) => closeTo(c, "failed", E<"service-start-failed">(c).reason) },
  { id: "SV10", dim: "service", on: ["service-lost"], from: OPEN, to: "closing", run: (c) => closeTo(c, "failed", `lost: ${E<"service-lost">(c).reason}`) },
  {
    id: "SV11", dim: "service", on: ["service-closed"], from: ["closing"], to: (c) => svc(c).ending!.to, reaches: ["closed", "failed"],
    run: closedAs,
  },
  {
    // Cleanup has its own deadline: then the VM is force-stopped, and the sweep stops it if it survives.
    id: "SV12", dim: "service", on: ["tick"], from: ["closing"], to: (c) => svc(c).ending!.to, reaches: ["closed", "failed"], guard: svcPastLease,
    run: (c) => {
      c.out.push({ do: "force-stop", vm: svc(c).vm });
      closedAs(c);
    },
  },
  { id: "SV13", dim: "service", on: ["cascade"], from: OPEN, to: "closing", run: (c) => closeTo(c, c.data!.to === "closed" ? "closed" : "failed", c.data!.reason) },
  {
    // Its Mac's taskbox was put in the Trash or its account removed: the process that held it is ending, so it fails at once.
    id: "SV15", dim: "service", on: ["cascade"], from: [...OPEN, "closing"], to: "failed",
    run: (c) => {
      svc(c).ending = { to: "failed", reason: c.data!.reason };
      closedAs(c);
    },
  },
  {
    // At agent start: a service whose VM is gone was interrupted. Its token went with the old process.
    id: "SV14", dim: "service", on: ["agent-started"], from: ["starting", "live", "closing"], to: (c) => svc(c).ending?.to ?? "failed", reaches: ["closed", "failed"],
    guard: (c) => (E<"agent-started">(c).alive.includes(c.key) ? "still-running" : undefined),
    run: (c) => {
      const sv = svc(c);
      sv.ending = { to: "failed", reason: sv.ending?.reason ?? "interrupted" };
      closedAs(c);
    },
  },
];

// --- Warm VMs (they hold capacity; GitHub turns one into an item, W16) ------------------------------------

// Why no warm VM should be there now, if none should: one there is stopped (WV3), and none is started (WV1).
export function warmUnwanted(m: Model): string | undefined {
  if (m.facts.quitting) return QUITTING;
  if (!m.settings.offers.github) return say("github.not-offered");
  if (m.settings.needs.github.state !== "done") return say("item.wait-setup", { offer: OFFER_NAMES.github, need: needText(m, "github") });
  if (m.facts.failing.includes("github")) return say("github.stopped");
  // Whole-Mac work runs alone, and a warm VM is only ever standing by: it gives the Mac up.
  if (Object.values(m.items).some((i) => i.wholeMac && (i.state === "waiting" || ACTIVE.includes(i.state)))) return say("github.whole-mac");
  return undefined;
}
// Each warm VM not stopping yet is asked to stop, once.
const stopWarm = (c: Ctx, why: string) => {
  for (const w of Object.values(c.m.warm))
    if (!w.ending) {
      w.ending = why;
      c.out.push({ do: "stop-vm", vm: w.vm, why });
    }
};

const warmRows: Row[] = [
  {
    id: "WV1", dim: "warm", on: ["warm-wanted"], from: ["none"], to: "warm",
    guard: (c) => {
      const e = E<"warm-wanted">(c);
      if (!ID.test(e.vm)) return say("warm.bad-name");
      return warmUnwanted(c.m) ?? canStart(c.m, { kind: e.kind, memoryGB: e.memoryGB, github: true }, c.now);
    },
    run: (c) => {
      const e = E<"warm-wanted">(c);
      c.m.warm[e.vm] = { vm: e.vm, kind: e.kind, memoryGB: e.memoryGB, since: c.now };
      c.out.push({ do: "start-warm", vm: e.vm, kind: e.kind });
    },
  },
  { id: "WV2", dim: "warm", on: ["warm-gone", "cascade"], from: ["warm"], to: "none" },
  // GitHub turned off, no longer connected or not answering, or whole-Mac work waiting: warm VMs stop.
  {
    id: "WV3", dim: "warm", on: ["tick"], from: ["warm"], to: KEEP,
    guard: (c) => (c.m.warm[c.key]!.ending ? "stopping" : warmUnwanted(c.m) ? undefined : "wanted"),
    run: (c) => {
      const w = c.m.warm[c.key]!;
      w.ending = warmUnwanted(c.m)!;
      c.out.push({ do: "stop-vm", vm: w.vm, why: w.ending });
    },
  },
];

// --- Pairing ---------------------------------------------------------------------------------------------

const local = here(say("pair.here-only"));
// Names taskbox gives its own senders: an item from "github" is GitHub's, so no Mac may pair under one.
const RESERVED_NAMES = ["github", "taskbox"] as const;
const pairable = (c: Ctx) => {
  if (c.key === c.m.self.name) return say("pair.self");
  if ((RESERVED_NAMES as readonly string[]).includes(c.key.toLowerCase()))
    return say("pair.reserved", { name: c.key });
  return takesWork(c.m) ? undefined : say("pair.set-up-first");
};
// The keys the code was computed over are kept with it: confirming pins those, never a key named later.
// asked: the other Mac asked, so this one shows "MAC wants to pair"; both show the code and each person approves.
const startPairing = (c: Ctx, e: { code: string; key: string; person?: string }, asked: boolean) => {
  const p = c.m.peers[c.key] ?? { name: c.key, pairing: "not-paired" as const, watchingSince: c.now };
  c.m.peers[c.key] = { ...p, code: e.code, codeSince: c.now, askedKey: e.key, ...(e.person ? { askedPerson: e.person } : {}), ...(asked ? { asked } : {}) };
  if (!e.person) delete c.m.peers[c.key]!.askedPerson;
  if (!asked) delete c.m.peers[c.key]!.asked;
  c.out.push({ do: "show-code", peer: c.key, code: e.code, asked });
};
// Each job this Mac sent that a paired Mac's read shows ended, told once (the box's own tell is only a hint): a
// Mac that was offline or asleep as its job ended learns of it from the first read after it's back. Those ended
// before the first read since pairing (or since this Mac was updated) are taken as told: old news.
// The box's own tell (P.told) says it at once, when it gets here; this is for when it didn't. The latest TOLD_KEPT
// are kept: far more than a status's last day of jobs holds.
const TOLD_KEPT = 1000;
const told = (c: Ctx, p: Model["peers"][string]) => {
  const me = c.m.self.name;
  const ended = (p.read?.status.items ?? []).filter((i) => i.from === me && isFinal(i.state));
  if (!p.told) return void (p.told = ended.map((i) => i.id).slice(-TOLD_KEPT));
  const fresh = ended.filter((i) => !p.told!.includes(i.id));
  for (const i of fresh) c.out.push({ do: "notify", text: say(i.reason ? "item.ended-there" : "item.ended-there-plain", { mac: p.name, id: i.id, state: i.state, reason: i.reason ? reasonText(i.reason, p.name, p.name) : "" }) });
  if (fresh.length) p.told = [...p.told, ...fresh.map((i) => i.id)].slice(-TOLD_KEPT);
};

// Whether this Mac is cut off from the tailnet now (observed.ts cutOff), judged at each facts and each answer.
// Back again, the time it was cut off is kept like a sleep: no paired Mac is counted lost for that silence.
const judgeCut = (c: Ctx) => {
  const f = c.m.facts;
  const why = cutOff(c.m, c.now);
  if (why) {
    if (f.cut?.why !== why) c.m.facts = { ...f, cut: { since: f.cut?.since ?? c.now, why } };
  } else if (f.cut) {
    const { cut, ...rest } = f;
    c.m.facts = { ...rest, cutOff: sleepsKept([...(f.cutOff ?? []), { at: c.now, ms: c.now - cut.since }], c.now) };
  }
};

const unpaired = (c: Ctx) => {
  const p = c.m.peers[c.key];
  if (!p) return;
  delete p.key;
  delete p.personKey;
  delete p.newKey;
  delete p.handover;
  delete p.code;
  delete p.codeSince;
  delete p.askedKey;
  delete p.askedPerson;
  delete p.asked;
  delete p.read;
  delete p.told;
};
const pairingRows: Row[] = [
  { id: "P1", dim: "pairing", on: ["pair"], from: ["not-paired"], to: "pairing", guard: (c) => local(c) ?? pairable(c), run: (c) => startPairing(c, E<"pair">(c), false) },
  { id: "P1", dim: "pairing", on: ["pair-asked"], from: ["not-paired"], to: "pairing", guard: pairable, run: (c) => startPairing(c, E<"pair-asked">(c), true) },
  {
    id: "P2", dim: "pairing", on: ["confirm-code"], from: ["pairing"], to: "paired",
    guard: (c) => {
      const p = c.m.peers[c.key]!;
      if (!E<"confirm-code">(c).by.person) return say("pair.approve-person");
      if (c.now - (p.codeSince ?? 0) > CODE_MS) return say("pair.code-expired");
      if (!p.askedKey) return say("pair.no-key");
      // The code the person compared and said yes to must be this pairing's: one shown earlier was another's.
      return E<"confirm-code">(c).code === p.code ? (local(c) ?? undefined) : say("pair.wrong-code");
    },
    run: (c) => {
      const p = c.m.peers[c.key]!;
      p.key = p.askedKey!;
      if (p.askedPerson) p.personKey = p.askedPerson;
      else delete p.personKey;
      delete p.handover;
      p.watchingSince = c.now;
      delete p.code;
      delete p.codeSince;
      delete p.askedKey;
      delete p.askedPerson;
      delete p.asked;
      delete p.newKey;
      c.out.push({ do: "pin-key", peer: c.key, key: p.key });
    },
  },
  { id: "P3", dim: "pairing", on: ["confirm-code"], from: ["pairing"], to: "not-paired", guard: (c) => (E<"confirm-code">(c).code !== c.m.peers[c.key]!.code ? undefined : "match"), run: unpaired },
  { id: "P3", dim: "pairing", on: ["cancel-pairing"], from: ["pairing"], to: "not-paired", run: unpaired },
  { id: "P3", dim: "pairing", on: ["tick"], from: ["pairing"], to: "not-paired", guard: (c) => (c.now - (c.m.peers[c.key]!.codeSince ?? 0) > CODE_MS ? undefined : "code-current"), run: unpaired },
  // A pairing's nonce is held in memory only (src/shell/peer.ts), so a restart ends it: the person pairs again.
  { id: "P3", dim: "pairing", on: ["agent-started"], from: ["pairing"], to: "not-paired", run: (c) => (unpaired(c), c.out.push({ do: "notify", text: say("pair.restarted", { peer: c.key }) })) },
  // A paired Mac may unpair itself, never a third Mac.
  { id: "P4", dim: "pairing", on: ["unpair"], from: ["paired"], to: "not-paired", guard: (c) => (who(c) === c.m.self.name || who(c) === c.key ? undefined : say("pair.only-ends", { me: c.m.self.name, mac: c.key })), run: (c) => (unpaired(c), c.out.push({ do: "forget-key", peer: c.key })) },
  { id: "P4", dim: "pairing", on: ["peer-removed"], from: ["paired"], to: "not-paired", run: (c) => (unpaired(c), c.out.push({ do: "forget-key", peer: c.key })) },
  {
    id: "P5", dim: "pairing", on: ["peer-answered"], from: ["paired"], to: "key-changed",
    guard: (c) => (E<"peer-answered">(c).key !== c.m.peers[c.key]!.key ? undefined : "same-key"),
    run: (c) => {
      c.m.peers[c.key]!.newKey = E<"peer-answered">(c).key;
      c.out.push({ do: "notify", text: say("pair.new-key", { mac: c.key }) });
    },
  },
  {
    id: "P.read", dim: "pairing", on: ["peer-answered"], from: ["paired"], to: "paired",
    run: (c) => {
      const e = E<"peer-answered">(c);
      const p = c.m.peers[c.key]!;
      p.read = { at: c.now, protocol: e.protocol, status: e.status };
      told(c, p);
      judgeCut(c);
    },
  },
  // Its tell: what this Mac sent there ended. Said at once, and only once: a read that shows it later says nothing.
  {
    id: "P.told", dim: "pairing", on: ["peer-told"], from: ["paired"], to: "paired",
    run: (c) => {
      const e = E<"peer-told">(c);
      const p = c.m.peers[c.key]!;
      if (p.told?.includes(e.id)) return;
      c.out.push({ do: "notify", text: say("item.told-there", { mac: c.key, id: e.id, text: e.text }) });
      p.told = [...(p.told ?? []), e.id].slice(-TOLD_KEPT);
    },
  },
  { id: "P6", dim: "pairing", on: ["pair"], from: ["key-changed"], to: "pairing", guard: local, run: (c) => startPairing(c, E<"pair">(c), false) },
  { id: "P7", dim: "pairing", on: ["forget"], from: ["key-changed"], to: "not-paired", guard: local, run: (c) => (unpaired(c), c.out.push({ do: "forget-key", peer: c.key })) },
  // A paired Mac's person key moves only by its own handover: signed by its device key (the channel), and by the
  // person key pinned here, with its person's yes (checked by the shell, which then marks by.person).
  {
    id: "P8", dim: "pairing", on: ["hand-over"], from: ["paired"], to: "paired",
    guard: (c) => {
      const e = E<"hand-over">(c);
      const pinned = c.m.peers[c.key]!.personKey;
      if (who(c) !== c.key) return say("pair.handover-not-own", { mac: who(c), peer: c.key });
      if (!e.by.person) return say("pair.handover-unsigned", { mac: c.key });
      return pinned === e.old || pinned === e.new ? undefined : say("pair.handover-other-key", { mac: c.key, me: c.m.self.name });
    },
    run: (c) => void (c.m.peers[c.key]!.personKey = E<"hand-over">(c).new),
  },
  // This Mac's side: which paired Macs still pin its old person key, until each takes the handover.
  { id: "P9", dim: "pairing", on: ["handover-due"], from: ["paired"], to: "paired", run: (c) => void (c.m.peers[c.key]!.handover = E<"handover-due">(c).lost ? "lost" : "due") },
  { id: "P9", dim: "pairing", on: ["handover-taken"], from: ["paired"], to: "paired", run: (c) => void delete c.m.peers[c.key]!.handover },
];


// --- Storage (docs/storage.md) ------------------------------------------------------------------------------

// The storage offer: turned on and off through set-offers (B.offers), which fires ST1, ST2 and ST4. Off winds down
// by default: every bucket is read-only until the date, so each owner can bring its data back, then it closes.
// Closing now, finishing early and deleting a kept store take the person here. Entering Off is the only way the
// store leaves disk (invariant 27).
const st = (c: Ctx) => c.m.storage;
// The offer as the store now is: on while it is open, else not set at all.
function storageOffered(c: Ctx, on: boolean): void {
  const { storage: _, ...rest } = c.m.settings.offers;
  c.m.settings.offers = on ? { ...rest, storage: true } : rest;
}
function windDown(c: Ctx, days: number | undefined, keep: boolean): void {
  if (days !== undefined || st(c).until === undefined) st(c).until = c.now + (days ?? WIND_DOWN_DAYS) * DAY_MS;
  st(c).keep = keep;
  storageOffered(c, false);
}
// The store goes: entering Off drops every bucket's record with it.
function storeGone(c: Ctx): void {
  st(c).buckets = {};
  delete st(c).until;
  delete st(c).keep;
  c.out.push({ do: "delete-store" });
}
const closeDays = (c: Ctx) => {
  const d = E<"storage-close">(c).days;
  return d === undefined || (Number.isInteger(d) && d >= 1 && d <= WIND_DOWN_MAX_DAYS) ? undefined : say("storage.bad-days", { max: WIND_DOWN_MAX_DAYS });
};
const storagePerson = (what: string) => (c: Ctx): Why | undefined => (isCommand(c.e) && c.e.by.person ? undefined : { why: say("storage.needs-person", { what, mac: c.m.self.name }), code: "needs-person" });
const storageRows: Row[] = [
  {
    id: "ST1", dim: "storage", on: ["cascade"], from: ["off", "off-kept"], to: "on",
    run: (c) => {
      delete st(c).until;
      delete st(c).keep;
      c.out.push({ do: "notify", text: say("storage.on", { mac: c.m.self.name }) });
    },
  },
  { id: "ST2", dim: "storage", on: ["cascade"], from: ["on"], to: "winding-down", run: (c) => windDown(c, undefined, true) },
  // Close: wind down (by the date, or days from now), or close now, which takes the person here.
  {
    id: "ST3", dim: "storage", on: ["storage-close"], from: ["on", "winding-down"], to: (c) => (E<"storage-close">(c).now ? "closing" : "winding-down"), reaches: ["closing", "winding-down"],
    // Closing now, or deleting the data at the close, takes the person here: either loses data for good.
    guard: (c) => {
      const e = E<"storage-close">(c);
      if (e.now) return storagePerson(say(e.keep ? "storage.what-close-now" : "storage.what-close-now-delete"))(c);
      return closeDays(c) ?? (e.keep ? undefined : storagePerson(say("storage.what-close-delete"))(c));
    },
    run: (c) => {
      const e = E<"storage-close">(c);
      if (!e.now) return windDown(c, e.days, e.keep);
      st(c).keep = e.keep;
      delete st(c).until;
      storageOffered(c, false);
    },
  },
  {
    id: "ST4", dim: "storage", on: ["storage-cancel", "cascade"], from: ["winding-down"], to: "on",
    run: (c) => {
      delete st(c).until;
      delete st(c).keep;
      storageOffered(c, true);
    },
  },
  { id: "ST5", dim: "storage", on: ["tick"], from: ["winding-down"], to: "closing", guard: (c) => (st(c).until !== undefined && c.now >= st(c).until! ? undefined : "date-ahead"), run: (c) => void delete st(c).until },
  {
    id: "ST6", dim: "storage", on: ["storage-closed"], from: ["closing"], to: (c) => (st(c).keep ? "off-kept" : "off"), reaches: ["off-kept", "off"],
    run: (c) => {
      if (!st(c).keep) return storeGone(c);
      st(c).until = c.now + STORE_KEPT_MS;
      delete st(c).keep;
    },
  },
  { id: "ST7", dim: "storage", on: ["tick"], from: ["off-kept"], to: "off", guard: (c) => (st(c).until !== undefined && c.now >= st(c).until! ? undefined : "kept"), run: storeGone },
  { id: "ST8", dim: "storage", on: ["storage-delete"], from: ["off-kept"], to: "off", guard: storagePerson(say("storage.what-delete")), run: storeGone },
  // Asked of a store that isn't there: said plainly, never a bug.
];

// A bucket here: made, changed and removed only by its owner, the Mac that made it, while storage is on (made)
// or serves (changed, removed). Removing deletes its data and history (delete-bucket), then BK4 drops its record.
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const bkt = (c: Ctx) => c.m.storage.buckets[c.key]!;
const known = (m: Model) => new Set([m.self.name, ...Object.values(m.peers).filter((p) => p.pairing === "paired").map((p) => p.name)]);
export function bucketProblem(m: Model, b: BucketSpec): string | undefined {
  if (typeof b?.name !== "string" || !BUCKET_NAME.test(b.name) || b.name.includes("--")) return say("bucket.bad-name", { name: String(b?.name) });
  if (typeof b.id !== "string" || !BUCKET_ID.test(b.id)) return say("bucket.bad-id", { name: b.name });
  if (!BUCKET_LEVELS.includes(b.level)) return say("bucket.bad-level");
  if (!Number.isInteger(b.historyDays) || b.historyDays < 0 || b.historyDays > HISTORY_MAX_DAYS) return say("bucket.bad-history", { max: HISTORY_MAX_DAYS });
  if (b.expireDays !== undefined && (!Number.isInteger(b.expireDays) || b.expireDays < 1 || b.expireDays > EXPIRE_MAX_DAYS)) return say("bucket.bad-expire", { max: EXPIRE_MAX_DAYS });
  const macs = known(m);
  for (const list of [b.readers, b.writers]) {
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 64) return say("bucket.bad-macs");
    const odd = list.find((x) => typeof x !== "string" || !macs.has(x));
    if (odd !== undefined) return say("bucket.unknown-mac", { mac: String(odd), me: m.self.name });
  }
  if (b.level === "paired" && b.readers?.length) return say("bucket.readers-private");
  return undefined;
}
const specOf = (b: BucketSpec): BucketSpec => ({
  name: b.name,
  id: b.id,
  level: b.level,
  historyDays: b.historyDays,
  ...(b.readers?.length ? { readers: [...new Set(b.readers)].sort() } : {}),
  ...(b.writers?.length ? { writers: [...new Set(b.writers)].sort() } : {}),
  ...(b.expireDays !== undefined ? { expireDays: b.expireDays } : {}),
});
// Less history, or an expiry added or made shorter: the settings that let the pruner delete more.
export const keepsLess = (was: BucketSpec, now: BucketSpec): boolean =>
  now.historyDays < was.historyDays || (now.expireDays !== undefined && (was.expireDays === undefined || now.expireDays < was.expireDays));
// The owner's person: the command carries their yes, made at the owner Mac (person.ts), checked here.
const bucketPerson = (what: string) => (c: Ctx): Why | undefined => (isCommand(c.e) && c.e.by.person ? undefined : { why: say("bucket.needs-person", { what, owner: who(c) }), code: "needs-person" });
const ownerOnly = (c: Ctx) => (who(c) === bkt(c).owner ? undefined : say("bucket.owner-only", { name: c.key, owner: bkt(c).owner, mac: c.m.self.name }));
const serves = (c: Ctx) => (c.m.storage.state === "on" || c.m.storage.state === "winding-down" ? undefined : say("storage.not-on", { mac: c.m.self.name }));
const bucketRows: Row[] = [
  {
    id: "BK1", dim: "bucket", on: ["bucket-create"], from: ["none"], to: "live",
    guard: (c) => {
      const s = c.m.storage;
      if (s.state === "winding-down") return say("storage.read-only", { mac: c.m.self.name, date: dateText(s.until) });
      if (s.state !== "on") return say("storage.not-on", { mac: c.m.self.name });
      if (Object.keys(s.buckets).length >= BUCKETS_MAX) return say("bucket.too-many", { max: BUCKETS_MAX, mac: c.m.self.name });
      return bucketProblem(c.m, E<"bucket-create">(c).bucket);
    },
    run: (c) => void (c.m.storage.buckets[c.key] = { ...specOf(E<"bucket-create">(c).bucket), state: "live", owner: who(c), since: c.now }),
  },
  {
    id: "BK2", dim: "bucket", on: ["bucket-set"], from: ["live"], to: KEEP,
    // The same bucket (its id never changes); keeping less history, or expiring sooner, takes the owner's person:
    // the next prune deletes for good what it no longer keeps.
    guard: (c) => {
      const b = E<"bucket-set">(c).bucket;
      return ownerOnly(c) ?? serves(c) ?? bucketProblem(c.m, b) ?? (b.id !== bkt(c).id ? say("bucket.other-id", { name: c.key, mac: c.m.self.name }) : undefined) ?? (keepsLess(bkt(c), b) ? bucketPerson(say("bucket.what-keep-less", { name: c.key }))(c) : undefined);
    },
    run: (c) => void (c.m.storage.buckets[c.key] = { ...specOf(E<"bucket-set">(c).bucket), state: "live", owner: bkt(c).owner, since: bkt(c).since }),
  },
  { id: "BK3", dim: "bucket", on: ["bucket-remove"], from: ["live"], to: "removing", guard: (c) => ownerOnly(c) ?? serves(c) ?? bucketPerson(say("bucket.what-remove", { name: c.key }))(c), run: (c) => void c.out.push({ do: "delete-bucket", name: c.key }) },
  { id: "BK4", dim: "bucket", on: ["bucket-gone"], from: ["removing"], to: "none" },
  // A restart while its data was being deleted: the deletion runs again, from where it stopped.
  { id: "BK5", dim: "bucket", on: ["agent-started"], from: ["removing"], to: KEEP, run: (c) => void c.out.push({ do: "delete-bucket", name: c.key }) },
];
// A date as the person reads it, in UTC: the engine has no time zone.
export const dateText = (at: number | undefined) => (at === undefined ? "" : new Date(at).toISOString().slice(0, 10));

// --- The box's settings and observed facts ---------------------------------------------------------------

// What B.prune drops: every finished item and service whose record is older than KEPT_MS, and the oldest
// finished items past the newest KEPT_MAX. Oldest first: by when it ended, then by id.
function prunable(m: Model, now: number): { items: string[]; services: string[] } {
  const done = Object.values(m.items).filter((i) => isFinal(i.state));
  const old = done.filter((i) => now - i.since > KEPT_MS);
  const over = done.length - old.length - KEPT_MAX;
  const extra = over > 0 ? done.filter((i) => now - i.since <= KEPT_MS).sort(oldestFirst).slice(0, over) : [];
  return {
    items: [...old, ...extra].map((i) => i.id),
    services: Object.values(m.services).filter((s) => !isOpenService(s.state) && now - s.since > KEPT_MS).map((s) => s.id),
  };
}
export const oldestFirst = (a: { since: number; id: string }, b: { since: number; id: string }) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const QUITTING = say("box.quitting");
// The most of one kind of work a Mac runs at once, whatever its cap says.
export const CAP_MAX = 64;
// This Mac's sleeps that can still matter: only whether a paired Mac was silent for LOST_MS of awake time is
// asked of them (observed.ts), so a sleep with that much awake time after it changes no answer and goes. A
// count alone would drop one that still matters after many short sleeps, and count it as time awake.
const SLEEPS_MAX = 256; // a bound only: that many sleeps within 3 min awake don't happen
export function sleepsKept(slept: readonly { at: number; ms: number }[], now: number): { at: number; ms: number }[] {
  let after = 0; // time slept after the one looked at
  let from = slept.length;
  while (from > 0 && now - slept[from - 1]!.at - after < LOST_MS) after += slept[--from]!.ms;
  return slept.slice(Math.max(from, slept.length - SLEEPS_MAX));
}
const boxRows: Row[] = [
  // Quit: what runs here ends now, open services close and warm VMs stop; nothing new starts while they do.
  // Queued and asking work waits for the next start. Facts aren't stored, so that start clears quitting.
  {
    id: "B.quit", dim: "box", on: ["quit"], from: ["box"], to: "box",
    run: (c) => {
      c.m.facts = { ...c.m.facts, quitting: true };
      const why = say("box.quit", { mac: c.m.self.name });
      for (const it of Object.values(c.m.items)) if (it.state === "starting" || it.state === "running") c.go(it.state === "starting" ? "W9" : "W10", it.id, { to: "cancelled", reason: why });
      closeServices(c, "closed", why);
      stopWarm(c, why);
    },
  },
  {
    id: "B.offers", dim: "box", on: ["set-offers"], from: ["box"], to: "box",
    guard: (c) => {
      if (c.m.install.state === "not-installed" || c.m.install.state === "removing") return say("install.not-set-up");
      const away = here(say("box.offers-here"))(c);
      if (away) return away;
      const e = E<"set-offers">(c);
      const caps = e.caps;
      // A cap only bounds new starts: lowering it below what runs would leave the box over it.
      const l = load(c.m);
      if (caps && WORK_KINDS.some((k) => !Number.isInteger(caps[k]) || caps[k] < 0 || caps[k] > CAP_MAX || caps[k] < l.perKind[k])) return say("box.bad-caps", { max: CAP_MAX });
      // Lowering a safety setting takes the person here (Touch ID or the Mac's password); raising one, nothing.
      if (e.offers.storage && c.m.storage.state === "closing") return say("storage.closing-now", { mac: c.m.self.name });
      const low = lowered(c.m.settings, e.offers, caps);
      return low.length && !e.by.person ? { why: loweredText(c.m.self.name, low), code: "needs-person" } : undefined;
    },
    run: (c) => {
      const was = !!c.m.settings.offers.storage;
      c.m.settings.offers = { ...E<"set-offers">(c).offers };
      if (!c.m.settings.offers.storage) delete c.m.settings.offers.storage;
      // Storage follows its offer: on opens it (or cancels a wind-down), off winds it down (ST1, ST4, ST2).
      const want = !!c.m.settings.offers.storage;
      const s = c.m.storage.state;
      if (want && !was && (s === "off" || s === "off-kept")) c.go("ST1", "");
      else if (want && s === "winding-down") c.go("ST4", "");
      else if (!want && was && s === "on") c.go("ST2", "");
      const caps = E<"set-offers">(c).caps;
      if (caps) c.m.settings.caps = { ...caps };
      // A token never stays on a box that now takes no secrets: its services close, and queued work that carries
      // secrets is cancelled rather than started.
      if (c.m.settings.offers.noSecrets) {
        closeServices(c, "closed", say("box.no-secrets-now"), (sv) => !!sv.token);
        for (const it of Object.values(c.m.items))
          if (it.secrets && (it.state === "asking" || it.state === "waiting")) c.go(it.state === "asking" ? "W5" : "W7", it.id, { to: "cancelled", reason: say("box.no-secrets-now") });
      }
    },
  },
  // The separate account whole-Mac work is for: chosen by the person here from this Mac's own accounts (the shell
  // lists them), never the account taskbox runs as, and never changed under whole-Mac work that waits or runs.
  {
    id: "B.wholeMac", dim: "box", on: ["set-whole-mac"], from: ["box"], to: "box",
    guard: (c) => {
      if (c.m.install.state === "not-installed" || c.m.install.state === "removing") return say("install.not-set-up");
      const away = here(say("box.whole-mac-here"))(c);
      if (away) return away;
      // Only the person here, with Touch ID or the password (the shell's person gate): never a caller's word.
      if (!E<"set-whole-mac">(c).by.person) return say("whole.person", { mac: c.m.self.name });
      const a = E<"set-whole-mac">(c).account;
      if (a && (a.uid === c.m.self.uid || a.uid === c.m.install.account?.uid || a.guid === c.m.install.account?.guid)) return say("whole.own-account", { name: a.name });
      if (a && (!Number.isInteger(a.uid) || a.uid < 501 || !ACCOUNT_NAME.test(a.name))) return say("whole.unknown", { name: String(a.name) });
      return Object.values(c.m.items).some((i) => i.wholeMac && !isFinal(i.state)) ? say("whole.in-use") : undefined;
    },
    run: (c) => {
      const a = E<"set-whole-mac">(c).account;
      if (a) c.m.settings.wholeMac = { uid: a.uid, guid: a.guid, name: a.name };
      else delete c.m.settings.wholeMac;
    },
  },
  {
    // The Mac slept: its own heartbeat didn't stall, and a paired Mac's silence while it slept isn't held against
    // it. The sleeps that can still matter are kept (facts, never stored); a pairing code's 5 min stay wall-clock time.
    id: "B.woke", dim: "box", on: ["woke"], from: ["box"], to: "box", guard: asleep,
    run: (c) => {
      const ms = E<"woke">(c).slept;
      const f = c.m.facts;
      c.m.facts = { ...f, slept: sleepsKept([...(f.slept ?? []), { at: c.now, ms }], c.now), ...(f.beat ? { beat: { until: f.beat.until + ms } } : {}) };
    },
  },
  {
    id: "B.facts", dim: "box", on: ["facts"], from: ["box"], to: "box",
    run: (c) => {
      c.m.facts = { ...c.m.facts, ...E<"facts">(c).facts };
      judgeCut(c);
      sweep(c);
    },
  },
  {
    // Finished work is kept 30 days, and at most 5,000 finished jobs: older records go, with their folders. The only
    // way an item or service leaves the model (invariant 2).
    id: "B.prune", dim: "box", on: ["tick"], from: ["box"], to: "box",
    guard: (c) => {
      const p = prunable(c.m, c.now);
      return p.items.length || p.services.length ? undefined : "nothing";
    },
    run: (c) => {
      const p = prunable(c.m, c.now);
      for (const id of [...p.items.filter((i) => !c.m.items[i]!.filesGone), ...p.services]) c.out.push({ do: "remove-folder", id });
      for (const id of p.items) delete c.m.items[id];
      for (const id of p.services) delete c.m.services[id];
    },
  },
];

export const ROWS: readonly Row[] = [...installRows, ...setupRows, ...admissionRows, ...itemRows, ...serviceRows, ...warmRows, ...pairingRows, ...storageRows, ...bucketRows, ...boxRows];

// Which instance an event acts on, for each dimension.
export function keyOf(dim: RowDim, e: Event): string | undefined {
  const x = e as Partial<{ id: string; item: ItemSpec; service: ServiceSpec; vm: string; peer: string; step: SetupStep }>;
  switch (dim) {
    case "service":
      return x.id ?? x.service?.id;
    case "item":
      return e.type === "warm-took-job" ? x.item?.id : (x.id ?? x.item?.id);
    case "warm":
      return x.vm;
    case "pairing":
      return x.peer;
    case "setup":
      return x.step;
    case "need":
      return e.type.startsWith("connect-") ? "github" : (e as Partial<{ need: Need }>).need;
    case "bucket":
      return (e as Partial<{ name: string; bucket: BucketSpec }>).name ?? (e as Partial<{ bucket: BucketSpec }>).bucket?.name;
    default:
      return "";
  }
}
