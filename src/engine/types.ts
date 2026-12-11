// The engine's vocabulary: the eight dimensions and their states, the model one
// Mac keeps, the events it takes and the effects it hands back. Plain data, no I/O. docs/state-machine.md is generated from tables.ts.

// Stored: written by this Mac only, through declared transitions.
export const INSTALL = ["not-installed", "setting-up", "installed", "removing"] as const;
export const ADMISSION = ["open", "paused"] as const;
export const ITEM = ["asking", "waiting", "starting", "running", "ending", "done", "failed", "cancelled", "denied"] as const;
export const PAIRING = ["not-paired", "pairing", "paired", "key-changed"] as const;
// A service: a short-lived server in its own Linux VM, reached from outside through a tunnel.
export const SERVICE = ["starting", "live", "closing", "closed", "failed"] as const;
// Storage: S3 buckets this Mac holds for itself and its paired Macs (an offer, off by default). On serves them;
// winding-down serves them read-only until a date; closing stops serving; off-kept keeps the store on disk,
// unserved, for a time. A bucket is live, or removing while its data is deleted.
export const STORAGE = ["off", "on", "winding-down", "closing", "off-kept"] as const;
export const BUCKET = ["live", "removing"] as const;
// Computed fresh each turn: never stored.
const CAPACITY = ["idle", "busy", "full"] as const;
const HEALTH = ["ok", "needs-you", "failing"] as const;
const REACH = ["fresh", "stale", "not-answering", "offline", "version-mismatch"] as const;

type InstallState = (typeof INSTALL)[number];
type AdmissionState = (typeof ADMISSION)[number];
export type ItemState = (typeof ITEM)[number];
type PairingState = (typeof PAIRING)[number];
export type ServiceState = (typeof SERVICE)[number];
export type StorageState = (typeof STORAGE)[number];
export type BucketState = (typeof BUCKET)[number];
export type CapacityState = (typeof CAPACITY)[number];
export type HealthState = (typeof HEALTH)[number];
export type ReachState = (typeof REACH)[number];

export const FINAL: readonly ItemState[] = ["done", "failed", "cancelled", "denied"];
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
// private takes only these, as run --private gives only these. 8 random bytes; ids from before v4.0.0-rc.6 had 4.
export const RANDOM_ID = /^(job|exec)-([0-9a-f]{16}|[0-9a-f]{8})$/;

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
  // A job's ceiling, set as it starts running (JOB_MAX_MS of time awake): no beat renews its lease past it. A
  // workspace has none: it lives while its executor beats.
  deadline?: number;
  ran: boolean; // its command or runner started (W8 or W16): never started again by taskbox
  startedAt?: number;
  vm?: string;
  approvedBy?: string;
  // Set on entering Ending: where cleanup leads, and why.
  ending?: { to: "done" | "failed" | "cancelled"; reason: string };
  reason?: string; // the final state's reason ("exit 1", "interrupted", "denied by X", "by X")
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
  name: string;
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
  // Its storage, and the buckets it holds with their bytes. Older Macs, and Macs that never offered it, leave it out.
  storage?: StorageStatus;
}
export interface StorageStatus {
  state: StorageState;
  until?: number;
  up?: boolean;
  why?: string;
  buckets: { name: string; id: string; owner: string; level: BucketLevel; readers?: string[]; writers?: string[]; state: BucketState; historyDays: number; expireDays?: number; live?: number; history?: number; staged?: number }[];
}

export interface Peer {
  name: string;
  pairing: PairingState;
  key?: string; // pinned public key
  personKey?: string; // its pinned person key: its signatures need Touch ID or the password there
  newKey?: string; // the different key it answered with (Key changed)
  // It still pins this Mac's old person key: due, a handover waits for it to answer; lost, none can be made.
  handover?: "due" | "lost";
  // While Pairing: the keys the code was computed over. Confirming pins exactly these.
  askedKey?: string;
  askedPerson?: string;
  code?: string;
  codeSince?: number;
  asked?: boolean; // the other Mac asked: its person started this pairing there
  watchingSince: number;
  read?: { at: number; protocol: number; status: StatusAnswer }; // observed: never stored
  // What this Mac sent there whose end it has told its person (P.read, P.told), the latest TOLD_KEPT: unset until
  // the first read.
  told?: string[];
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
  // Storage: buckets held here for this Mac and its paired Macs, and the local encrypting endpoint. Older
  // states and apps leave it out: off.
  storage?: boolean;
}

