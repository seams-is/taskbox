// The engine's vocabulary: the nine dimensions (the spec's eight, and services) and their states, the model one
// Mac keeps, the events it takes and the effects it hands back. Plain data, no I/O. The spec is state-machine.md (taskbox v3 notes).

// Stored: written by this Mac only, through declared transitions.
export const INSTALL = ["not-installed", "setting-up", "installed", "updating", "removing"] as const;
export const UPDATE_PHASES = ["waiting-for-work", "replacing", "proving", "swapping-back"] as const;
export const ADMISSION = ["open", "paused"] as const;
export const ITEM = ["asking", "waiting", "starting", "running", "ending", "done", "failed", "cancelled", "denied"] as const;
export const PAIRING = ["not-paired", "pairing", "paired", "key-changed"] as const;
// A service: a short-lived server in its own Linux VM, reached from outside through a tunnel.
export const SERVICE = ["starting", "live", "closing", "closed", "failed"] as const;
// Observed (macOS's) and computed fresh each turn: never stored.
export const SESSION = ["down", "logged-out", "logged-in"] as const;
export const CAPACITY = ["idle", "busy", "full"] as const;
export const HEALTH = ["ok", "needs-you", "failing"] as const;
export const REACH = ["fresh", "stale", "not-answering", "offline", "version-mismatch"] as const;

export type InstallState = (typeof INSTALL)[number];
export type UpdatePhase = (typeof UPDATE_PHASES)[number];
export type AdmissionState = (typeof ADMISSION)[number];
export type ItemState = (typeof ITEM)[number];
export type PairingState = (typeof PAIRING)[number];
export type ServiceState = (typeof SERVICE)[number];
export type SessionState = (typeof SESSION)[number];
export type CapacityState = (typeof CAPACITY)[number];
export type HealthState = (typeof HEALTH)[number];
export type ReachState = (typeof REACH)[number];

export type Dim = "install" | "admission" | "item" | "service" | "pairing" | "session" | "capacity" | "health" | "reach";

export const FINAL: readonly ItemState[] = ["done", "failed", "cancelled", "denied"];
export const ACTIVE: readonly ItemState[] = ["starting", "running", "ending"];
export const isFinal = (s: ItemState) => FINAL.includes(s);
export const isActive = (s: ItemState) => ACTIVE.includes(s);
export const SERVICE_FINAL: readonly ServiceState[] = ["closed", "failed"];
export const isOpenService = (s: ServiceState) => !SERVICE_FINAL.includes(s);

// The ten words every Mac shows for a box.
export const WORDS = ["Setting up", "Ready", "Running", "Paused", "Updating", "Removing", "Needs you", "Waiting for login", "Offline", "Stopped"] as const;
export type Word = (typeof WORDS)[number];

