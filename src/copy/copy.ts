// Every user-facing line taskbox says, as plain text with {slots}, one entry per id. say() is how TS prints one;
// scripts/copy.ts writes the entries marked `app` into app/Sources/Copy.swift, so the app says the same words, and
// root's (root.ts) into the scripts that run as root.
// Kinds: label (a name or title), progress (what is happening), fix (what happened and the exact thing to do),
// bug (what happened, and {BUG}: where to report it). {BUG} is filled in by say(); every other slot by the caller.
// Words here only: whether something was refused is carried by a code (engine.ts CODES), never by matching text.
import { BUG } from "../engine/report.ts";
import { APP } from "./app.ts";
import { CLI } from "./cli.ts";
import { ENGINE } from "./engine.ts";
import { ROOT } from "./root.ts";
import { SHELL } from "./shell.ts";

export type Kind = "label" | "progress" | "fix" | "bug";
export interface Entry {
  kind: Kind;
  text: string;
  app?: true; // the app shows it itself (with the agent down too), so it goes into Copy.swift
}

export const COPY = {
  ...CLI, // the CLI's words (cli.ts)
  ...APP, // the app's own words (app.ts)
  ...ENGINE, // the engine's words (engine.ts)
  ...SHELL, // the shell's words (shell.ts)
  ...ROOT, // the words of the scripts that run as root (root.ts)
  // Between Macs: a message or request one Mac can't take from another.
  "peer.not-paired": { kind: "fix", text: "{peer} isn't paired with {me}: pair again" },
  "peer.not-paired-here": { kind: "fix", text: "{me} isn't paired with {peer}: taskbox pair {peer}" },
  "wire.not-taskbox": { kind: "fix", text: "not a taskbox message" },
  "wire.too-big": { kind: "fix", text: "too big" },
  "wire.not-for-here": { kind: "fix", text: "not a taskbox message for this Mac" },
  "wire.bad-signature": { kind: "fix", text: "{peer}'s signature doesn't check" },
  "peer.busy": { kind: "fix", text: "{me} is answering too many requests from this address just now: wait a minute, then try again" },
  "peer.offline": { kind: "fix", text: "{peer} is offline, Tailscale says, so nothing was sent: wake {peer}, or open Tailscale on it, then try again" },
  // Pairing (src/shell/peer.ts): an ask this Mac doesn't take, a pairing that ran out, and who Tailscale says asked.
  "pair.whois-unread": { kind: "fix", text: "{me} couldn't ask Tailscale which Mac this is, so it didn't pair: check Tailscale is running on {me}, then pair again" },
  "pair.whois-unknown": { kind: "fix", text: "Tailscale on {me} doesn't know this Mac's address, so it didn't pair: check both Macs are signed in to the same tailnet, then pair again" },
  "pair.whois-mismatch": { kind: "fix", text: "this Mac asked to pair as {peer}, but Tailscale calls it {node}, so it didn't pair: give it the same name in both (its Local hostname in System Settings > General > Sharing, and its name in the Tailscale admin console), then pair again" },
  "pair.expired": { kind: "fix", text: "the pairing with {peer} ran out (5 minutes passed, or taskbox restarted), so nothing was paired: start again with taskbox pair {peer}, or Add a Mac… in Taskbox" },
  "pair.restarted": { kind: "fix", text: "the pairing with {peer} ended because taskbox restarted on this Mac: pair again to finish it" },
  "pair.tailnet": { kind: "label", text: "Tailscale says this is {node}, signed in as {owner}" },
  "engine.unknown-request": { kind: "bug", text: "{sender} sent \"{type}\", which isn't a request taskbox takes: {me} works that out for itself. This is {BUG}." },
  // The agent's start, when its saved state couldn't be read (store.ts load): told once in the activity feed.
  "state.damaged-previous": {
    kind: "bug",
    text: "taskbox's saved state on this Mac was damaged, so it went back to the copy saved just before: the latest change may be missing, so check your jobs. The damaged file is kept for 30 days at {files}. This is {BUG}.",
  },
  "state.damaged-fresh": {
    kind: "bug",
    text: "taskbox's saved state on this Mac was damaged, and so was the copy before it, so taskbox started afresh: the jobs it held are gone, and this Mac needs setting up and pairing again in Taskbox. The damaged files are kept for 30 days at {files}. This is {BUG}.",
  },
  // A job's log or outputs asked for after taskbox deleted them (W.files).
  "job.files-gone": { kind: "fix", text: "{id} ended more than {kept} ago, so its log and outputs were deleted: taskbox keeps them {kept} after a job ends. Run the job again to get them." },
  // Bounds (src/shell/limits.ts, and the engine's QUEUED_MAX and VM_MEMORY_MIN_GB): what a Mac or a job may make
  // this Mac store or hold, each refused or cut with the limit and what to do.
  "bounds.staged-full": { kind: "fix", text: "place the jobs {peer} already sent, or wait up to an hour for the code to be dropped, then send this one again: {peer} already has {held} of code on {me} for jobs it hasn't placed yet, and {me} holds at most {files} archives or {max} from one Mac" },
  "bounds.no-room-code": { kind: "fix", text: "{me} has {free} free, and taking {size} of code would leave less than the {floor} taskbox keeps free: free some space on {me}, then send it again" },
  "bounds.queue-full": { kind: "fix", text: "{peer} already has {max} jobs waiting on {me}, the most taskbox queues from one Mac: wait for some to start, or cancel some (taskbox job list {me}), then place it again" },
  "bounds.vm-memory": { kind: "fix", text: "a VM needs at least {min} GB of memory: use --memory {min} or more" },
  "bounds.outputs-too-big": { kind: "fix", text: "the outputs passed {max}, taskbox's limit, so none came back: leave less in out/, or compress it there first" },
  "bounds.log-full": { kind: "fix", text: "the log reached {max}, taskbox's limit for one job, so the rest of its output is left out: print less, or write it to a file in out/" },
  "bounds.no-room-image": { kind: "fix", text: "{image} is {size} to download, up to {need} once unpacked, and this Mac has {free} free: taskbox keeps {floor} free, so it didn't download it. Free some space on this Mac, or use a smaller image" },
  "bounds.image-pruned": { kind: "progress", text: "deleting {image}: an older copy of one of taskbox's own images, which no job here needs" },
  // The CLI's side: outputs never land on a file already there, and a folder served is a project's, never home or the disk.
  "out.exists": { kind: "fix", text: "{file} is already there, and taskbox doesn't overwrite files: move it, choose another folder, or add --force to overwrite it" },
  "serve.too-wide": { kind: "fix", text: "taskbox won't serve {dir}: everything in it would be on the internet. Serve a folder that holds only the site's files" },
  "serve.too-big": { kind: "fix", text: "{dir} packs to {size}, over the {max} taskbox sends to a service: serve a smaller folder" },
  // The app, when the agent answers no without saying why.
  "app.refused-no-reason": { kind: "bug", text: "taskbox refused, without a reason: {BUG}", app: true },
  // Remove, when no admin approved its one root step: what the pkg placed for every account stays.
  "remove.root-left": { kind: "fix", text: "{path}: taskbox couldn't remove it without an admin: choose Remove… in Taskbox's menu again and approve macOS's prompt, or ask an admin of this Mac to. Then drag Taskbox.app to the Trash", app: true },
  // A release copy of the engine outside the two places a release runs from (src/shell/placement.ts).
  "placement.elsewhere": {
    kind: "fix",
    text: "This taskbox is a release in {app}, and a release runs only from Taskbox.app in /Applications or ~/Applications, so it did nothing. Use the taskbox command, or open Taskbox from Applications; if it isn't there, install taskbox from its pkg.",
  },
  "placement.agent-elsewhere": { kind: "progress", text: "stopping: this background process runs from {app}, not from Taskbox.app in /Applications or ~/Applications. Taskbox there registers it again." },
  // Lowering a safety setting on this Mac (B.offers): only its person can, with Touch ID or the Mac's password.
  "setting.vm": { kind: "label", text: "VM jobs" },
  "setting.host": { kind: "label", text: "host jobs" },
  "setting.github": { kind: "label", text: "GitHub jobs", app: true },
  "setting.no-secrets": { kind: "label", text: "No secrets", app: true },
  "setting.ask": { kind: "label", text: "Ask first", app: true },
  "setting.private": { kind: "label", text: "Private", app: true },
  "setting.cap-host": { kind: "label", text: "host jobs at once" },
  "setting.cap-macos": { kind: "label", text: "macOS VMs at once" },
  "setting.cap-linux": { kind: "label", text: "Linux VMs at once" },
  "setting.turn-on": { kind: "label", text: "turning on {what}" },
  "setting.turn-off": { kind: "label", text: "turning off {what}" },
  "setting.raise": { kind: "label", text: "raising {what} to {n}" },
  "setting.needs-person": { kind: "fix", text: "{changes} needs a person at {mac}: do it in Taskbox's menu there, with Touch ID or the Mac's password." },
  // The command line asks Taskbox for the person's yes to a change that lowers a safety setting.
  "person.ask-only-offers": { kind: "bug", text: "only a change of what this Mac offers, of its whole-Mac account, or of where it sends its health and log, is asked of its person this way. This is {BUG}." },
  "person.ask-replaced": { kind: "fix", text: "another change was asked for after this one, so this one wasn't made: run it again if you still want it" },
  "person.no-answer": { kind: "fix", text: "nobody answered in Taskbox on {mac} within 2 minutes, so nothing changed: run it again and confirm in Taskbox, or change it in Taskbox's menu on {mac}" },
  "person.ask-gone": { kind: "fix", text: "that change isn't waiting any more (it was answered, replaced or timed out): run it again" },
  "person.declined": { kind: "fix", text: "not changed: {why}" },
  "person.no-reason": { kind: "label", text: "Taskbox said no" },
  "person.asking": { kind: "progress", text: "This needs you: Taskbox on {mac} asks for Touch ID or the Mac's password. Waiting for your answer there…" },
  // A host job's own folders (work/folder.ts hostFolders).
  "job.folder-not-private": { kind: "fix", text: "taskbox's folder {path} for this job isn't a folder only this account can open, so the job didn't start. Delete it, then run the job again." },
  // Setup's order (SETUP_AFTER): a step starts only after the ones before it.
  "setup.out-of-order": { kind: "bug", text: "setup tried its {step} step before {before} was finished. This is {BUG}." },
  // Setup's steps, by name, in the app and on the command line alike.
  "setup.step-installer": { kind: "label", text: "taskbox installed", app: true },
  "setup.step-offers": { kind: "label", text: "What this Mac shares", app: true },
  "setup.step-account": { kind: "label", text: "The account taskbox runs as", app: true },
  "setup.step-whole-mac": { kind: "label", text: "The account for whole-Mac work", app: true },
  "setup.step-checks": { kind: "label", text: "This Mac's settings: read, never changed", app: true },
  "setup.step-tailscale": { kind: "label", text: "Tailscale", app: true },
  "setup.step-agent": { kind: "label", text: "taskbox in the background", app: true },
  "setup.step-pair": { kind: "label", text: "Your other Macs", app: true },
  "check.macos-ok": { kind: "label", text: "macOS 26 or later" },
  "check.macos-old": { kind: "fix", text: "taskbox needs macOS 26 or later: Open Software Update" },
  "setup.cant-record": { kind: "bug", text: "setup couldn't record its {step} step ({why}). This is {BUG}." },
  // The whole-Mac account: a separate macOS account whole-Mac work is for, chosen or added in setup.
  "whole.not-needed": { kind: "progress", text: "not needed: this Mac doesn't offer host jobs, so it takes no whole-Mac work" },
  "whole.chosen": { kind: "progress", text: "whole-Mac work runs in {name}'s account" },
  "whole.choose": { kind: "fix", text: "choose the account whole-Mac work runs in, or add a user for it: it is never your own account" },
  "whole.added": { kind: "fix", text: "System Settings is open at Users & Groups: click Add User, make a Standard account (an admin approves it with Touch ID), then come back and choose it here" },
  "whole.own-account": { kind: "fix", text: "{name} is the account taskbox runs as, and whole-Mac work needs a separate one: choose another account, or add a user in System Settings > Users & Groups" },
  "whole.unknown": { kind: "fix", text: "{name} isn't an account on this Mac that whole-Mac work can use: choose one from the list, or add a user in System Settings > Users & Groups" },
  "whole.cant-list": { kind: "fix", text: "taskbox couldn't read this Mac's accounts ({why}): open setup again; if it happens again, restart the Mac" },
  "whole.person": { kind: "fix", text: "choosing the whole-Mac account needs a person at {mac}: choose it in Taskbox's setup there, with Touch ID or the Mac's password" },
  "whole.in-use": { kind: "fix", text: "whole-Mac work is waiting or running here: end it first (taskbox job list), then change the account" },
  "whole.none": { kind: "fix", text: "{mac} has no account for whole-Mac work yet: on {mac}, choose one in Taskbox's setup, or run taskbox setup --whole-mac-account ACCOUNT there" },
  "whole.no-command": { kind: "fix", text: "whole-Mac work runs nothing in taskbox's own account: leave out the command, then reach the Mac with Screen Sharing or ssh as its whole-Mac account and run it there" },
  "whole.no-command-here": { kind: "bug", text: "{id} is whole-Mac work with a command, which taskbox never runs in its own account, so it didn't start. This is {BUG}." },
  // FileVault is the person's choice: its effect is said, never raised as something to fix.
  "check.filevault": { kind: "label", text: "FileVault is on: after a restart this Mac waits at the login screen and takes no work until someone logs in." },
  // GitHub runners (setup/github.ts, hub.ts).
  "github.group-public": { kind: "fix", text: "the runner group {group} on {org} lets public repositories use its runners, so taskbox registers none there: turn off Allow public repositories at {url}" },
  "github.group-unread": { kind: "progress", text: "GitHub answered {status} for {org}'s runner groups: retrying each minute" },
  "github.old-rights": { kind: "fix", text: "{slug} was made by an earlier taskbox with Contents read, which taskbox no longer needs: run taskbox connect github {org} to make one with fewer rights, then delete {slug} at {url}" },
  "github.job-ended": { kind: "fix", text: "GitHub says this job's runner is gone or offline, so GitHub has ended the job and taskbox stopped its VM: see the job's run on GitHub" },
  // Connect GitHub, the shell's part (setup/github.ts, the page on 127.0.0.1); the engine's is in engine.ts.
  "connect.page-done": { kind: "progress", text: "GitHub sent the App to taskbox, which is checking it now. You can close this tab: taskbox and Taskbox's menu show how it goes." },
  "connect.why-status": { kind: "label", text: "GitHub answered {status}" },
  "connect.why-offline": { kind: "label", text: "GitHub couldn't be reached" },
  // Remove's VMs and images (src/shell/remove-data.ts): each step while it runs, and why one wasn't deleted.
  "remove.data-ending": { kind: "progress", text: "waiting for {n} jobs or services to end" },
  "remove.data-step": { kind: "progress", text: "deleting taskbox's VMs and images: {n} of {of} ({size})" },
  "remove.data-unread": { kind: "fix", text: "Tart's list couldn't be read, so nothing in ~/.tart was deleted: taskbox's VMs there are named tb-…; delete the ones you don't need in Finder" },
  "remove.data-tart-failed": { kind: "label", text: "Tart didn't delete it" },
  "remove.github-app": { kind: "fix", text: "Your GitHub App {slug} on GitHub: delete it at {url} if no other Mac uses it", app: true },
  // The app's setup: the whole-Mac account form.
  "app.whole-mac-ask": { kind: "label", text: "Whole-Mac work (Blender, Unreal, any app) runs in a separate account on this Mac, never yours. Choose it, or add a user for it.", app: true },
  "app.whole-mac-none": { kind: "label", text: "This Mac has no other account yet: add a user for whole-Mac work.", app: true },
  "app.whole-mac-add": { kind: "label", text: "Add a user…", app: true },
  // The agent itself: a promise that failed with nothing waiting for it.
  "agent.unhandled": { kind: "bug", text: "taskbox hit an error nothing handled ({why}) and carried on. This is {BUG}." },
  // The app: what macOS's Touch ID or password sheet says for a change of settings, and the menu's Host jobs at once.
  // A host job asking here (Ask first): the exact command it would run, for the person who approves it.
  "approval.runs": { kind: "label", text: "runs here as you: {command}", app: true },
  "app.person-approve-command": { kind: "label", text: "approve {id} on {mac}, which runs: {command}", app: true },
  // This Mac's approval key isn't the one pinned for it (PersonKey.swift): nothing is approved with it until the
  // person accepts it here.
  "person.key-changed": { kind: "fix", text: "this Mac's approval key isn't the one paired Macs know, so nothing is approved with it: if you didn't reset Taskbox's keys, don't accept it (unpair, then pair again); if you did, choose Accept new key in Taskbox's menu on {mac}, with Touch ID or the Mac's password, then try again" },
  "cli.accept-key": { kind: "fix", text: "in Taskbox's menu on this Mac, Accept new key, with Touch ID or the Mac's password" },
  "app.accept-key": { kind: "label", text: "Accept new key", app: true },
  "app.person-accept-key": { kind: "label", text: "accept this Mac's new approval key", app: true },
  "app.hand-over-key": { kind: "label", text: "Hand over key", app: true },
  "app.new-tls-key": { kind: "label", text: "Make a new TLS key", app: true },
  "cli.new-tls-key": { kind: "fix", text: "taskbox tls reset (or Make a new TLS key in Taskbox's menu)" },
  "app.person-hand-over": { kind: "label", text: "give paired Macs this Mac's new approval key, so they keep trusting it", app: true },
  "cli.hand-over-key": { kind: "fix", text: "in Taskbox's menu on this Mac, choose Hand over key, then use Touch ID or the Mac's password (over Screen Sharing, the password)" },
  "handover.bad-sig": { kind: "fix", text: "{mac}'s approval key handover doesn't check against its old key, so it wasn't taken: unpair {mac}, then pair again" },
  "handover.refused": { kind: "fix", text: "{mac} didn't take this Mac's new approval key ({why}): unpair {mac}, then pair again" },
  "app.person-offers": { kind: "label", text: "set {mac} to offer: {offers}", app: true },
  "app.offers-none": { kind: "label", text: "nothing", app: true },
  "app.person-asked": { kind: "label", text: "taskbox offer, on this Mac's command line, asks to {reason}", app: true },
  "app.person-asked-setup": { kind: "label", text: "taskbox setup, on this Mac's command line, asks to {reason}", app: true },
  "app.person-whole-mac": { kind: "label", text: "run whole-Mac work on {mac} in {name}'s account", app: true },
  "app.person-both": { kind: "label", text: "{offers}, and run whole-Mac work there in {name}'s account", app: true },
  "app.setup-whole-mac-pick": { kind: "label", text: "Whole-Mac work runs in", app: true },
  "app.setup-whole-mac-later": { kind: "label", text: "Choose later", app: true },
  "app.host-jobs": { kind: "label", text: "Host jobs at once", app: true },
  "app.host-jobs-help": { kind: "label", text: "how many host jobs run here together, each in its own folder; more needs Touch ID or the password", app: true },
  // OTLP export (telemetry.md §7)
  "app.person-export": { kind: "label", text: "taskbox export, on this Mac's command line, asks to send {mac}'s health and log (secrets cut out) to {url}", app: true },
} as const satisfies Record<string, Entry>;