export interface Settings {
  offers: Offers;
  // The separate macOS account whole-Mac work is for, chosen in setup: never the account taskbox runs as. Older
  // states leave it out, and whole-Mac work waits for one.
  wholeMac?: Account;
  caps: Record<WorkKind, number>;
  needs: Record<Need, NeedRec>;
}

// Each one has a raiser in src/shell (test/checks.test.ts): a check nothing raises is never declared.
export const CHECKS = ["tailscale", "github", "softnet", "disk", "disk-hard", "memory", "macos", "clock", "person-key", "person-handover"] as const;
export type CheckId = (typeof CHECKS)[number];

export type Cut = "signed-out" | "no-network";

// What this Mac observes about itself and the tailnet: replaced by each facts event, never stored.
export interface Facts {
  vms: { name: string; os: "macos" | "linux"; taskbox: boolean; memoryGB: number }[];
  ramGB: number;
  failing: CheckId[];
  beat?: { until: number };
  restarts?: { count: number; since: number };
  // selfOnline: Tailscale is up here. linked: false while it is up with no working network under it (Wi-Fi down,
  // a network that wants a browser sign-in); unknown is taken as linked.
  tailnet: { selfOnline: boolean; linked?: boolean; peers: Record<string, boolean> };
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
  store?: StoreFacts; // while storage serves or closes
}

// A bucket's settings, as its owner (the Mac that made it) asks for them. Who reads is who holds its key, which
// only its owner hands out (docs/storage.md): paired, every paired Mac (this one included); private, the owner and
// the Macs listed. Writers: the owner and the Macs listed. History: old versions are kept this many days (0 to
// HISTORY_MAX_DAYS). Expire: objects older than this many days are deleted. The host keeps no key.
export const BUCKET_LEVELS = ["paired", "private"] as const;
export type BucketLevel = (typeof BUCKET_LEVELS)[number];
export const BUCKET_ID = /^[0-9a-f]{32}$/;
export interface BucketSpec {
  name: string;
  // Random, made by the owner at mb: the bucket's identity, so a name removed and made again is a new bucket
  // whose key no Mac already holds. Never changes.
  id: string;
  level: BucketLevel;
  readers?: string[]; // private: the Macs besides the owner that may read
  writers?: string[]; // besides the owner
  historyDays: number;
  expireDays?: number;
}
export interface Bucket extends BucketSpec {
  state: BucketState;
  owner: string;
  since: number;
}
// The storage offer, and the buckets it holds: written by this Mac only. until: winding-down closes then;
// off-kept deletes the kept store then. keep: what closing does with the store (chosen at the start, changeable
// until it completes).
export interface StorageRec {
  state: StorageState;
  since: number;
  until?: number;
  keep?: boolean;
  buckets: Record<string, Bucket>;
}
// The store as the shell last read it (observed, never stored): whether it serves, and each bucket's bytes on
// disk (ciphertext: live objects, old versions, and parts of uploads in progress).
export interface StoreFacts {
  up: boolean;
  why?: string; // it doesn't serve: what happened and what to do
  usage: Record<string, { live: number; history: number; staged: number }>;
  at: number;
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
  storage: StorageRec;
  facts: Facts;
}

