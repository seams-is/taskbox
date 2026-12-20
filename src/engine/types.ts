// The engine's vocabulary: the dimensions and their states, the model one machine keeps, the events it takes and
// the effects it hands back. Plain data, no I/O. docs/state-machine.md is generated from tables.ts.

// Stored: written by this Mac only, through declared transitions.
export const INSTALL = ["not-installed", "setting-up", "installed", "removing"] as const;
export const ADMISSION = ["open", "paused"] as const;
export const ITEM = ["waiting", "starting", "running", "ending", "done", "failed", "cancelled"] as const;
// Another machine, by its provider: "paired" is one added with the code on both screens. Requested while the
// code waits for a person's yes, ready once pinned, released when unpaired. In use is its Capacity.
export const MACHINE = ["requested", "ready", "released"] as const;
// A service: a short-lived server in its own Linux VM, reached from outside through a tunnel.
export const SERVICE = ["starting", "live", "closing", "closed", "failed"] as const;
// Computed fresh each turn: never stored.
const CAPACITY = ["idle", "busy", "full"] as const;
const HEALTH = ["ok", "needs-you", "failing"] as const;
const REACH = ["fresh", "stale", "not-answering", "offline", "version-mismatch"] as const;

type InstallState = (typeof INSTALL)[number];
type AdmissionState = (typeof ADMISSION)[number];
export type ItemState = (typeof ITEM)[number];
export type MachineState = (typeof MACHINE)[number];
export type ServiceState = (typeof SERVICE)[number];
export type CapacityState = (typeof CAPACITY)[number];
export type HealthState = (typeof HEALTH)[number];
export type ReachState = (typeof REACH)[number];

export const FINAL: readonly ItemState[] = ["done", "failed", "cancelled"];
export const ACTIVE: readonly ItemState[] = ["starting", "running", "ending"];
export const isFinal = (s: ItemState) => FINAL.includes(s);
export const isActive = (s: ItemState) => ACTIVE.includes(s);
const SERVICE_FINAL: readonly ServiceState[] = ["closed", "failed"];
export const isOpenService = (s: ServiceState) => !SERVICE_FINAL.includes(s);

// The ten words every Mac shows for a box.
export const WORDS = ["Setting up", "Ready", "Running", "Paused", "Updating", "Removing", "Needs you", "Waiting for login", "Offline", "Stopped"] as const;
export type Word = (typeof WORDS)[number];