export type Id = keyof typeof COPY;

// The slots a text names, {BUG} aside: "{a} and {b}" gives "a" | "b".
type SlotsOf<S extends string> = S extends `${string}{${infer K}}${infer R}` ? (K extends "BUG" ? never : K) | SlotsOf<R> : never;
export type Slots<I extends Id> = SlotsOf<(typeof COPY)[I]["text"]>;
type Args<I extends Id> = [Slots<I>] extends [never] ? [] : [Record<Slots<I>, string | number>];

const SLOT = /\{([A-Za-z]+)\}/g;

// A request's event name as a person says it, for the refusals that name one in {type}.
const PLAIN_VERB: Record<string, string> = {
  "pause-now": "pause now",
  "set-offers": "change what this Mac offers",
  "set-whole-mac": "change the whole-Mac account",
  "set-export": "change where this Mac sends its health and log",
  "confirm-code": "confirm a pairing",
};
const VERB_SLOT = new Set<string>(["engine.here-only", "engine.cant-while", "engine.cant-while-pairing", "item.only-sender", "service.only-starter", "service.only-starter-or"]);
const plainVerb = (type: string): string => PLAIN_VERB[type] ?? type.replace(/-/g, " ");

// An entry's own "this is {BUG}", with what leads into it: dropped when a slot already says where to report
// (a bug's words inside a bug's words), so the link is given once.
export const OWN_BUG = /\. This is \{BUG\}(?=[.;]|$)|[,:;]? ?(?:if it lasts, )?(?:this is |it's )?\{BUG\}/i;

// An entry's words with its slots filled in.
export function say<I extends Id>(id: I, ...args: Args<I>): string {
  const slots = (args[0] ?? {}) as Record<string, string | number>;
  const text = Object.values(slots).some((v) => String(v).includes(BUG)) ? COPY[id].text.replace(OWN_BUG, "") : COPY[id].text;
  return text.replace(SLOT, (_, k: string) => (k === "BUG" ? BUG : k === "type" && VERB_SLOT.has(id) ? plainVerb(String(slots[k])) : String(slots[k])));
}

// The slot names an entry's text uses, {BUG} included, in order of first use.
export function slotsOf(text: string): string[] {
  return [...new Set([...text.matchAll(SLOT)].map((m) => m[1]!))];
}