// Who sent a command: the Mac it was signed at, the key the shell verified, when it was signed, and
// whether a person confirmed it there: set only by the shell, from a person's proof it checked (person.ts), or a
// handover its old person key signed (handover.ts).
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
  // everything: taskbox's VMs and images go too (Remove everything), not only taskbox itself.
  | { type: "remove"; by: By; now?: boolean; everything?: boolean }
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
  | { type: "set-offers"; by: By; offers: Offers; caps?: Record<WorkKind, number> }
  // The account whole-Mac work is for, picked by the person here from this Mac's accounts (setup); none clears it.
  | { type: "set-whole-mac"; by: By; account?: Account }
  | { type: "pair"; by: By; peer: string; code: string; key: string; person?: string }
  | { type: "confirm-code"; by: By; peer: string; code: string } // code: the one this Mac showed the person, who compared it and said yes
  | { type: "cancel-pairing"; by: By; peer: string }
  | { type: "unpair"; by: By; peer: string }
  | { type: "forget"; by: By; peer: string }
  // A paired Mac (peer, the sender) moves its pinned person key from old to new: sig is old's signature over
  // both, with its person's Touch ID or password (src/shell/handover.ts), checked here before it is taken.
  | { type: "hand-over"; by: By; peer: string; old: string; new: string; sig: string }
  // Quit: taskbox stops on this Mac (the app's Quit, taskbox quit). Only this Mac quits itself.
  | { type: "quit"; by: By }
  // Connect GitHub for GitHub jobs, for this org: the person's browser makes the App (GH1). Again, it starts over.
  | { type: "connect-github"; by: By; org: string }
  // Storage (ST rows): wind down (days, then closing) or close now, keeping the store or deleting it; cancel a
  // wind-down; delete a kept store now.
  | { type: "storage-close"; by: By; now?: boolean; days?: number; keep: boolean }
  | { type: "storage-cancel"; by: By }
  | { type: "storage-delete"; by: By }
  // A bucket here, from its owner (BK rows): made, its settings changed, or removed with its data and history.
  | { type: "bucket-create"; by: By; bucket: BucketSpec }
  | { type: "bucket-set"; by: By; bucket: BucketSpec }
  | { type: "bucket-remove"; by: By; name: string };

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
  | { type: "pair-asked"; peer: string; code: string; key: string; person?: string }
  | { type: "peer-answered"; peer: string; key: string; protocol: number; status: StatusAnswer }
  | { type: "peer-removed"; peer: string }
  // A paired Mac's word that something this Mac sent there ended (its tell): id and why, its own text.
  | { type: "peer-told"; peer: string; id: string; text: string }
  // This Mac's person key moved (rc.6): peer still pins the old one. lost: no handover can be made for it.
  | { type: "handover-due"; peer: string; lost?: boolean }
  | { type: "handover-taken"; peer: string }
  // The store stopped serving (closing is done); a bucket's data and history are deleted.
  | { type: "storage-closed" }
  | { type: "bucket-gone"; name: string };

// Who may send each command: the one list the engine checks (engine.ts authorize). "here": only this Mac, from
// its person, app or CLI. "paired": this Mac or a Mac paired with it, which may send work, end its own, and
// manage this Mac the ways pairing consents to. Each row may narrow it further (an item's own Mac, a person's yes).
// Anything not listed is a fact: only this Mac's own observers and executors report one, and the engine takes
// none that anyone sent.
type Sender = "here" | "paired";
export const SENDERS: Readonly<Record<Command["type"], Sender>> = {
  pause: "paired",
  "pause-now": "paired",
  resume: "paired",
  remove: "here",
  "cancel-setup": "here",
  "set-up-again": "here",
  submit: "paired",
  // Ask first: only a person at the box that would run the job says yes or no, never the Mac that sent it.
  approve: "here",
  deny: "here",
  cancel: "paired", // its own items only
  move: "paired",
  end: "paired",
  serve: "paired",
  close: "paired",
  extend: "paired",
  "set-offers": "here",
  "set-whole-mac": "here",
  pair: "here",
  "confirm-code": "here",
  "cancel-pairing": "here",
  unpair: "paired", // itself only
  forget: "here",
  "hand-over": "paired", // its own person key only
  quit: "here",
  "connect-github": "here",
  "storage-close": "here",
  "storage-cancel": "here",
  "storage-delete": "here",
  // From the bucket's owner, here or a paired Mac (BK rows check it is the owner).
  "bucket-create": "paired",
  "bucket-set": "paired",
  "bucket-remove": "paired",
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
  // An item's or service's folder (items/ID: its order, code, log and outputs) is deleted (W.files, B.prune).
  | { do: "remove-folder"; id: string }
  // GitHub's page to make the App opens in the person's browser here, and the shell reports what comes back.
  | { do: "connect-github"; org: string; attempt: number }
  // Storage: a bucket's data and history deleted (BK3), and the whole store deleted from disk (entering Off).
  | { do: "delete-bucket"; name: string }
  | { do: "delete-store" }
  | { do: "log"; text: string }
  | { do: "log-bug"; text: string };

export const EFFECTS: readonly Effect["do"][] = [
  "open-setup", "announce", "unregister-agent", "delete-own-files",
  "run-removal", "notify", "ask-approval", "tell", "start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm",
  "start-warm", "delete-stale-runners", "show-code", "pin-key", "forget-key", "remove-folder", "connect-github", "delete-bucket", "delete-store", "log", "log-bug",
];
