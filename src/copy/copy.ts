// Every user-facing line taskbox says, as plain text with {slots}, one entry per id. say() is how TS prints one;
// scripts/copy.ts writes the entries marked `app` into app/Sources/Copy.swift, so the app says the same words.
// Kinds: label (a name or title), progress (what is happening), fix (what happened and the exact thing to do),
// bug (what happened, and {BUG}: where to report it). {BUG} is filled in by say(); every other slot by the caller.
// Words here only: whether something was refused is carried by a code (engine.ts CODES), never by matching text.
import { BUG } from "../engine/report.ts";
import { CLI } from "./cli.ts";

export type Kind = "label" | "progress" | "fix" | "bug";
export interface Entry {
  kind: Kind;
  text: string;
  app?: true; // the app shows it itself (with the agent down too), so it goes into Copy.swift
}

export const COPY = {
  ...CLI, // the CLI's words (cli.ts)
  // Between Macs: a message or request one Mac can't take from another.
  "peer.not-paired": { kind: "fix", text: "{peer} isn't paired with {me}: pair again" },
  "peer.not-paired-here": { kind: "fix", text: "{me} isn't paired with {peer}: taskbox pair {peer}" },
  "wire.not-taskbox": { kind: "fix", text: "not a taskbox message" },
  "wire.too-big": { kind: "fix", text: "too big" },
  "wire.not-for-here": { kind: "fix", text: "not a taskbox message for this Mac" },
  "wire.clock": { kind: "fix", text: "the message is more than 5 min old or ahead: check both Macs' clocks" },
  "wire.bad-signature": { kind: "fix", text: "{peer}'s signature doesn't check" },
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
  // The app, when the agent answers no without saying why.
  "app.refused-no-reason": { kind: "bug", text: "taskbox refused, without a reason: {BUG}", app: true },
  // Remove, when no admin approved its one root step: what the pkg placed for every account stays.
  "remove.root-left": { kind: "fix", text: "{path}: an admin removes it with the command sudo rm -rf '{path}', then puts Taskbox.app in the Trash", app: true },
  // A release copy of the engine outside the two places a release runs from (src/shell/placement.ts).
  "placement.elsewhere": {
    kind: "fix",
    text: "This taskbox is a release in {app}, and a release runs only from Taskbox.app in /Applications or ~/Applications, so it did nothing. Use the taskbox command, or open Taskbox from Applications; if it isn't there, install taskbox from its pkg.",
  },
  "placement.agent-elsewhere": { kind: "progress", text: "stopping: this background process runs from {app}, not from Taskbox.app in /Applications or ~/Applications. Taskbox there registers it again." },
} as const satisfies Record<string, Entry>;

export type Id = keyof typeof COPY;

// The slots a text names, {BUG} aside: "{a} and {b}" gives "a" | "b".
type SlotsOf<S extends string> = S extends `${string}{${infer K}}${infer R}` ? (K extends "BUG" ? never : K) | SlotsOf<R> : never;
export type Slots<I extends Id> = SlotsOf<(typeof COPY)[I]["text"]>;
type Args<I extends Id> = [Slots<I>] extends [never] ? [] : [Record<Slots<I>, string | number>];

const SLOT = /\{([A-Za-z]+)\}/g;

// An entry's words with its slots filled in.
export function say<I extends Id>(id: I, ...args: Args<I>): string {
  const slots = (args[0] ?? {}) as Record<string, string | number>;
  return COPY[id].text.replace(SLOT, (_, k: string) => (k === "BUG" ? BUG : String(slots[k])));
}

// The slot names an entry's text uses, {BUG} included, in order of first use.
export function slotsOf(text: string): string[] {
  return [...new Set([...text.matchAll(SLOT)].map((m) => m[1]!))];
}