// Setup: the Mac's own seven steps, the Installer's and taskbox's six. What a service needs is not among them.
export const SETUP_STEPS = ["installer", "offers", "account", "checks", "tailscale", "agent", "pair"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
// "pending" is a step not reached yet: the app lists every step from the start.
export const STEP_STATES = ["pending", "doing", "waiting-on-you", "failed", "done", "skipped"] as const;
export type StepState = (typeof STEP_STATES)[number];

// What a service needs beyond the Mac's setup, judged on its own and never holding the Mac's setup or another
// service: Tart and Softnet for VM work (and GitHub jobs), the GitHub connection for GitHub jobs.
export const NEEDS = ["tools", "github"] as const;
export type Need = (typeof NEEDS)[number];
export const NEED_STATES = ["pending", "doing", "waiting-on-you", "failed", "done"] as const;
export type NeedState = (typeof NEED_STATES)[number];

// The services a Mac offers, each in one state, computed from its needs, the checks and the pause; never stored.
export const OFFER_TYPES = ["vm", "host", "github"] as const;
export type OfferType = (typeof OFFER_TYPES)[number];
export const OFFER_STATES = ["waiting-for-setup", "active", "error", "paused"] as const;
export type OfferState = (typeof OFFER_STATES)[number];

// Work: a macOS or Linux VM, or the box itself (host work; a whole-Mac workspace holds everything).
export type WorkKind = "macos" | "linux" | "host";
export const WORK_KINDS: readonly WorkKind[] = ["macos", "linux", "host"];
export const FAIL_REASONS = ["timed-out", "prestart", "vm", "runner", "interrupted", "memory", "disk"] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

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

// The id taskbox gives a job sent without --id: it says nothing about the job. A box that makes every job
// private takes only these, as run --private gives only these.
export const RANDOM_ID = /^(job|exec)-[0-9a-f]{8}$/;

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
  holder: string; // always this Mac
  from: string; // the Mac that asked for it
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
  holder: string; // the box that holds it: always this Mac (invariant 1)
  from: string; // the Mac that placed it
  queuedAt: number;
  since: number; // in this state since
  lease?: number; // deadline for the next renewal while Asking, Starting, Running or Ending
  ran: boolean; // its command or runner started (W8 or W16): never started again by taskbox
  startedAt?: number;
  vm?: string;
  approvedBy?: string;
  // Set on entering Ending: where cleanup leads, and why.
  ending?: { to: "done" | "failed" | "cancelled"; reason: string };
  reason?: string; // the final state's reason ("exit 1", "interrupted", "denied by X", "by X")
  doing?: string; // while Starting: what it is doing now, shown in place of a reason
  progress?: JobProgress; // observed, never stored (stored() leaves it out)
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

export interface Updating {
  phase: UpdatePhase;
  to: string;
  from: string;
  since: number;
  phaseSince: number;
  rollback: boolean;
}

export interface InstallRec {
  state: InstallState;
  version: string;
  account?: Account;
  setup: Record<SetupStep, { state: StepState; detail?: string }>;
  updating?: Updating;
  pending?: { version: string; at: number }; // a verified release, downloaded, waiting for an idle moment
  bad: string[]; // versions that failed their proof
  previous?: string; // the copy kept for a swap back
}

export interface AdmissionRec {
  state: AdmissionState;
  generation: number;
  since: number;
  by: string;
}

export interface StatusAnswer {
  name: string;
  account: string;
  version: string;
  protocol: number;
  sleeps: boolean;
  // FileVault is on: once quiet, the box may be at its unlock screen, which no network reaches. Older Macs leave it out.
  fileVault?: boolean;
  install: InstallState;
  phase?: UpdatePhase;
  updateTo?: string;
  setup?: { n: number; of: number; waiting?: string };
  admission: AdmissionState;
  generation: number; // the pause generation: a resume from a peer carries the one it saw (A4)
  pausedBy?: string;
  pausedSince?: number;
  health: HealthState;
  failing: string[];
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
}

export interface Peer {
  name: string;
  pairing: PairingState;
  key?: string; // pinned public key
  personKey?: string; // its pinned person key: its signatures need Touch ID or the password there
  newKey?: string; // the different key it answered with (Key changed)
  // While Pairing: the keys the code was computed over. Confirming pins exactly these.
  askedKey?: string;
  askedPerson?: string;
  code?: string;
  codeSince?: number;
  asked?: boolean; // the other Mac asked: its person started this pairing there
  watchingSince: number;
  read?: { at: number; protocol: number; status: StatusAnswer }; // observed: never stored
  pendingCancels: string[]; // cancels to send when it answers again (Run again elsewhere)
}

export interface Offers {
  vm: boolean;
  host: boolean;
  github: boolean;
  noSecrets: boolean;
  // Ask first: a person here approves each host job or whole-Mac workspace from another Mac. Off (the
  // default): pairing is the consent, and that work starts like any other.
  ask: boolean;
  // Every job this box takes is private, its GitHub jobs included. Older states and apps leave it out: off.
  private?: boolean;
}

export interface Settings {
  offers: Offers;
  caps: Record<WorkKind, number>;
  needs: Record<Need, { state: NeedState; detail?: string; at?: number }>; // at: when the shell last judged it
}

// Each one has a raiser in src/shell (test/checks.test.ts): a check nothing raises is never declared.
export const CHECKS = ["tailscale", "github", "softnet", "disk", "disk-hard", "memory", "macos", "clock", "admin", "updates"] as const;
export type CheckId = (typeof CHECKS)[number];

// What this Mac observes about itself and the tailnet: replaced by each facts event, never stored.
export interface Facts {
  session: SessionState;
  vms: { name: string; os: "macos" | "linux"; taskbox: boolean; memoryGB: number }[];
  ramGB: number;
  failing: CheckId[];
  beat?: { until: number };
  restarts?: { count: number; since: number };
  tailnet: { selfOnline: boolean; peers: Record<string, boolean> };
  sleeps: boolean;
  fileVault?: boolean; // unknown until fdesetup answers
  disk?: { free: number; need: number }; // GB free, and what VM work needs: set while VM work or GitHub jobs are offered
  // Quit: taskbox is stopping here, so nothing starts while what ran ends. Never stored: the next start clears it.
  quitting?: boolean;
}

export interface Model {
  self: { name: string; uid: number }; // this Mac and the user the engine runs as
  install: InstallRec;
  admission: AdmissionRec;
  items: Record<string, Item>;
  services: Record<string, Service>;
  warm: Record<string, Warm>;
  peers: Record<string, Peer>;
  settings: Settings;
  facts: Facts;
}

// Who sent a command: the Mac it was signed at, the key the shell verified, when it was signed, and
// whether a person confirmed it there: set only by the shell, from a person's proof it checked (person.ts).
export interface By {
  mac: string;
  key?: string;
  at: number;
  person?: boolean;
}

export type Command =
  | { type: "pause"; by: By }
  | { type: "pause-now"; by: By }
  | { type: "resume"; by: By; generation: number }
  | { type: "update-now"; by: By; version: string; verified: boolean; rollback?: boolean }
  | { type: "cancel-update"; by: By }
  | { type: "remove"; by: By; now?: boolean }
  | { type: "cancel-setup"; by: By }
  | { type: "set-up-again"; by: By; account: Account; boundAccountGone: boolean }
  | { type: "submit"; by: By; item: ItemSpec }
  | { type: "approve"; by: By; id: string }
  | { type: "deny"; by: By; id: string }
  | { type: "cancel"; by: By; id: string }
  | { type: "move"; by: By; id: string; to: string }
  | { type: "end"; by: By; id: string }
  | { type: "serve"; by: By; service: ServiceSpec }
  | { type: "close"; by: By; id: string }
  | { type: "extend"; by: By; id: string; forMs: number }
  | { type: "run-elsewhere"; by: By; peer: string; id: string }
  | { type: "set-offers"; by: By; offers: Offers; caps?: Record<WorkKind, number> }
  | { type: "pair"; by: By; peer: string; code: string; key: string; person?: string }
  | { type: "confirm-code"; by: By; peer: string; code: string } // code: the one this Mac showed the person, who compared it and said yes
  | { type: "cancel-pairing"; by: By; peer: string }
  | { type: "unpair"; by: By; peer: string }
  | { type: "forget"; by: By; peer: string }
  // Quit: taskbox stops on this Mac (the app's Quit, taskbox quit). Only this Mac quits itself.
  | { type: "quit"; by: By };

export type Fact =
  | { type: "tick" }
  | { type: "facts"; facts: Partial<Facts> }
  | { type: "session"; to: SessionState }
  | { type: "pkg-installed"; version: string; macos: number; kept?: boolean }
  | { type: "setup-step"; step: SetupStep; state: StepState; detail?: string }
  | { type: "requirement"; need: Need; state: NeedState; detail?: string }
  | { type: "account-read"; account: Account }
  | { type: "app-trashed" }
  | { type: "update-downloaded"; version: string; verified: boolean }
  | { type: "swapped"; version: string }
  | { type: "proof-passed" }
  | { type: "proof-failed" }
  | { type: "swapped-back" }
  | { type: "removal-done" }
  | { type: "agent-started"; version: string; alive: string[] }
  | { type: "item-up"; id: string }
  // why: what happened and what to do, in words; it stands as the item's reason when given.
  | { type: "item-start-failed"; id: string; reason: "prestart" | "vm" | "runner"; why?: string }
  | { type: "item-no-room"; id: string }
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
  | { type: "service-check"; id: string; ok: boolean }
  | { type: "service-start-failed"; id: string; reason: string }
  // While Starting, from its executor: the lease set to until (a download that moves; then 5 min once its VM
  // boots), and what it is doing now.
  | { type: "service-beat"; id: string; until: number; doing?: string }
  | { type: "service-lost"; id: string; reason: "vm" | "server" | "tunnel" }
  | { type: "service-closed"; id: string }
  | { type: "warm-wanted"; vm: string; kind: "macos" | "linux"; memoryGB: number }
  | { type: "warm-gone"; vm: string }
  | { type: "warm-took-job"; vm: string; item: ItemSpec; repoUsesSecrets?: boolean }
  | { type: "pair-asked"; peer: string; code: string; key: string; person?: string }
  | { type: "peer-answered"; peer: string; key: string; protocol: number; status: StatusAnswer }
  | { type: "peer-removed"; peer: string }
  | { type: "cancel-delivered"; peer: string; id: string };

// Who may send each command: the one list the engine checks (engine.ts authorize). "here": only this Mac, from
// its person, app or CLI. "paired": this Mac or a Mac paired with it, which may send work, end its own, and
// manage this Mac the ways pairing consents to. Each row may narrow it further (an item's own Mac, a person's yes).
// Anything not listed is a fact: only this Mac's own observers and executors report one, and the engine takes
// none that anyone sent.
export type Sender = "here" | "paired";
export const SENDERS: Readonly<Record<Command["type"], Sender>> = {
  pause: "paired",
  "pause-now": "paired",
  resume: "paired",
  "update-now": "paired", // only a release kept and checked here (the updater's vet)
  "cancel-update": "here",
  remove: "here",
  "cancel-setup": "here",
  "set-up-again": "here",
  submit: "paired",
  approve: "paired", // with a person's yes on the Mac that sends it
  deny: "paired",
  cancel: "paired", // its own items only
  move: "paired",
  end: "paired",
  serve: "paired",
  close: "paired",
  extend: "paired",
  "run-elsewhere": "here",
  "set-offers": "here",
  pair: "here",
  "confirm-code": "here",
  "cancel-pairing": "here",
  unpair: "paired", // itself only
  forget: "here",
  quit: "here",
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
  | { do: "write-marker"; to: string; from: string; since: number }
  | { do: "delete-marker" }
  | { do: "swap-app"; to: string }
  | { do: "swap-back"; to: string }
  | { do: "run-proof" }
  | { do: "prune-copies"; keep: string }
  | { do: "run-removal" }
  | { do: "trash-app" }
  | { do: "ask-keep-images" }
  | { do: "notify"; text: string }
  | { do: "ask-approval"; id: string }
  | { do: "tell"; mac: string; id: string; text: string }
  | { do: "start-item"; id: string; vm?: string }
  | { do: "clean-up"; id: string }
  | { do: "start-service"; id: string; vm: string }
  | { do: "close-service"; id: string }
  | { do: "force-stop"; vm: string }
  | { do: "stop-vm"; vm: string; why: string }
  | { do: "start-warm"; vm: string; kind: "macos" | "linux" }
  | { do: "delete-stale-runners" }
  | { do: "show-code"; peer: string; code: string; asked: boolean }
  | { do: "pin-key"; peer: string; key: string }
  | { do: "forget-key"; peer: string }
  | { do: "send-cancel"; peer: string; id: string }
  | { do: "log"; text: string }
  | { do: "log-bug"; text: string };

export const EFFECTS: readonly Effect["do"][] = [
  "open-setup", "announce", "unregister-agent", "delete-own-files", "write-marker", "delete-marker", "swap-app", "swap-back", "run-proof", "prune-copies",
  "run-removal", "trash-app", "ask-keep-images", "notify", "ask-approval", "tell", "start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm",
  "start-warm", "delete-stale-runners", "show-code", "pin-key", "forget-key", "send-cancel", "log", "log-bug",
];