// Setup: the Mac's own eight steps, the Installer's and taskbox's seven, in order. What a service needs is not among them.
export const SETUP_STEPS = ["installer", "offers", "account", "whole-mac", "checks", "tailscale", "agent", "pair"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
// The steps each one comes after: it starts (leaves pending) only once they are done or skipped (row SU, invariant 21).
export const SETUP_AFTER: Readonly<Record<SetupStep, readonly SetupStep[]>> = {
  installer: [],
  offers: ["installer"],
  account: ["offers"],
  "whole-mac": ["account"],
  checks: ["whole-mac"],
  tailscale: ["checks"],
  agent: ["tailscale"],
  pair: ["agent"],
};
// "pending" is a step not reached yet: the app lists every step from the start.
export const STEP_STATES = ["pending", "doing", "waiting-on-you", "failed", "done", "skipped"] as const;
export type StepState = (typeof STEP_STATES)[number];

// What a service needs beyond the Mac's setup, judged on its own and never holding the Mac's setup or another
// service: Tart and Softnet for VM work (and GitHub jobs), the GitHub connection for GitHub jobs.
export const NEEDS = ["tools", "github"] as const;
export type Need = (typeof NEEDS)[number];
// GitHub's connection also goes through the connect in the person's browser (rows GH1-GH6): waiting-for-browser while
// GitHub's page to make the App is open, then created while taskbox checks the App GitHub sent back. Tart never does.
export const NEED_STATES = ["pending", "doing", "waiting-on-you", "failed", "done", "waiting-for-browser", "created"] as const;
export type NeedState = (typeof NEED_STATES)[number];
export const CONNECTING: readonly NeedState[] = ["waiting-for-browser", "created"];
// What a need is, as the shell last judged it. org: the GitHub org the last connect was for. attempt and until:
// the connect under way (only while it is connecting): when it started, which its facts name, and its lease.
// connectFailed: the last connect failed, and its words stay until the person connects again or GitHub is connected.
export interface NeedRec {
  state: NeedState;
  detail?: string;
  at?: number; // when the shell last judged it
  org?: string;
  attempt?: number;
  until?: number;
  last?: number; // the connect that ended last: its answer, come late, still counts (GH3)
  connectFailed?: true;
}

// The services a Mac offers, each in one state, computed from its needs, the checks and the pause; never stored.
export const OFFER_TYPES = ["vm", "host", "github"] as const;
export type OfferType = (typeof OFFER_TYPES)[number];
export const OFFER_STATES = ["waiting-for-setup", "active", "error", "paused"] as const;
export type OfferState = (typeof OFFER_STATES)[number];

// Work: a macOS or Linux VM, or the box itself (host work; a whole-Mac workspace holds everything).
export type WorkKind = "macos" | "linux" | "host";
export const WORK_KINDS: readonly WorkKind[] = ["macos", "linux", "host"];

// A job's checklist: taskbox's own setup steps first (its image's download, its VM, its code), then the steps the
// job reports (::taskbox-step:: lines, work/progress.ts), and a percentage. Observed, never stored: a restart
// interrupts the job anyway. "stopped": it was open when the job ended another way (cancelled, timed out).
export const JOB_STEP_STATES = ["doing", "done", "failed", "skipped", "stopped"] as const;
export type JobStepState = (typeof JOB_STEP_STATES)[number];
export interface JobStep {
  name: string;
  state: JobStepState;
  at: number; // when it started
  end?: number;
}
export interface JobProgress {
  steps: JobStep[]; // at most STEPS_MAX
  more?: number; // steps past STEPS_MAX, only counted: the last of them is the current one
  percent?: number; // 0 to 100, the job's own
  text?: string;
}
export const STEPS_MAX = 100;
export const STEP_NAME_MAX = 80;
// Bounds on what another Mac may ask of this one (accepts, tables.ts): how many of its jobs may wait here at
// once, and the least memory a VM gets.
export const QUEUED_MAX = 100;
export const VM_MEMORY_MIN_GB = 1;

// The id taskbox gives a job sent without --id: it says nothing about the job. A box that makes every job
// private takes only these, as run --private gives only these: 16 random bytes.
export const RANDOM_ID = /^task_[0-9a-f]{32}$/;

export interface ItemSpec {
  id: string;
  kind: WorkKind;
  shape: "job" | "workspace";
  memoryGB: number;
  wholeMac?: boolean;
  github?: boolean;
  // It carries secret values; noSecrets: it must never receive any.
  secrets?: boolean;
  noSecrets?: boolean;
  // Private: only the Mac that sent it sees what it is about (its steps, log and outputs); every Mac still sees
  // that it runs, its size and who sent it. Set by the sender or by the box's offer, and never changed after.
  private?: boolean;
  // Priority class, from classes.ts: lower rank goes first, then age.
  rank?: number;
  className?: string;
  movedFrom?: string;
}

// The way out from the service's VM. The two Cloudflare ones are built; the Tailscale ones would put the VM
// on the tailnet, which the VM's fence forbids, so they are refused with that reason.
export const SERVICE_EXITS = ["cloudflare-quick", "cloudflare-named"] as const;
export type ServiceExit = (typeof SERVICE_EXITS)[number];

export interface ServiceSpec {
  id: string;
  port: number; // the server's port inside its VM
  memoryGB: number;
  forMs: number; // how long it lives: it closes by itself then
  exit: ServiceExit;
  domain?: string; // cloudflare-named: the hostname the token's tunnel routes to this port
  token?: boolean; // it carries a tunnel token, a secret scoped to this one service
  noSecrets?: boolean;
}

export interface Service extends ServiceSpec {
  state: ServiceState;
  from: string; // the machine that asked for it
  since: number;
  startedAt: number;
  until: number; // it closes at this time, and never later; while Starting it moves on with the clock (credit)
  counted?: number; // while Starting: the time to which its wait has been given back to its life
  vm: string;
  // Starting: live by then. Live: the next passing outside check by then. Closing: cleanup's deadline.
  lease?: number;
  url?: string;
  checkedAt?: number; // the last outside check that passed
  ending?: { to: "closed" | "failed"; reason: string };
  reason?: string;
  doing?: string; // while Starting: what it is doing now (its image's download), shown in place of a reason
}

export interface Item extends ItemSpec {
  state: ItemState;
  from: string; // the machine that placed it: this one for a GitHub job (github)
  queuedAt: number;
  since: number; // in this state since
  lease?: number; // deadline for the next renewal while Starting, Running or Ending
  // A job's ceiling, set as it starts running (JOB_MAX_MS of time awake): no beat renews its lease past it. A
  // workspace has none: it lives while its executor beats.
  deadline?: number;
  ran: boolean; // its command or runner started (W8 or W16): never started again by taskbox
  startedAt?: number;
  vm?: string;
  // Set on entering Ending: where cleanup leads, and why.
  ending?: { to: "done" | "failed" | "cancelled"; reason: string };
  reason?: string; // the final state's reason ("exit 1", "interrupted", "by X")
  doing?: string; // while Starting: what it is doing now, shown in place of a reason
  progress?: JobProgress; // observed, never stored (stored() leaves it out)
  // The executor's last look found no room (W15): why, and when it is tried again. Kept until it starts running.
  noRoom?: { why: string; until: number; tries: number };
  filesGone?: true; // its folder (code, log, outputs) was deleted, FILES_KEPT_MS after it ended (W.files)
}

// A runner VM waiting for GitHub to hand it a job: holds capacity, is not an item.
export interface Warm {
  vm: string;
  kind: "macos" | "linux";
  memoryGB: number;
  since: number;
  ending?: string; // asked to stop, and why: it holds its room until it's gone (warm-gone)
}

export interface Account {
  uid: number;
  guid: string;
  name: string;
}

interface InstallRec {
  state: InstallState;
  version: string;
  account?: Account;
  setup: Record<SetupStep, { state: StepState; detail?: string }>;
  // While removing: whether the person chose Remove everything (taskbox's VMs and images go too), and the step the
  // shell is on, in words, for the headline.
  removal?: { everything: boolean; step?: string };
}

interface AdmissionRec {
  state: AdmissionState;
  generation: number;
  since: number;
  by: string;
}

export interface StatusAnswer {
  name: string; // for display only: the message's signer says which machine answered
  account: string;
  version: string;
  protocol: number;
  sleeps: boolean;
  // FileVault is on: once quiet, the box may be at its unlock screen, which no network reaches. Older Macs leave it out.
  fileVault?: boolean;
  // "updating": a Mac on v4.0.0-rc.5 or earlier, swapping in a new version with taskbox's own updater.
  install: InstallState | "updating";
  updateTo?: string;
  removing?: string; // the step a removal is on. Older Macs leave it out.
  setup?: { n: number; of: number; waiting?: string };
  admission: AdmissionState;
  generation: number; // the pause generation: a resume from a peer carries the one it saw (A4)
  pausedBy?: string;
  pausedSince?: number;
  health: HealthState;
  failing: string[];
  stuck?: string[]; // the jobs check job-stuck names. Older Macs leave it out.
  capacity: CapacityState;
  fullKinds: WorkKind[];
  outsideVms: number;
  // VMs standing by for GitHub jobs, and those of them stopping. Older Macs leave them out.
  warm?: number;
  warmStopping?: number;
  // step: the current step's name; n: its number; percent and text: the job's own. Older Macs leave them out.
  items: { id: string; state: ItemState; from: string; kind: WorkKind; reason?: string; step?: string; n?: number; percent?: number; text?: string; private?: boolean }[];
  // Open items, and those finished in the last day (view.ts shownItems); older: how many finished ones it left out,
  // which the items op reads on demand. Older Macs send every item and leave it out.
  older?: number;
  // Sent once, as the Mac quits (an announce): taskbox isn't running there until it's opened again.
  stopped?: boolean;
  // Older Macs leave it out.
  services?: { id: string; state: ServiceState; from: string; until: number; url?: string; reason?: string }[];
  // What it offers its paired Macs, each in its state, and No secrets. Older Macs leave them out.
  offered?: { type: OfferType; state: OfferState }[];
  noSecrets?: boolean;
  private?: boolean; // every job it takes is private
  diagnostics?: true; // it shares its health and logs with paired Macs. Older Macs leave it out.
  names?: Record<string, string>; // the name of each machine its items and services are from
}

export interface Machine {
  id: string; // machineId of its device key: the key it pinned, or while requested the key the code covers
  name: string; // for display only
  via: "paired";
  state: MachineState;
  key?: string; // pinned public key
  personKey?: string; // its pinned person key: its signatures need Touch ID or the password there
  owner?: string; // personId of the person key pinned at pairing, kept across a handover (P8)
  // It still pins this Mac's old person key: due, a handover waits for it to answer; lost, none can be made.
  handover?: "due" | "lost";
  // While Pairing: the keys the code was computed over. Confirming pins exactly these.
  askedKey?: string;
  askedPerson?: string;
  code?: string;
  codeSince?: number;
  asked?: boolean; // the other Mac asked: its person started this pairing there
  watchingSince: number;
  read?: { at: number; protocol: number; status: StatusAnswer; heard?: number }; // observed: never stored. heard: when it last sent this Mac a signed message (a request of its own), which proves it is there as an answer does
  // What this Mac sent there whose end it has told its person (P.read, P.told), the latest TOLD_KEPT: unset until
  // the first read.
  told?: string[];
}

export interface Offers {
  vm: boolean;
  host: boolean;
  github: boolean;
  noSecrets: boolean;
  // Every job this box takes is private, its GitHub jobs included. Older states and apps leave it out: off.
  private?: boolean;
  // Share health and logs with paired Macs: its own log and about's telemetry (telemetry.md §6). Turning it on
  // lowers privacy, so it takes the person here. Older states and apps leave it out: off.
  diagnostics?: boolean;
}

export interface Settings {
  offers: Offers;
  // The separate macOS account whole-Mac work is for, chosen in setup: never the account taskbox runs as. Older
  // states leave it out, and whole-Mac work waits for one.
  wholeMac?: Account;
  caps: Record<WorkKind, number>;
  needs: Record<Need, NeedRec>;
  // OTLP export (telemetry.md §7): the collector's base http(s) URL taskbox sends its health and log to. Unset: off.
  export?: { endpoint: string };
}

// Each one has a raiser in src/shell (test/checks.test.ts): a check nothing raises is never declared.
export const CHECKS = ["tailscale", "github", "softnet", "disk", "disk-hard", "memory", "macos", "clock", "person-key", "person-handover", "taskbox-memory", "app-memory", "job-stuck", "tls-key", "host-helper", "host-start", "host-account"] as const;
export type CheckId = (typeof CHECKS)[number];

export type Cut = "signed-out" | "no-network";

// What this Mac observes about itself and the network: replaced by each facts event, never stored.
export interface Facts {
  vms: { name: string; os: "macos" | "linux"; taskbox: boolean; memoryGB: number }[];
  ramGB: number;
  failing: CheckId[];
  stuck?: string[]; // the running jobs check job-stuck names
  beat?: { until: number };
  restarts?: { count: number; since: number };
  // The network between Macs (shell network.ts: Tailscale, and the direct path). selfOnline: this Mac is on a network
  // its paired Macs use (the direct path always is). linked: false while it is up with no working network under it
  // (Wi-Fi down, a network that wants a browser sign-in, no address); unknown is taken as linked. peers: each
  // paired Mac's name to whether the network says it is online (the direct path can't say: false).
  network: { selfOnline: boolean; linked?: boolean; peers: Record<string, boolean>; blocked?: Record<string, number> }; // by machine id; blocked: the port its connects time out at, though the network lists it online (peer.ts)
  // This Mac is cut off from the tailnet, since when and why: Tailscale is down here, or it has no working network
  // and no paired Mac has answered for 40 s (observed.ts cutOff). Set and cleared by B.facts and P.read.
  cut?: { since: number; why: Cut };
  // Recent times this Mac was cut off, newest last: when it got back and for how long. Like a sleep, a paired
  // Mac's silence then isn't held against it.
  cutOff?: { at: number; ms: number }[];
  sleeps: boolean;
  fileVault?: boolean; // unknown until fdesetup answers
  disk?: { free: number; need: number }; // GB free, and what VM work needs: set while VM work or GitHub jobs are offered
  // Quit: taskbox is stopping here, so nothing starts while what ran ends. Never stored: the next start clears it.
  quitting?: boolean;
  // A restart is due here (a new version of the app, or taskbox restart): nothing new starts, so it waits only for
  // what runs. Queued work stays queued in state and starts after it. Never stored: the next start clears it.
  restarting?: boolean;
  // This Mac's recent sleeps, newest last (B.woke): when it woke and how long it slept. A paired Mac's silence
  // while this one slept isn't held against it (observed.ts reach).
  slept?: { at: number; ms: number }[];
}

export interface Model {
  self: { id: string; name: string; uid: number }; // this machine (its id, and its name for display) and the user the engine runs as
  install: InstallRec;
  admission: AdmissionRec;
  items: Record<string, Item>;
  services: Record<string, Service>;
  warm: Record<string, Warm>;
  machines: Record<string, Machine>;
  settings: Settings;
  facts: Facts;
}

// Who sent a command: the machine it was signed at, the key the shell verified, when it was signed, and
// whether a person confirmed it there: set only by the shell, from a person's proof it checked (person.ts), or a
// handover its old person key signed (handover.ts).
export interface By {
  machine: string;
  key?: string;
  at: number;
  person?: boolean;
}

export type Command =
  | { type: "pause"; by: By }
  | { type: "pause-now"; by: By }
  | { type: "resume"; by: By; generation: number }
  // everything: taskbox's VMs and images go too (Remove everything), not only taskbox itself.
  | { type: "remove"; by: By; now?: boolean; everything?: boolean }
  | { type: "cancel-setup"; by: By }
  | { type: "set-up-again"; by: By; account: Account; boundAccountGone: boolean }
  | { type: "submit"; by: By; item: ItemSpec }
  | { type: "cancel"; by: By; id: string }
  | { type: "end"; by: By; id: string }
  | { type: "serve"; by: By; service: ServiceSpec }
  | { type: "close"; by: By; id: string }
  | { type: "extend"; by: By; id: string; forMs: number }
  | { type: "set-offers"; by: By; offers: Offers; caps?: Record<WorkKind, number> }
  // The account whole-Mac work is for, picked by the person here from this Mac's accounts (setup); none clears it.
  | { type: "set-whole-mac"; by: By; account?: Account }
  // Where this Mac sends its health and log (OTLP/HTTP), or nowhere: endpoint unset turns it off.
  | { type: "set-export"; by: By; endpoint?: string }
  // peer: machineId(key); name: what it calls itself, for display.
  | { type: "pair"; by: By; peer: string; name: string; code: string; key: string; person?: string }
  | { type: "confirm-code"; by: By; peer: string; code: string } // code: the one this Mac showed the person, who compared it and said yes
  | { type: "cancel-pairing"; by: By; peer: string }
  | { type: "unpair"; by: By; peer: string }
  // A paired Mac (peer, the sender) moves its pinned person key from old to new: sig is old's signature over
  // both, with its person's Touch ID or password (src/shell/handover.ts), checked here before it is taken.
  | { type: "hand-over"; by: By; peer: string; old: string; new: string; sig: string }
  // Quit: taskbox stops on this Mac (the app's Quit, taskbox quit). Only this Mac quits itself.
  | { type: "quit"; by: By }
  // Connect GitHub for GitHub jobs, for this org: the person's browser makes the App (GH1). Again, it starts over.
  | { type: "connect-github"; by: By; org: string };

export type Fact =
  | { type: "tick" }
  | { type: "facts"; facts: Partial<Facts> }
  | { type: "pkg-installed"; version: string; macos: number; kept?: boolean }
  | { type: "setup-step"; step: SetupStep; state: StepState; detail?: string }
  | { type: "requirement"; need: Need; state: NeedState; detail?: string }
  // The connect in the browser, as the shell's connect sees it (setup/github.ts): GitHub sent the App back; it
  // passed taskbox's checks and is kept (slug: its name); or it failed: GitHub never sent it back, couldn't be
  // reached, made an App taskbox won't use, or made it on another account than the org. attempt: the connect it
  // belongs to.
  | { type: "connect-back"; attempt: number }
  | { type: "connect-made"; attempt: number; slug: string }
  | ({ type: "connect-failed"; attempt: number } & ({ reason: "timeout" } | { reason: "unreachable" | "refused"; app: string; why: string } | { reason: "wrong-account"; app: string; owner: string }))
  | { type: "account-read"; account: Account }
  | { type: "removal-done" }
  // What a removal is doing now, in words (lifecycle.ts): shown as the headline's detail until it is done.
  | { type: "removal-step"; text: string }
  | { type: "agent-started"; version: string; alive: string[] }
  // The Mac slept (or the clock jumped) for ms: the shell saw no turn for that long. Every lease moves on by it.
  | { type: "woke"; slept: number }
  | { type: "item-up"; id: string }
  // why: what happened and what to do, in words; it stands as the item's reason when given.
  | { type: "item-start-failed"; id: string; reason: "prestart" | "vm" | "runner"; why?: string }
  | { type: "item-no-room"; id: string; why?: string }
  | { type: "item-finished"; id: string; result: string }
  | { type: "item-over-limit"; id: string; reason: "memory" | "disk" }
  // Its VM, runner or process ended by itself while it ran: it fails at once as "lost: <reason>".
  | { type: "item-lost"; id: string; reason: "vm" | "runner" | "process" }
  // doing: while Starting, what it is doing now ("Downloading the Linux image: 94% of 3.1 GB").
  | { type: "item-beat"; id: string; until: number; doing?: string }
  // The job's checklist as it stands now (work/progress.ts): it changes no state, and is never stored.
  | { type: "item-progress"; id: string; progress: JobProgress }
  | { type: "cleaned-up"; id: string }
  // A service's facts: live once an outside check passed, then each later check; or it failed or ended.
  | { type: "service-live"; id: string; url: string }
  // offline: the check couldn't leave this Mac, so it says nothing of the service (SV3).
  | { type: "service-check"; id: string; ok: boolean; offline?: boolean }
  | { type: "service-start-failed"; id: string; reason: string }
  // While Starting, from its executor: the lease set to until (a download that moves; then 5 min once its VM
  // boots), and what it is doing now.
  | { type: "service-beat"; id: string; until: number; doing?: string }
  | { type: "service-lost"; id: string; reason: "vm" | "server" | "tunnel" }
  | { type: "service-closed"; id: string }
  | { type: "warm-wanted"; vm: string; kind: "macos" | "linux"; memoryGB: number }
  | { type: "warm-gone"; vm: string }
  | { type: "warm-took-job"; vm: string; item: ItemSpec; repoUsesSecrets?: boolean }
  | { type: "pair-asked"; peer: string; name: string; code: string; key: string; person?: string }
  // A read signed by its pinned key: the shell takes no other.
  | { type: "peer-answered"; peer: string; protocol: number; status: StatusAnswer }
  | { type: "peer-removed"; peer: string }
  // A signed message from a paired Mac arrived: proof it is alive, as much as an answer to a read.
  | { type: "peer-heard"; peer: string }
  // A paired Mac's word that something this Mac sent there ended (its tell): id and why, its own text.
  | { type: "peer-told"; peer: string; id: string; text: string }
  // This Mac's person key moved (rc.6): peer still pins the old one. lost: no handover can be made for it.
  | { type: "handover-due"; peer: string; lost?: boolean }
  | { type: "handover-taken"; peer: string };

// Who may send each command: the one list the engine checks (engine.ts may). "owner": only this machine's owner,
// which today is this machine itself, from its person, app or CLI. "trusted": the owner or any ready machine, which
// may send work, end its own, and manage this machine the ways pairing consents to. Anything not listed is a fact:
// only this machine's own observers and executors report one, and the engine takes none that anyone sent.
type Sender = "owner" | "trusted";
export const SENDERS: Readonly<Record<Command["type"], Sender>> = {
  pause: "trusted",
  "pause-now": "trusted",
  resume: "trusted",
  remove: "owner",
  "cancel-setup": "owner",
  "set-up-again": "owner",
  submit: "trusted",
  cancel: "trusted", // its own items only
  end: "trusted", // its own items only
  serve: "trusted",
  close: "trusted", // its own services only
  extend: "trusted", // its own services only
  "set-offers": "owner",
  "set-whole-mac": "owner",
  "set-export": "owner",
  pair: "owner",
  "confirm-code": "owner",
  "cancel-pairing": "owner",
  unpair: "trusted", // itself only
  "hand-over": "trusted", // its own person key only
  quit: "owner",
  "connect-github": "owner",
};
export const isCommandType = (t: unknown): t is Command["type"] => typeof t === "string" && Object.hasOwn(SENDERS, t);

export type Event = Command | Fact;
export type EventType = Event["type"];
export const isCommand = (e: Event): e is Command => "by" in e;

// What the shell is asked to do. The engine never does any of it.
export type Effect =
  | { do: "open-setup" }
  | { do: "announce"; what: "installed" | "version" | "removed" }
  | { do: "unregister-agent" }
  | { do: "delete-own-files" }
  | { do: "run-removal"; everything: boolean }
  | { do: "notify"; text: string }
  | { do: "tell"; machine: string; id: string; text: string }
  | { do: "start-item"; id: string; vm?: string }
  | { do: "clean-up"; id: string }
  | { do: "start-service"; id: string; vm: string }
  | { do: "close-service"; id: string }
  | { do: "force-stop"; vm: string }
  | { do: "stop-vm"; vm: string; why: string }
  | { do: "start-warm"; vm: string; kind: "macos" | "linux" }
  | { do: "delete-stale-runners" }
  | { do: "show-code"; peer: string; code: string; asked: boolean }
  // An item's or service's folder (items/ID: its order, code, log and outputs) is deleted (W.files, B.prune).
  | { do: "remove-folder"; id: string }
  // GitHub's page to make the App opens in the person's browser here, and the shell reports what comes back.
  | { do: "connect-github"; org: string; attempt: number }
  | { do: "log"; text: string }
  | { do: "log-bug"; text: string };

export const EFFECTS: readonly Effect["do"][] = [
  "open-setup", "announce", "unregister-agent", "delete-own-files",
  "run-removal", "notify", "tell", "start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm",
  "start-warm", "delete-stale-runners", "show-code", "remove-folder", "connect-github", "log", "log-bug",
];
