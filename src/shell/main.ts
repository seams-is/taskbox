// taskbox's CLI on the new engine: a thin client. Each command sends one request to this Mac's background
// process over the local socket and prints what the engine shows (view and status). It keeps no state and
// never uses sudo. A command names another Mac as its last word: taskbox pause mac-b.
//
// One table (COMMANDS, below) holds every command: its name, arguments, flags, help line and handler. Help is
// generated from it, and a flag or an argument the command doesn't take is refused, naming it. The words are
// in the copy table (src/copy/cli.ts), said with say().
import { say } from "../copy/copy.ts";
import { CONNECT_WAIT_MS, CONNECTING, LOG_WAIT_MS, type Headline, type ItemSpec, type ItemState, isFinal, type NeedState, type JobProgress, OFFER_NAMES, progressText, reasonText, OFFER_WORDS, type OfferRow, type Offers, SERVICE_DEFAULT_MS, type ServiceExit, type ServiceSpec, type SetupStep, spaced, type StatusAnswer, exportProblem, unpairEnds, type View, VM_MEMORY_MIN_GB, type WorkKind } from "../engine/index.ts";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { DEFAULT_IMAGES, imageProblem, OUT_DIR, serveFolderProblem } from "./work/order.ts";
import { resolve } from "node:path";
import type { Packed } from "./source.ts";
import type { SetupAsk } from "./setup.ts";
import { BOTH } from "./person.ts";
import { LOG_PATH } from "./report.ts";
import { ERR, NOTE } from "./work/folder.ts";
import { plain } from "./plain.ts";
import { type About, exportText, type UpdateSaid, updateSaidText } from "./about.ts";
import { checkLines, commandFor, hhmm, vmLines, type Where } from "./diagnose.ts";
import { EMPTY_HINT, isAddress, type MacList, type MacRow, named, pick, rowLine, sameName } from "./machines.ts";
import { isDirectAddress } from "./direct.ts";
import { BONJOUR_SETTLE_MS } from "./bonjour.ts";

export interface Io {
  call(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  stream(req: Record<string, unknown>, onLine: (v: Record<string, unknown>) => boolean | void): Promise<void>;
  out(line: string): void;
  err?(line: string): void; // stderr: taskbox exec's command's own, and taskbox's words around it (else out)
  tty: boolean; // a person at a terminal, who can answer prompts. It proves nothing: a person's yes is made in the app
  prompt(q: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  // A folder's full path, if it is one on this Mac; and a variable of the CLI's own environment.
  folder?(path: string): string | undefined;
  env?(name: string): string | undefined;
  // false: no one at this Mac's screen sees what the CLI opens (over ssh, or another account is logged in there).
  screen?(): boolean;
  // taskbox start: opens Taskbox, which starts the background process, and waits for it to answer.
  start?(): Promise<{ ok: true } | { ok: false; why: string }>;
  version?: string;
  // A job's code: the folder named, or the repo the CLI runs in at HEAD (undefined: in no repo). source.ts.
  pack?(dir?: string): Promise<Packed | { why: string } | undefined>;
  // A request with a file's bytes after it, as a stream; the agent's answer.
  upload?(req: Record<string, unknown>, file: string): Promise<Record<string, unknown>>;
  // Outputs (an archive of out/) into a folder here; or why not.
  unpack?(archive: string, dir: string, force?: boolean): Promise<string | undefined>;
}


// Over ssh, a fix that needs Installer is said as a command to paste, for this CLI's version's pkg.
export const whereOf = (io: Io): Where => (io.version && io.screen?.() === false ? { ssh: { version: io.version } } : {});

// What every command that needs the background process says while it's stopped (quit, or not started yet).
export const NOT_RUNNING = say("cli.not-running");

// The Ask first setting's words, the same in Taskbox's setup and menu (SetupView.swift, MenuContent.swift).

type Flags = Record<string, string | true>;
type Send = (event: Record<string, unknown>, on?: string, extra?: Record<string, unknown>) => Promise<Record<string, unknown>>;

// What a command takes. A flag with an arg takes a value (--since 1h); required ones show before the arguments.
interface Flag {
  name: string;
  arg?: string;
  required?: true;
  hidden?: true; // accepted, and left out of the help
}

// The state a handler works with: what was typed, and the questions every command asks of the background process.
interface Ctx {
  io: Io;
  now: () => number;
  rest: string[]; // the words after the command's name
  flags: Flags;
  command?: string[]; // the words after --
  cmd: Command;
  fail(why: string): number;
  answer(r: Record<string, unknown>, what: string): number;
  noMac(name: string): number; // a word that was meant as a Mac is none this one knows
  look(): Promise<unknown>;
  view(): Promise<Record<string, unknown>>;
  // on: the machine as typed (the background process resolves it); mid: its id, for the view's maps.
  macOf(ws: string[]): Promise<{ v: Record<string, unknown>; on: string | undefined; mid: string | undefined; ws: string[] }>;
  send: Send;
}

interface Command {
  name: string; // "status", or two words for a sub-command: "job list"
  args?: string; // the words it takes, as help shows them: "[MAC]"
  max?: number; // how many words it takes after its name; more are refused. Unset: the handler says
  flags?: Flag[];
  command?: true | "optional"; // takes -- COMMAND...
  group: number; // help puts a blank line between groups
  help: () => string;
  more?: { usage: string; help: () => string }[]; // other ways to use it, as extra help rows
  hidden?: true; // not in the help, and its flags aren't checked: it only says what to type
  here?: true; // acts on this Mac only: a word after it is refused, saying so
  run(c: Ctx): Promise<number>;
}

const JSON_FLAG: Flag = { name: "json" };

const sentence = (text: string) => `${text}.`;
// A line printed under another: set in two spaces.
const indent = (line: string) => `  ${line}`;

const flagText = (f: Flag) => `--${f.name}${f.arg ? ` ${f.arg}` : ""}`;

// A command's usage, as the help and a refusal show it: taskbox log [MAC] [--since 1h] [--follow] [--json].
export function usageOf(c: Command): string {
  const flags = (c.flags ?? []).filter((f) => !f.hidden);
  return [
    "taskbox",
    c.name,
    ...flags.filter((f) => f.required).map(flagText),
    c.args,
    ...flags.filter((f) => !f.required).map((f) => `[${flagText(f)}]`),
    c.command ? (c.command === "optional" ? "[-- COMMAND...]" : "-- COMMAND...") : undefined,
  ].filter(Boolean).join(" ");
}

// Text in lines of at most width, broken between words; a [bracketed flag] is one word.
const wrap = (text: string, width: number): string[] => {
  const lines: string[] = [];
  for (const w of text.match(/\[[^\]]*\]|\S+/g) ?? []) {
    const last = lines.length - 1;
    if (last >= 0 && lines[last]!.length + 1 + w.length <= width) lines[last] += ` ${w}`;
    else lines.push(w);
  }
  return lines;
};

// The help: each command's usage and its line, from the table.
const HELP_COL = 41;
function helpRows(c: { usage: string; help: string }): string[] {
  const words = wrap(c.help, 100 - HELP_COL);
  const pad = " ".repeat(HELP_COL);
  if (c.usage.length + 2 < HELP_COL) return [`  ${c.usage.padEnd(HELP_COL - 3)} ${words[0]}`, ...words.slice(1).map((l) => pad + l)];
  // A usage too long for a line goes on to the next, set in.
  return [...wrap(c.usage, 96).map((l, i) => (i ? `      ${l}` : `  ${l}`)), ...words.map((l) => pad + l)];
}

function usageText(): string {
  const out = [...wrap(say("cli.help.intro"), 90), ""];
  let group = 0;
  for (const c of COMMANDS) {
    if (c.hidden) continue;
    if (group && c.group !== group) out.push(...(group === 4 ? [`  ${say("cli.help.approving")}`] : []), "");
    group = c.group;
    out.push(...helpRows({ usage: usageOf(c), help: c.help() }));
    for (const m of c.more ?? []) out.push(...helpRows({ usage: m.usage, help: m.help() }));
  }
  return out.join("\n");
}

type Args = { words: string[]; flags: Flags; command?: string[] };
// The flags that take a value: every command's, so a value is read before the command is known.
const valueFlags = () => new Set(COMMANDS.flatMap((c) => (c.flags ?? []).filter((f) => f.arg).map((f) => f.name)));
export function parse(argv: string[]): Args {
  const words: string[] = [];
  const flags: Flags = {};
  const valued = valueFlags();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") return { words, flags, command: argv.slice(i + 1) };
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      flags[k] = v ?? (valued.has(k) ? (argv[++i] ?? "") : true);
    } else words.push(a);
  }
  return { words, flags };
}

// The words a LIST takes, in the order taskbox offer says them back.
const OFFER_KEYS = { vm: "vm", host: "host", github: "github", "no-secrets": "noSecrets", private: "private", diagnostics: "diagnostics" } as const;
export function offersOf(list: string): Offers | string {
  const o: Offers = { vm: false, host: false, github: false, noSecrets: false };
  if (list === "none") return o;
  for (const w of list.split(",").map((x) => x.trim())) {
    if (!Object.hasOwn(OFFER_KEYS, w)) return say("cli.offer.unknown", { word: w });
    o[OFFER_KEYS[w as keyof typeof OFFER_KEYS]] = true;
  }
  return o;
}

export function line(name: string, h: Headline | undefined, now: number, width = 14): string {
  if (!h) return `${name.padEnd(width)} ${say("cli.status.not-paired")}`;
  const asOf = h.grey && h.asOf ? say("cli.status.as-of", { secs: Math.max(0, Math.round((now - h.asOf) / 1000)) }) : "";
  const tail = [h.detail, h.since ? say("cli.status.since", { time: hhmm(h.since) }) : "", asOf].filter(Boolean).join(", ");
  return `${name.padEnd(width)} ${h.word}${tail ? `: ${tail}` : ""}${h.action ? `  [${h.action}]` : ""}`;
}

// A service this Mac offers, in its state: "  GitHub jobs: Waiting for setup, GitHub isn't connected yet  [taskbox connect github]".
export const offeredLine = (r: View["offered"][number], w: Where = {}) => `  ${r.name}: ${[r.word, r.detail, r.checked !== undefined ? say("cli.status.checked", { time: hhmm(r.checked) }) : ""].filter(Boolean).join(", ")}${r.action ? `  [${commandFor(r.action, w)}]` : ""}`;

export function show(v: Record<string, unknown>, now: number, only?: string, w: Where = {}): string[] {
  const view = v.view as View;
  const name = v.name as string;
  const out: string[] = [];
  if (view.banner) out.push(view.banner);
  const width = Math.max(name.length, ...view.peers.map((p) => p.name.length)) + 2;
  if (!only || only === name) out.push(line(name, view.self, now, width), ...(view.self.more ? [`  ${view.self.more}`] : []), ...(view.offered ?? []).map((r) => offeredLine(r, w)));
  const failed = v.updateFailed as UpdateSaid | undefined;
  if (failed && (!only || only === name)) out.push(`  ${say("cli.status.update-failed", { said: updateSaidText(failed, hhmm(failed.at)) })}`);
  for (const p of view.peers) if (!only || only === p.name) out.push(line(p.name, p.headline, now, width), ...(p.headline?.more ? [`  ${p.headline.more}`] : []), ...(p.calls ? [`  ${say("cli.mac-calls", { name: p.calls })}`] : []), ...(p.offers ? [`  ${p.offers}`] : []), ...(p.skew ? [`  ${p.skew}`] : []));
  for (const s of (v.steps as { step: string; state: string; detail?: string }[] | undefined) ?? []) out.push(`  ${s.state === "done" ? "done" : s.state.padEnd(14)} ${s.step}${s.detail ? `: ${s.detail}` : ""}`);
  for (const p of (v.pairing as { peer: string; name?: string; code: string; grants?: string }[]) ?? []) out.push(pairingLine(p.name ?? p.peer, p.code, p.grants));
  for (const n of view.needsYou)
    if (!only || only === n.mac) out.push(say("cli.status.needs-you", { mac: n.mac, text: n.text, action: n.action ? ` [${commandFor(n.action, w)}]` : "" }));
  for (const a of view.alarms) out.push(`! ${a.text}`);
  return out;
}

const kinds: WorkKind[] = ["macos", "linux", "host"];

// "90s", "30m", "2h": a service's time.
export function durationOf(t: string): number | undefined {
  const m = /^(\d+)(s|m|h)$/.exec(t.trim());
  return m ? Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"] : undefined;
}

// owner/name@ref or https://host/path@ref: a public git repo at a commit, branch or tag.
export function repoOf(spec: string): { repo: string; ref: string } | undefined {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return undefined;
  const [name, ref] = [spec.slice(0, at), spec.slice(at + 1)];
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.startsWith("-")) return undefined;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) return { repo: `https://github.com/${name}.git`, ref };
  return /^https:\/\/[^\s'"@]+$/.test(name) ? { repo: name, ref } : undefined;
}

type ServiceRow = NonNullable<StatusAnswer["services"]>[number];
// Every service this Mac knows of: its own, and each paired Mac's at its last read.
const servicesOf = (v: Record<string, unknown>): { mac: string; s: ServiceRow }[] => [
  ...((v.services as ServiceRow[] | undefined) ?? []).map((s) => ({ mac: v.name as string, s })),
  ...Object.entries((v.peerServices as Record<string, ServiceRow[]> | undefined) ?? {}).flatMap(([id, list]) => list.map((s) => ({ mac: (v.names as Record<string, string> | undefined)?.[id] ?? id, s }))),
];


// One code, the same on both Macs: the person compares them, and approves in Taskbox on each, which asks for
// Touch ID or the password (the CLI can't). grants: what pairing lets peer do here (pairingGrant), as Taskbox says.
export const pairingLine = (peer: string, code: string, grants?: string) => `${say("cli.pairing", { peer, code: spaced(code) })}${grants ? `\n  ${grants}` : ""}`;

class Stop extends Error {}

// When the background process answering isn't this version: after an install, it restarts once no work runs.
export const agentSkew = (r: Record<string, unknown>, mine: string, who: string): string => {
  const was = typeof r.agent === "string" ? say("cli.skew-still", { version: r.agent }) : say("cli.skew-older");
  return r.restartDue === mine ? say("cli.skew-restarting", { was, mine }) : say("cli.skew-restart-later", { was, who, mine });
};

export async function main(argv: string[], io: Io, now: () => number): Promise<number> {
  // Every line printed is made plain (plain.ts): a job's log and the words of other Macs reach the terminal as text.
  const { out, err } = io;
  io = { ...io, out: (l) => out(plain(l)), ...(err ? { err: (l: string) => err(plain(l)) } : {}) };
  // Said once, the first time an answer comes from another version (not in --json, whose lines are JSON only).
  const mine = io.version;
  if (mine && !argv.includes("--json")) {
    let said = false;
    const check = (r: Record<string, unknown>) => {
      if (said || (r.ok !== true && !("agent" in r)) || r.agent === mine) return;
      said = true;
      io.out(agentSkew(r, mine, say("cli.this-cli")));
    };
    const { call, stream } = io;
    io = { ...io, call: async (req) => {
      const r = await call(req);
      check(r);
      return r;
    }, stream: (req, f) => stream(req, (v) => (check(v), f(v))) };
  }
  try {
    return await run(argv, io, now);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    io.out(e.message);
    return 1;
  }
}

// The name a mistyped word was most likely meant as: one or two letters off (one in a short word), swapped
// letters counting one; none when two are as close.
export function closest(word: string, names: string[]): string | undefined {
  const off = (a: string, b: string) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
    return d[a.length]![b.length]!;
  };
  const near = [...new Set(names)].map((n) => ({ n, d: off(word, n) })).filter((x) => x.d <= (word.length <= 4 ? 1 : 2)).sort((x, y) => x.d - y.d);
  return near[0] && near[0].d < (near[1]?.d ?? Infinity) ? near[0].n : undefined;
}

// The command a command line names: two words for a sub-command (job list), else one.
const find = (words: string[]): Command | undefined => COMMANDS.find((c) => c.name === words.slice(0, 2).join(" ")) ?? COMMANDS.find((c) => c.name === words[0]);

async function run(argv: string[], io: Io, now: () => number): Promise<number> {
  const { words, flags, command } = parse(argv);
  const fail = (why: string) => (io.out(why), 1);
  if (words.length === 0 && flags.version === true) return io.out(io.version ?? say("cli.unknown-version")), 0;
  if (words.length === 0) return io.out(USAGE), 0;
  const cmd = find(words);
  if (!cmd) {
    const near = closest(words[0]!, COMMANDS.filter((c) => !c.hidden).map((c) => c.name.split(" ")[0]!));
    return fail([say("cli.unknown-command", { cmd: words[0]!, near: near ? ` ${say("cli.near", { word: `taskbox ${near}` })}` : "" }), USAGE].join("\n\n"));
  }
  // taskbox COMMAND --help: that command's usage and what it does.
  if (flags.help === true && !cmd.hidden) return io.out(helpRows({ usage: usageOf(cmd), help: cmd.help() }).join("\n")), 0;
  const rest = words.slice(cmd.name.split(" ").length);
  if (!cmd.hidden) {
    const known = (cmd.flags ?? []).map((f) => f.name);
    const bad = [...Object.keys(flags).filter((k) => !known.includes(k)), ...(command && !cmd.command ? ["--"] : [])][0];
    if (bad !== undefined) {
      const near = bad === "--" ? undefined : closest(bad, [...(cmd.flags ?? []).filter((f) => !f.hidden).map((f) => f.name), "help"]);
      return fail(say("cli.bad-flag", { flag: bad === "--" ? "--" : `--${bad}`, cmd: cmd.name, near: near ? ` ${say("cli.near", { word: `--${near}` })}` : "", usage: usageOf(cmd) }));
    }
    if (cmd.here && rest.length) return fail(say("cli.acts-here", { cmd: cmd.name, mac: rest[0]! }));
    if (cmd.max !== undefined && rest.length > cmd.max) return fail(say("cli.extra-arg", { word: rest[cmd.max]!, cmd: cmd.name, usage: usageOf(cmd) }));
  }
  const answer = (r: Record<string, unknown>, what: string): number => (r.ok ? (io.out(what), 0) : fail(whyOf(r)));
  // The person looks: GitHub is read again in the background; what shows now is the last read, with its time
  // (an agent too old for it says no; that's fine).
  const look = () => io.call({ op: "recheck" }).catch(() => undefined);
  const view = async () => {
    const v = await io.call({ op: "view" });
    if (!v.ok) throw new Stop(whyOf(v));
    return v;
  };
  // The machine a command acts on: its last word, when that is this one or a ready paired one, by id or by a name
  // only one has (resolve). A name two share is refused with their ids, so a command never lands on the wrong one.
  const macOf = async (ws: string[]) => {
    const v = await view();
    const last = ws[ws.length - 1];
    if (!last) return { v, on: undefined, mid: undefined, ws };
    const peers = (v.view as View).peers.filter((p) => p.reach !== undefined || p.id === last);
    const hits = named({ id: String(v.id), name: String(v.name) }, peers, last);
    if (hits.length > 1) throw new Stop(sameName(last, hits));
    const hit = hits[0];
    if (!hit) return { v, on: undefined, mid: undefined, ws };
    return hit.id === v.id ? { v, on: undefined, mid: undefined, ws: ws.slice(0, -1) } : { v, on: hit.name, mid: hit.id, ws: ws.slice(0, -1) };
  };
  const send: Send = async (event, on, extra = {}) => io.call({ op: "command", event, ...(on ? { on } : {}), ...extra });
  const noMac = (name: string) => fail(say("cli.no-mac", { mac: name }));
  return cmd.run({ io, now, rest, flags, ...(command ? { command } : {}), cmd, fail, answer, noMac, look, view, macOf, send });
}

type JobRow = { id: string; state: string; kind: string; from: string; reason?: string; step?: string; n?: number; percent?: number; text?: string; private?: boolean };
const said = (i: JobRow) => progressText(i) ?? i.reason;
const privately = (i: JobRow) => (i.private ? ` ${say("cli.job.private")}` : "");
const jobRow = (i: JobRow) => `${say("cli.job-row", { id: i.id.padEnd(20), state: i.state.padEnd(10), kind: i.kind.padEnd(6), from: i.from })}${privately(i)}${said(i) ? `: ${said(i)}` : ""}`;

// What a job command reads: the Mac it names, and that Mac's jobs, with the older ones a page at a time.
async function jobSide(c: Ctx) {
  const { v, on, mid, ws } = await c.macOf(c.rest);
  // Each job's from is a machine's id: shown by its name.
  const names = (v.names as Record<string, string> | undefined) ?? {};
  const named = (list: JobRow[]) => list.map((i) => ({ ...i, from: names[i.from] ?? i.from }));
  const items = named(mid ? ((v.peerItems as Record<string, JobRow[]>)[mid] ?? []) : (v.items as JobRow[]));
  const here = on ?? String(v.name);
  const onText = on ? ` ${on}` : "";
  // Jobs that finished more than a day ago aren't in status: the items op reads them, a page at a time.
  const older = async (q: Record<string, unknown>): Promise<{ ok: true; items: JobRow[]; next?: unknown } | { ok: false; why: string }> => {
    const r = await c.io.call({ op: "items", ...q, ...(on ? { on } : {}) });
    return r.ok ? { ok: true, items: Array.isArray(r.items) ? named(r.items as JobRow[]) : [], ...(r.next ? { next: r.next } : {}) } : { ok: false, why: whyOf(r) };
  };
  return { v, on, mid, ws, items, here, onText, older };
}

async function jobList(c: Ctx): Promise<number> {
  const { v, mid, items, here, onText, older } = await jobSide(c);
  if (c.flags.all) {
    let n = 0;
    for (let before: unknown; ; ) {
      const r = await older(before ? { before } : {});
      if (!r.ok) return c.fail(r.why);
      for (const i of r.items) c.io.out(jobRow(i)), n++;
      if (!r.next) break;
      before = r.next;
    }
    if (!n) c.io.out(say("cli.job.nothing", { mac: here }));
    return 0;
  }
  if (!items.length) c.io.out(say("cli.job.nothing", { mac: here }));
  for (const i of items) c.io.out(jobRow(i));
  const left = Number((mid ? (v.peerOlder as Record<string, number> | undefined)?.[mid] : v.older) ?? 0);
  if (left) c.io.out(say("cli.job.older", { n: left, on: onText }));
  return 0;
}

// The job a command names, from the Mac's open and last day's jobs, else asked for by id; or why it can't be read.
type Named = { i: JobRow; id: string; on?: string; here: string; onText: string } | { why: string; unread?: { id: string; on?: string } };
async function jobNamed(c: Ctx, sub: "show" | "wait"): Promise<Named> {
  const { on, ws, items, here, onText, older } = await jobSide(c);
  const id = ws[0];
  if (!id) return { why: say("cli.job.usage-id", { sub }) };
  let i = items.find((x) => x.id === id);
  if (!i) {
    const r = await older({ id });
    if (!r.ok) return { why: r.why, unread: { id, ...(on ? { on } : {}) } };
    i = r.items.find((x) => x.id === id);
  }
  if (!i) return { why: say("cli.job.not-found", { id, mac: here, on: onText }) };
  return { i, id, ...(on ? { on } : {}), here, onText };
}

async function jobShow(c: Ctx): Promise<number> {
  const j = await jobNamed(c, "show");
  if ("why" in j) return c.fail(j.why);
  const { i, id, on, here, onText } = j;
  // The checklist comes with its log, which only the Mac that sent it and the Mac that ran it may read. END: none
  // of the log's text, only where it stands.
  const r = await c.io.call({ op: "logs", id, offset: END, ...(on ? { on } : {}) });
  const p = r.ok && r.progress && typeof r.progress === "object" ? (r.progress as JobProgress) : undefined;
  const first = p?.steps[0]?.at;
  const time = first && !["done", "failed", "cancelled"].includes(i.state) ? ` ${say("cli.job.for", { time: took(c.now() - first) })}` : "";
  // A final reason taskbox gave as a word is said in full here, with what to do (job list keeps the word).
  const why = isFinal(i.state as ItemState) && i.reason ? reasonText(i.reason, here, on) : said(i);
  c.io.out(say("cli.job.line", { id, mac: here, state: i.state, time, kind: i.kind, from: i.from, private: privately(i), said: why ? `: ${why}` : "" }));
  // Private, and this isn't the Mac that sent it: the Mac that ran it says why there's no checklist.
  if (!r.ok && i.private) c.io.out(indent(whyOf(r)));
  if (!p?.steps.length) return 0;
  for (const l of checklist(p, c.now())) c.io.out(indent(l));
  c.io.out(indent(say("cli.job.steps-note", { id, on: onText, verb: r.final === true ? say("cli.job.prints") : say("cli.job.follows") })));
  return 0;
}

// taskbox job wait: no log, only where the job stands, held by the agent until it moves; then how it ended,
// and the exit status taskbox run would have given. A Mac that can't be asked now is waited for, as job logs does.
async function jobWait(c: Ctx): Promise<number> {
  const j = await jobNamed(c, "wait");
  if ("why" in j && !j.unread) return c.fail(j.why);
  const { id, on } = "why" in j ? j.unread! : j;
  return exitOf(await follow(c.io, c.now, id, on, { from: END, sub: "wait" }));
}

// How taskbox run exits for a job that ended so (or undefined: it couldn't be followed): the job's own status
// once done, else 1.
const exitOf = (end: { state: string; reason?: string } | undefined): number => {
  if (end?.state !== "done") return 1;
  const exit = /^exit (\d+)$/.exec(end.reason ?? "");
  return exit ? Number(exit[1]) : 0;
};

// job logs, outputs, cancel and end name a job first.
async function jobWith(c: Ctx, sub: "logs" | "outputs" | "cancel" | "end"): Promise<number> {
  const { on, ws, onText } = await jobSide(c);
  const id = ws[0];
  if (!id) return c.fail(say("cli.job.usage-id", { sub }));
  if (sub === "logs") return (await follow(c.io, c.now, id, on)) ? 0 : 1;
  if (sub === "outputs") {
    if (!ws[1]) return c.fail(say("cli.job.usage-outputs", { id, on: onText }));
    return (await outputs(c.io, c.now, id, ws[1], on, c.flags.force === true)) ? 0 : 1;
  }
  return c.answer(await c.send({ type: sub, id }, on), sub === "end" ? say("cli.job.ending", { id }) : say("cli.job.cancelling", { id }));
}

// Setup's steps, by name, as the app shows them.
const STEP_TITLES: Record<SetupStep, string> = {
  installer: say("setup.step-installer"),
  offers: say("setup.step-offers"),
  account: say("setup.step-account"),
  "whole-mac": say("setup.step-whole-mac"),
  checks: say("setup.step-checks"),
  tailscale: say("setup.step-tailscale"),
  agent: say("setup.step-agent"),
  pair: say("setup.step-pair"),
};

// Sets this Mac up, answering what it asks: the background process says what it needs, and goes on once it has it.
async function setup(c: Ctx): Promise<number> {
  const { io, flags } = c;
  let offers: Offers | string | undefined = typeof flags.offer === "string" ? offersOf(flags.offer) : undefined;
  if (typeof offers === "string") return c.fail(offers);
  let account = flags.yes === true;
  if (flags.later === true && flags.tailscale === true) return c.fail(say("cli.setup.tailscale-both"));
  let tailscale: "install" | "later" | undefined = flags.later === true ? "later" : flags.tailscale === true ? "install" : undefined;
  // The whole-Mac account, by name; "add" opens System Settings to add one.
  let whole = typeof flags["whole-mac-account"] === "string" ? flags["whole-mac-account"] : undefined;
  for (;;) {
    const pick = whole === "add" ? { addUser: true } : whole ? { wholeMac: whole } : {};
    const r = await io.call({ op: "setup", ...(offers ? { offers } : {}), ...(account ? { account } : {}), ...pick, ...(tailscale ? { tailscale } : {}) });
    if (tailscale === "install") tailscale = undefined;
    if (whole === "add") whole = undefined;
    // What it offers and the whole-Mac account, picked together: one yes in Taskbox names both.
    if (!r.ok && r.code === "needs-person" && r.person === BOTH && typeof offers === "object" && whole) {
      const yes = await withPerson(c, r, { type: "set-offers", offers }, say("cli.this-mac"), { wholeMac: whole });
      if (!yes.ok) return c.fail(whyOf(yes));
      whole = undefined; // chosen with the offers: the next pass goes on from there
      continue;
    }
    // The whole-Mac account is the person's to choose: they say yes in Taskbox, then setup goes on.
    if (!r.ok && r.code === "needs-person" && r.person === "set-whole-mac" && whole) {
      const yes = await withPerson(c, r, { type: "set-whole-mac", account: { name: whole } }, say("cli.this-mac"));
      if (!yes.ok) return c.fail(whyOf(yes));
      whole = undefined; // chosen: the next pass goes on from there
      continue;
    }
    // What it offers lowers safety from nothing offered: the person says yes in Taskbox, then setup goes on.
    if (!r.ok && r.code === "needs-person" && offers) {
      const yes = await withPerson(c, r, { type: "set-offers", offers }, say("cli.this-mac"));
      if (!yes.ok) return c.fail(whyOf(yes));
      continue;
    }
    if (!r.ok) return c.fail(whyOf(r));
    for (const s of r.steps as { step: SetupStep; state: string; detail?: string }[]) io.out(indent(`${s.state.padEnd(14)} ${STEP_TITLES[s.step] ?? s.step}${s.detail ? `: ${s.detail}` : ""}`));
    if (r.installed) {
      io.out(say("cli.setup.done"));
      for (const o of (r.offered as OfferRow[] | undefined) ?? []) io.out(offeredLine({ ...o, name: OFFER_NAMES[o.type], word: OFFER_WORDS[o.state] }, whereOf(io)));
      return 0;
    }
    const ask = r.ask as SetupAsk | undefined;
    if (!ask) return io.out(say("cli.setup.waiting")), 0;
    if (ask.tailscale) {
      if (!io.tty) return io.out(say("cli.setup.tailscale-waiting")), 0;
      let t = (await io.prompt(`${say("cli.setup.tailscale-prompt")} `)).trim().toLowerCase();
      // Another word isn't Return: it is named, and asked again.
      while (t && t !== "later" && t !== "tailscale") t = (await io.prompt(`${say("cli.setup.tailscale-unknown", { word: t })} `)).trim().toLowerCase();
      tailscale = t === "later" ? "later" : t === "tailscale" ? "install" : undefined;
      continue;
    }
    const names = ask.wholeMac ? ask.wholeMac.accounts.join(", ") || say("cli.setup.whole-mac-none") : "";
    if (!io.tty && ask.wholeMac && !ask.offers && !ask.account) return c.fail(say("cli.setup.needs-whole-mac", { list: names }));
    if (!io.tty) return c.fail(say("cli.setup.needs-answers", { yes: ask.account || ask.offers ? " --yes" : "" }));
    if (ask.offers && !offers) {
      offers = offersOf((await io.prompt(`${say("cli.setup.offers-prompt")} `)).trim() || "none");
      if (typeof offers === "string") return c.fail(offers);
    }
    if (ask.account && !account) {
      const yes = (await io.prompt(`${say("cli.setup.account-prompt", { account: ask.account })} `)).trim().toLowerCase();
      if (yes !== "yes" && yes !== "y") return c.fail(say("cli.setup.account-no"));
      account = true;
    }
    // Asked with the offers, the account is only for host jobs: picked now, so one yes covers both.
    if (ask.wholeMac && (!ask.offers || (typeof offers === "object" && offers.host)) && !whole) {
      const typed = (await io.prompt(`${say("cli.setup.whole-mac-prompt", { list: names })} `)).trim();
      if (!typed) return c.fail(say("cli.setup.needs-whole-mac", { list: names }));
      whole = typed;
    }
  }
}

// A change only this Mac's person may make (it lowers a safety setting): Taskbox asks them for Touch ID or the
// Mac's password, and the CLI waits for their answer. Any process can run the CLI, so it never stands for them.
async function withPerson(c: Ctx, r: Record<string, unknown>, event: Record<string, unknown>, mac: string, also: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  if (r.ok || r.code !== "needs-person") return r;
  c.io.out(say("person.asking", { mac }));
  return c.io.call({ op: "ask-person", event, ...also });
}

async function offer(c: Ctx): Promise<number> {
  const { v, on, ws } = await c.macOf(c.rest);
  if (on && on !== v.name) return c.fail(say("cli.offer.other-mac", { mac: on }));
  const now = (v.offers as Offers | undefined) ?? (offersOf("none") as Offers);
  const caps = v.caps as Record<WorkKind, number> | undefined;
  const hostJobs = c.flags["host-jobs"];
  if (!ws[0] && hostJobs === undefined) {
    // No list: what this Mac offers now, as a list the command takes, and how to change it.
    const words = Object.entries(OFFER_KEYS).filter(([, k]) => now[k]).map(([w]) => w);
    c.io.out(say("cli.offer.now", { mac: String(v.name), list: words.join(",") || "none" }));
    if (caps) c.io.out(say("cli.host-jobs-now", { n: caps.host }));
    c.io.out(say("cli.offer.how"));
    return 0;
  }
  const o = ws[0] ? offersOf(ws[0]) : now;
  if (typeof o === "string") return c.fail(o);
  const n = typeof hostJobs === "string" && /^\d+$/.test(hostJobs) ? Number(hostJobs) : undefined;
  if (hostJobs !== undefined && (n === undefined || n < 1)) return c.fail(say("cli.host-jobs-number"));
  if (n !== undefined && !caps) return c.fail(say("cli.host-jobs-old", { mac: String(v.name) }));
  const event = { type: "set-offers", offers: o, ...(n !== undefined ? { caps: { ...caps!, host: n } } : {}) };
  const r = await withPerson(c, await c.send(event, on), event, String(v.name));
  const said = [...(ws[0] ? [say("cli.offer.set", { mac: on ?? say("cli.this-mac"), list: ws[0] })] : []), ...(n !== undefined ? [say("cli.host-jobs-now", { n })] : [])];
  return c.answer(r, said.join("\n"));
}

// OTLP export (telemetry.md §7): where this Mac sends its health and log, or off. Data leaves the Mac, so turning
// it on or to another collector asks the person in Taskbox; turning it off asks no one.
async function exportTo(c: Ctx): Promise<number> {
  const url = c.rest[0];
  if (!url) {
    const r = await c.io.call({ op: "about" });
    if (!r.ok) return c.fail(whyOf(r));
    const x = (r.about as About | undefined)?.telemetry?.export;
    c.io.out(x ? exportText(x) : say("cli.export.off"));
    c.io.out(say("cli.export.how"));
    return 0;
  }
  const endpoint = url === "off" ? undefined : url;
  const bad = endpoint && exportProblem(endpoint);
  if (bad) return c.fail(bad);
  const event = { type: "set-export", ...(endpoint ? { endpoint } : {}) };
  const r = await withPerson(c, await c.send(event), event, say("cli.this-mac"));
  return c.answer(r, endpoint ? say("cli.export.set", { url: endpoint }) : say("cli.export.stopped"));
}

async function pauseOrResume(c: Ctx): Promise<number> {
  const { v, on, mid } = await c.macOf(c.rest);
  if (c.cmd.name === "pause") return c.answer(await c.send({ type: c.flags.now ? "pause-now" : "pause" }, on), say("cli.paused", { mac: on ?? String(v.name) }));
  const generation = mid ? (v.generations as Record<string, number>)[mid] : (v.generation as number);
  if (generation === undefined) return c.fail(say("cli.not-read", { mac: on! }));
  return c.answer(await c.send({ type: "resume", generation }, on), say("cli.resumed", { mac: on ?? String(v.name) }));
}

// A command on this Mac or the Mac it names, which prints what the background process answers: the shared shape
// of check, about, report, restart, update and vm list. ask builds the request, show prints the answer.
async function onMac(c: Ctx, o: { ask: (on: string | undefined, v: Record<string, unknown>) => Record<string, unknown>; show: (r: Record<string, unknown>, on: string | undefined, v: Record<string, unknown>) => void; look?: boolean; json?: (r: Record<string, unknown>) => unknown }): Promise<number> {
  const { v, on, ws } = await c.macOf(c.rest);
  if (ws[0]) return c.noMac(ws[0]);
  if (o.look && !on) await c.look();
  const r = await c.io.call(o.ask(on, v));
  if (!r.ok) return c.fail(whyOf(r));
  if (c.flags.json && o.json) return c.io.out(JSON.stringify(o.json(r))), 0;
  o.show(r, on, v);
  return 0;
}

export const COMMANDS: Command[] = [
  {
    name: "status", args: "[MAC]", max: 1, flags: [JSON_FLAG], group: 1, help: () => say("cli.help.status"),
    async run(c) {
      await c.look();
      const first = await c.io.call({ op: "view" });
      // Stopped is a state, not a failure: status says it, and how to start it.
      if (!first.ok && first.stopped === true) return c.io.out(c.flags.json ? JSON.stringify({ ok: true, stopped: true, why: whyOf(first) }) : say("cli.status.stopped", { why: whyOf(first) })), 0;
      const v = await c.view();
      if (c.flags.json) return c.io.out(JSON.stringify(v)), 0;
      for (const l of show(v, c.now(), c.rest[0], whereOf(c.io))) c.io.out(l);
      return 0;
    },
  },
  {
    name: "watch", max: 0, flags: [JSON_FLAG], group: 1, help: () => say("cli.help.watch"),
    async run(c) {
      await c.io.stream({ op: "watch" }, (v) => c.io.out(c.flags.json ? JSON.stringify(v) : show(v, c.now(), undefined, whereOf(c.io)).join("\n")));
      return 0;
    },
  },
  {
    name: "check", args: "[MAC]", max: 1, flags: [JSON_FLAG], group: 1, help: () => say("cli.help.check"),
    run: (c) => onMac(c, {
      look: true,
      ask: (on) => ({ op: "checks", ...(on ? { on } : {}) }),
      json: (r) => r,
      show: (r) => { for (const l of checkLines(String(r.name), (r.failing as string[] | undefined) ?? [], (r.offered as OfferRow[] | undefined) ?? [], r.fileVault === true, whereOf(c.io), Array.isArray(r.stuck) ? (r.stuck as string[]) : undefined)) c.io.out(l); },
    }),
  },
  {
    name: "log", args: "[MAC]", max: 1, flags: [{ name: "since", arg: "1h" }, { name: "follow" }, JSON_FLAG], group: 1, help: () => say("cli.help.log"),
    async run(c) {
      const { on, ws } = await c.macOf(c.rest);
      if (ws[0]) return c.noMac(ws[0]);
      return log(c, on);
    },
  },
  {
    name: "report", args: "[MAC]", max: 1, flags: [JSON_FLAG], group: 1, help: () => say("cli.help.report"),
    run: (c) => onMac(c, {
      ask: (on) => ({ op: "report", by: say("cli.report.by", { version: c.io.version ?? say("cli.unknown-version") }), ...(on ? { on } : {}) }),
      json: (r) => ({ ok: true, path: r.path, text: r.text }),
      show: (r, on) => {
        c.io.out(say("cli.report.saved", { whose: on ? `${on}'s` : say("cli.this-macs"), path: String(r.path) }));
        c.io.out(say("cli.report.note"));
      },
    }),
  },
  {
    name: "restart", args: "[MAC]", max: 1, flags: [{ name: "now" }], group: 1, help: () => say("cli.help.restart"),
    run: (c) => onMac(c, {
      ask: (on) => ({ op: "restart", ...(c.flags.now ? { now: true } : {}), ...(on ? { on } : {}) }),
      show: (r, on, v) => c.io.out(sentence(say("cli.said", { mac: on ?? String(v.name), said: String(r.said) }))),
    }),
  },
  {
    name: "about", args: "[MAC]", max: 1, flags: [JSON_FLAG], group: 1, help: () => say("cli.help.about"),
    run: (c) => onMac(c, {
      ask: (on) => ({ op: "about", ...(on ? { on } : {}) }),
      json: (r) => r.about,
      show: (r) => { for (const l of (r.lines as string[] | undefined) ?? []) c.io.out(l); },
    }),
  },
  {
    name: "vm list", args: "[MAC]", max: 1, flags: [JSON_FLAG], group: 1, help: () => say("cli.help.vm-list"),
    run: (c) => onMac(c, {
      ask: (on) => ({ op: "vms", ...(on ? { on } : {}) }),
      json: (r) => r,
      show: (r) => { for (const l of vmLines(String(r.name), (r.vms as { name: string; state: string; progress?: string; for: string; since?: number }[]) ?? [])) c.io.out(l); },
    }),
  },
  {
    name: "vm stop", args: "VM [MAC]", max: 2, group: 1, help: () => say("cli.help.vm-stop"),
    async run(c) {
      const { v, on, ws } = await c.macOf(c.rest);
      if (!ws[0]) return c.fail(say("cli.vm.stop-usage"));
      const r = await c.io.call({ op: "vm-stop", vm: ws[0], ...(on ? { on } : {}) });
      return r.ok ? (c.io.out(say("cli.said", { mac: on ?? String(v.name), said: String(r.said) })), 0) : c.fail(whyOf(r));
    },
  },
  { name: "vm", hidden: true, group: 1, help: () => "", run: async (c) => c.fail(say("cli.vm.usage")) },
  {
    name: "exec", args: "[MAC]", max: 1, flags: [{ name: "timeout", arg: "10m" }, JSON_FLAG], command: true, group: 1, help: () => say("cli.help.exec"),
    async run(c) {
      const { on, ws } = await c.macOf(c.rest);
      if (ws[0]) return c.fail([say("cli.no-mac", { mac: ws[0] }), say("cli.exec.usage")].join(" "));
      return exec(c, on);
    },
  },
  {
    name: "setup", max: 0, flags: [{ name: "offer", arg: "LIST" }, { name: "yes" }, { name: "whole-mac-account", arg: "ACCOUNT" }, { name: "tailscale" }, { name: "later" }], group: 1, help: () => say("cli.help.setup"),
    run: setup,
  },
  { name: "offer", args: "[LIST]", max: 2, flags: [{ name: "host-jobs", arg: "N" }], group: 1, help: () => say("cli.help.offer"), run: offer },
  { name: "export", args: "[URL|off]", max: 1, group: 1, help: () => say("cli.help.export"), run: exportTo },
  { name: "pause", args: "[MAC]", max: 1, flags: [{ name: "now" }], group: 1, help: () => say("cli.help.pause"), run: pauseOrResume },
  { name: "resume", args: "[MAC]", max: 1, group: 1, help: () => say("cli.help.resume"), run: pauseOrResume },

  {
    name: "run", max: 0, group: 2, command: true, help: () => say("cli.help.run"),
    flags: [
      { name: "kind", arg: "linux|macos|host", required: true },
      { name: "on", arg: "MAC" }, { name: "memory", arg: "GB" }, { name: "out", arg: "DIR" }, { name: "force" }, { name: "source", arg: "DIR" },
      { name: "image", arg: "IMAGE" }, { name: "no-secrets" }, { name: "detach" }, { name: "id", arg: "ID" }, { name: "private" },
      { name: "whole-mac", hidden: true }, { name: "workspace", hidden: true },
    ],
    more: [{ usage: "taskbox run --whole-mac --on MAC", // not copy: the command's syntax
      help: () => say("cli.help.run-whole") }],
    run: runJob,
  },
  { name: "job list", args: "[MAC]", max: 1, flags: [{ name: "all" }], group: 2, help: () => say("cli.help.job-list"), run: jobList },
  { name: "job show", args: "ID [MAC]", max: 2, group: 2, help: () => say("cli.help.job-show"), run: jobShow },
  { name: "job logs", args: "ID [MAC]", max: 2, group: 2, help: () => say("cli.help.job-logs"), run: (c) => jobWith(c, "logs") },
  { name: "job wait", args: "ID [MAC]", max: 2, group: 2, help: () => say("cli.help.job-wait"), run: jobWait },
  // not copy: the command's syntax
  { name: "job outputs", args: "ID DIR [MAC]", max: 3, flags: [{ name: "force" }], group: 2, help: () => say("cli.help.job-outputs"), run: (c) => jobWith(c, "outputs") },
  { name: "job cancel", args: "ID [MAC]", max: 2, group: 2, help: () => say("cli.help.job-cancel"), run: (c) => jobWith(c, "cancel") },
  { name: "job end", args: "ID [MAC]", max: 2, group: 2, help: () => say("cli.help.job-end"), run: (c) => jobWith(c, "end") },
  { name: "job", hidden: true, group: 2, help: () => "", run: async (c) => c.fail(say("cli.job.usage")) },

  {
    name: "serve", args: "DIR|REPO@REF PORT", // not copy: the command's syntax
      max: 2, group: 3, help: () => say("cli.help.serve"),
    command: "optional", flags: [{ name: "for", arg: "1h" }, { name: "domain", arg: "HOST" }, { name: "on", arg: "MAC" }, { name: "memory", arg: "GB", hidden: true }, { name: "id", arg: "ID", hidden: true }, { name: "image", arg: "IMAGE", hidden: true }],
    run: serve,
  },
  {
    name: "services", args: "[MAC]", max: 1, group: 3, help: () => say("cli.help.services"),
    async run(c) {
      const v = await c.view();
      const list = servicesOf(v).filter((x) => !c.rest[0] || x.mac === c.rest[0]);
      if (!list.length) return c.io.out(say("cli.services.none")), 0;
      for (const { mac, s } of list) {
        const open = s.state === "starting" || s.state === "live";
        const closes = open ? `  ${say("cli.services.closes", { time: hhmm(s.until) })}${s.state === "starting" && s.reason ? `  ${s.reason}` : ""}` : s.reason ? `  ${s.reason}` : "";
        const row = `${mac.padEnd(14)} ${s.id.padEnd(16)} ${s.state.padEnd(9)} ${s.url ?? ""}${closes}`;
        c.io.out(row);
      }
      return 0;
    },
  },
  { name: "close", args: "ID", max: 1, group: 3, help: () => say("cli.help.close"), run: closeOrExtend },
  // not copy: the command's syntax
  { name: "extend", args: "ID TIME", max: 2, group: 3, help: () => say("cli.help.extend"), run: closeOrExtend },

  {
    name: "pair", args: "[MAC]", max: 1, group: 4, help: () => say("cli.help.pair"),
    async run(c) {
      if (!c.rest[0]) for (const p of ((await c.view()).pairing as { peer: string; name?: string; code: string; grants?: string }[]) ?? []) c.io.out(pairingLine(p.name ?? p.peer, p.code, p.grants));
      return pairPicked(c.io, c.now, c.rest[0]).finally(() => c.io.call({ op: "macs-closed", opener: OPENER }).catch(() => {}));
    },
  },
  {
    name: "pair cancel", args: "MAC", max: 1, group: 4, help: () => say("cli.help.pair-cancel"),
    async run(c) {
      if (!c.rest[0]) return c.fail(say("cli.pair.cancel-usage"));
      return c.answer(await c.send({ type: "cancel-pairing", peer: c.rest[0] }), say("cli.pair.cancelled", { mac: c.rest[0] }));
    },
  },
  // A person approves, and only Taskbox.app can ask them: any process can run the CLI.
  { name: "pair confirm", hidden: true, group: 4, help: () => "", run: async (c) => c.fail(say("cli.pair.confirm-person")) },
  {
    name: "unpair", args: "MAC", max: 1, group: 4, help: () => say("cli.help.unpair"),
    async run(c) {
      const mac = c.rest[0];
      if (!mac) return c.fail(say("cli.unpair.usage"));
      const { mid } = await c.macOf([mac]);
      const r = await c.send({ type: "unpair", peer: mid ?? mac });
      return r.ok ? (c.io.out(say("cli.unpair.done", { mac, ends: unpairEnds(mac) })), 0) : c.fail(whyOf(r));
    },
  },

  {
    name: "quit", here: true, flags: [{ name: "yes" }, { name: "force", hidden: true }], group: 5, help: () => say("cli.help.quit"),
    run: (c) => quit(c.io, c.flags.yes === true || c.flags.force === true),
  },
  {
    name: "start", here: true, group: 5, help: () => say("cli.help.start"),
    async run(c) {
      if ((await c.io.call({ op: "view" })).ok) return c.io.out(say("cli.start.already")), 0;
      if (!c.io.start) return c.fail(say("cli.start.cant"));
      c.io.out(say("cli.start.opening"));
      const r = await c.io.start();
      return r.ok ? (c.io.out(say("cli.start.running")), 0) : c.fail(r.why);
    },
  },
  {
    name: "update", args: "[MAC]", max: 1, group: 5, help: () => say("cli.help.update"),
    run: (c) => onMac(c, {
      ask: (on) => ({ op: "update", ...(on ? { on } : {}) }),
      show: (_, on) => c.io.out([on ? `${on}:` : "", say("cli.update.started", { on: on ? ` ${on}` : "" })].filter(Boolean).join(" ")),
    }),
  },
  {
    name: "connect", args: "github", max: 2, group: 5, help: () => say("cli.help.connect"),
    async run(c) {
      if (c.rest[0] !== "github") return c.fail(say("cli.connect.only-github"));
      if (!c.io.tty) return c.fail(say("cli.connect.needs-person"));
      const v = await c.view();
      const org = c.rest[1] ?? (v.github as Connecting | undefined)?.org ?? (await c.io.prompt(`${say("cli.connect.prompt")} `)).trim();
      if (!org) return c.fail(say("cli.connect.no-org"));
      const r = await c.send({ type: "connect-github", org });
      return r.ok ? followConnect(c) : c.fail(whyOf(r));
    },
  },
  {
    name: "tls reset", here: true, max: 0, group: 5, help: () => say("cli.help.tls-reset"),
    async run(c) {
      const r = await c.io.call({ op: "new-tls-key" });
      return r.ok ? (c.io.out(String(r.said)), 0) : c.fail(whyOf(r));
    },
  },
  { name: "tls", hidden: true, group: 5, help: () => "", run: async (c) => c.fail(say("cli.tls.usage")) },
  { name: "remove", hidden: true, group: 5, help: () => "", run: async (c) => c.fail(say("cli.remove.menu")) },
  {
    name: "version", max: 0, group: 5, help: () => say("cli.help.version"),
    run: async (c) => (c.io.out(c.io.version ?? say("cli.unknown-version")), 0),
  },
  {
    name: "help", args: "[COMMAND]", max: 2, group: 5, help: () => say("cli.help.help"),
    async run(c) {
      const one = find(c.rest);
      if (one && !one.hidden) return c.io.out(helpRows({ usage: usageOf(one), help: one.help() }).join("\n")), 0;
      return c.io.out(USAGE), 0;
    },
  },
];

// GitHub's connection as the agent has it (service.ts githubOf): the engine's rows GH1-GH6 move it, the CLI only shows it.
type Connecting = { state: string; detail?: string; org?: string };
// taskbox connect github follows the connect it started, each change as it comes: the browser's part, then GitHub
// read until it says the App is installed as it should be, for up to 10 minutes after the App is made.
async function followConnect(c: Ctx): Promise<number> {
  let code: number | undefined;
  let said = "";
  let until: number | undefined;
  const stop = (n: number, line: string) => ((code = n), c.io.out(line), false);
  await c.io.stream({ op: "watch" }, (v) => {
    if (v.ok === false) return stop(1, whyOf(v));
    const g = v.github as Connecting | undefined;
    if (!g) return;
    const detail = g.detail ?? "";
    if (g.state === "done") return stop(0, say("cli.connect.connected", { detail }));
    if (detail && detail !== said) c.io.out(say("cli.connect.said", { detail })), (said = detail);
    if (g.state === "failed") return (code = 1), false;
    if (CONNECTING.includes(g.state as NeedState)) return;
    until ??= c.now() + CONNECT_WAIT_MS;
    if (c.now() >= until) return stop(1, say("cli.connect.not-yet", { detail }));
  });
  return code ?? (c.io.out(say("cli.connect.lost")), 1);
}

// The help, from the table.
export const USAGE = usageText();

async function closeOrExtend(c: Ctx): Promise<number> {
  const cmd = c.cmd.name;
  const [id, time] = c.rest;
  if (!id || (cmd === "extend" && !time)) return c.fail(cmd === "close" ? say("cli.close.usage") : say("cli.extend.usage"));
  const forMs = cmd === "extend" ? durationOf(time!) : 0;
  if (forMs === undefined) return c.fail(say("cli.extend.bad-time", { time: time! }));
  const v = await c.view();
  const held = servicesOf(v).find((x) => x.s.id === id && (x.s.state === "starting" || x.s.state === "live"));
  if (!held) return c.fail(say("cli.service.none-open", { id }));
  const on = held.mac === v.name ? undefined : held.mac;
  if (cmd === "close") return c.answer(await c.send({ type: "close", id }, on), say("cli.close.closing", { id, mac: held.mac }));
  return c.answer(await c.send({ type: "extend", id, forMs }, on), say("cli.extend.done", { id, mac: held.mac, later: forMs >= 60_000 ? say("cli.mins", { n: Math.round(forMs / 60_000) }) : say("cli.secs", { n: forMs / 1000 }) }));
}

// taskbox quit, as the menu's Quit: with work running it says what ends and asks (--yes: don't ask), then
// waits until the background process has gone, so taskbox start can follow it.
export const QUIT_GONE_MS = 60_000;
async function quit(io: Io, yes: boolean): Promise<number> {
  let r = await io.call({ op: "quit", ...(yes ? { force: true } : {}) });
  if (!r.ok && r.stopped === true) return io.out(say("cli.quit.not-running")), 0;
  if (!r.ok && r.confirm === true) {
    io.out(whyOf(r));
    for (const e of (r.ends as string[] | undefined) ?? []) io.out(indent(say("cli.quit.end-item", { what: e })));
    if (!io.tty) return io.out(say("cli.quit.nothing-stopped")), 1;
    const a = (await io.prompt(`${say("cli.quit.prompt")} `)).trim().toLowerCase();
    if (a !== "yes" && a !== "y") return io.out(say("cli.quit.still-running")), 1;
    r = await io.call({ op: "quit", force: true });
  }
  if (!r.ok) return io.out(whyOf(r)), 1;
  if (((r.ends as string[] | undefined) ?? []).length) io.out(say("cli.quit.ending"));
  for (let waited = 0; waited < QUIT_GONE_MS; waited += 500) {
    const v = await io.call({ op: "view" });
    if (!v.ok && v.stopped === true) return io.out(say("cli.quit.gone")), 0;
    await io.sleep(500);
  }
  return io.out(say("cli.quit.stuck", { secs: QUIT_GONE_MS / 1000 })), 1;
}

// taskbox log: the last 100 lines, or those since --since; --follow then prints each new line as it comes, until
// that Mac stops answering (or Ctrl-C). As text for a person, or --json: each line as a JSON line.
async function log({ io, flags }: Ctx, on?: string): Promise<number> {
  const fail = (why: string) => (io.out(flags.json ? JSON.stringify({ ok: false, why }) : why), 1);
  const sinceMs = typeof flags.since === "string" ? durationOf(flags.since) : undefined;
  if (flags.since !== undefined && !sinceMs) return fail(say("cli.log.bad-since", { since: flags.since === true ? "" : flags.since }));
  const at = { ...(on ? { on } : {}), ...(flags.json ? { json: true } : {}) };
  const print = (r: Record<string, unknown>) => (r.tail ? io.out(String(r.tail)) : undefined);
  const r = await io.call({ op: "log", ...at, ...(sinceMs ? { sinceMs } : {}) });
  if (!r.ok) return fail(whyOf(r));
  if (!flags.json && r.cut) io.out(say("cli.log.cut", { path: LOG_PATH, on: on ? ` ${say("cli.on", { mac: on })}` : "" }));
  if (!flags.json && !r.tail && !flags.follow) io.out(sinceMs ? say("cli.log.none-since", { on: on ? ` ${say("cli.on", { mac: on })}` : "", since: String(flags.since) }) : say("cli.log.empty"));
  else print(r);
  if (!flags.follow) return 0;
  for (let end = Number(r.end); ; ) {
    if (!Number.isSafeInteger(end)) return fail(say("cli.log.cant-follow", { where: ` ${on ? say("cli.on", { mac: on }) : say("cli.here")}` }));
    const n = await io.call({ op: "log", offset: end, ...at });
    if (!n.ok) return fail(whyOf(n));
    if (n.tail) print(n);
    else await io.sleep(1_000);
    end = Number(n.end);
  }
}

// EXEC_MS: how long taskbox exec waits, approval included, before it cancels the command.
export const EXEC_MS = 10 * 60_000;
export const TIMED_OUT = 124; // as timeout(1) exits

// taskbox exec: the command as a host job with no code and no outputs, followed to its end. It exits as the
// command did; past --timeout it is cancelled there and this exits 124.
async function exec({ io, now, flags, send, command = [] }: Ctx, on?: string): Promise<number> {
  const fail = (why: string) => (io.out(flags.json ? JSON.stringify({ ok: false, why }) : why), 1);
  if (!command.length) return fail(say("cli.exec.usage"));
  const limit = flags.timeout === undefined ? EXEC_MS : typeof flags.timeout === "string" ? durationOf(flags.timeout) : undefined;
  if (!limit) return fail(say("cli.exec.bad-timeout", { timeout: flags.timeout === true ? "" : String(flags.timeout) }));
  const id = `task_${randomBytes(16).toString("hex")}`;
  const where = on ?? say("cli.this-mac");
  const item: ItemSpec = { id, kind: "host", memoryGB: 0, shape: "job" };
  const r = await send({ type: "submit", item }, on, { payload: { command, maxMinutes: limit / 60_000 } });
  if (!r.ok) return fail(say("cli.exec.not-taken", { where, why: whyOf(r) }));
  const t0 = now();
  // The command's stdout here on stdout, its stderr on stderr, and taskbox's words around it on stderr too.
  const stdout: string[] = [];
  const stderr: string[] = [];
  const notes: string[] = [];
  const err = io.err ?? io.out;
  const end = await follow(flags.json ? { ...io, out: (l) => void stdout.push(l), err: (l) => void stderr.push(l) } : io, now, id, on, { over: () => now() - t0 > limit, streams: true, note: flags.json ? (l) => void notes.push(l) : err });
  if (!end) return flags.json ? fail(notes.join("\n")) : 1;
  let code: number;
  let state = end.state;
  let reason = end.reason;
  if (end.state === "timeout") {
    const c = await send({ type: "cancel", id }, on);
    state = "cancelled";
    reason = `${say("cli.exec.ran-past", { timeout: typeof flags.timeout === "string" ? flags.timeout : "10m" })}${c.ok ? "" : say("cli.exec.cancel-failed", { why: whyOf(c) })}`;
    if (!flags.json) err(say("cli.exec.cancelled", { id, reason, cancelled: c.ok ? say("cli.exec.and-cancelled") : "" }));
    code = TIMED_OUT;
  } else code = exitOf(end);
  if (flags.json) io.out(JSON.stringify({ ok: true, mac: where, id, state, ...(reason ? { reason } : {}), exit: code, stdout: stdout.join("\n"), stderr: stderr.join("\n") }));
  return code;
}

const whyOf = (r: Record<string, unknown>): string => (typeof r.why === "string" && r.why ? r.why : say("cli.no-reason"));

// Memory a job gets when it names none: a Linux VM, a macOS VM, the box itself (no declared limit).
export const DEFAULT_MEMORY_GB: Record<WorkKind, number> = { linux: 4, macos: 8, host: 0 };

// taskbox run: the code goes first (its bytes, streamed), then the item; then it follows the log to the end,
// brings the outputs back, and exits as the job did. A job that was refused, failed or was cancelled never exits 0.
// --detach: taskbox's words go to stderr, as exec's do, and stdout is the job's id alone: id=$(taskbox run --detach ...).
async function runJob(c: Ctx): Promise<number> {
  const { now, flags, send, command = [] } = c;
  const io: Io = flags.detach ? { ...c.io, out: c.io.err ?? c.io.out } : c.io;
  const fail = (why: string) => (io.out(why), 1);
  const whole = flags["whole-mac"] === true;
  const workspace = whole || flags.workspace === true;
  const kind = (flags.kind ?? (whole ? "host" : undefined)) as WorkKind;
  if (!kinds.includes(kind)) return fail(say("cli.run.kind"));
  if (whole && kind !== "host") return fail(say("cli.run.whole-kind"));
  const memoryGB = flags.memory === undefined ? DEFAULT_MEMORY_GB[kind] : Number(flags.memory);
  if (!Number.isFinite(memoryGB) || memoryGB < 0) return fail(say("cli.run.memory"));
  if (kind !== "host" && memoryGB < VM_MEMORY_MIN_GB) return fail(say("bounds.vm-memory", { min: VM_MEMORY_MIN_GB }));
  if (!workspace && !command.length) return fail(say("cli.run.command"));
  if (whole && command.length) return fail(say("whole.no-command"));
  const image = kind === "host" ? undefined : typeof flags.image === "string" ? flags.image : DEFAULT_IMAGES[kind];
  if (image !== undefined && imageProblem(image)) return fail(say("cli.run.image", { image, why: imageProblem(image)! }));
  if (flags.out !== undefined && (typeof flags.out !== "string" || !flags.out)) return fail(say("cli.run.out"));
  if (flags.out && (workspace || flags.detach)) return fail(say("cli.run.out-detach"));
  const priv = flags.private === true;
  // A private job's id is random: a name chosen for it could say what it is about.
  if (priv && flags.id !== undefined) return fail(say("cli.run.private-id"));
  const id = typeof flags.id === "string" ? flags.id : `task_${randomBytes(16).toString("hex")}`;
  const item: ItemSpec = { id, kind, memoryGB, shape: workspace ? "workspace" : "job", ...(whole ? { wholeMac: true } : {}), ...(flags["no-secrets"] ? { noSecrets: true } : {}), ...(priv ? { private: true } : {}) };
  // No --on: here if it can start here now, else the paired Mac with the most room (place), said before the code goes.
  let on = typeof flags.on === "string" ? flags.on : undefined;
  let where = on ?? say("cli.this-mac");
  if (on === undefined) {
    const p = await io.call({ op: "place", spec: item });
    if (p.ok && typeof p.id === "string" && p.id !== (await c.view()).id) {
      on = p.id;
      where = String(p.name);
      io.out(say("cli.run.placed-on", { where, why: String(p.why) }));
    }
  }

  let source: { size: number; sha256: string; commit?: string } | undefined;
  if (typeof flags.source === "string" || !workspace) {
    const p = io.pack ? await io.pack(typeof flags.source === "string" ? flags.source : undefined) : undefined;
    if (p && "why" in p) return fail(p.why);
    if (!p) io.out(say("cli.run.no-code"));
    else {
      try {
        io.out(say("cli.run.sending", { what: p.what, where }));
        const u = await io.upload!({ op: "upload", size: p.size, sha256: p.sha256, ...(on ? { on } : {}) }, p.file);
        if (!u.ok) return fail(say("cli.run.not-reached", { where, why: whyOf(u) }));
      } finally {
        p.drop();
      }
      source = { size: p.size, sha256: p.sha256, ...(p.commit ? { commit: p.commit } : {}) };
    }
  }
  const payload = { command, ...(image ? { image } : {}), ...(source ? { source } : {}), ...(workspace ? {} : { outputs: [OUT_DIR] }) };
  const r = await send({ type: "submit", item }, on, { payload });
  if (!r.ok) return fail(whyOf(r));
  const later = on ? ` ${where}` : "";
  const placed = `${say("cli.run.placed", { id, where })}${priv ? say("cli.run.placed-private") : ""}.`;
  io.out(placed);
  if (workspace) {
    // The address taskbox reached it on: a bare name may resolve to another tailnet node.
    const at = on && typeof r.address === "string" ? r.address : undefined;
    if (whole) io.out(say("cli.run.whole-yours", { where, how: at ? say("cli.run.whole-at", { at }) : on ? say("cli.run.whole-remote") : "" }));
    io.out(say("cli.run.workspace-next", { id, later }));
    return 0;
  }
  if (flags.detach) return io.out(say("cli.run.detached", { id, later })), c.io.out(id), 0;
  const end = await follow(io, now, id, on);
  if (!end) return 1;
  if (typeof flags.out === "string" && !(await outputs(io, now, id, flags.out, on, flags.force === true))) return 1;
  return exitOf(end);
}

// Past any log's end: a log read that brings none of its text, only where the job stands and its checklist.
const END = Number.MAX_SAFE_INTEGER;

// How long, said short: "40 s", "12 min", "2 h 5 min".
export const took = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return say("cli.secs", { n: s });
  const m = Math.round(s / 60);
  return m < 60 ? say("cli.mins", { n: m }) : m % 60 ? say("cli.hours-mins", { h: Math.floor(m / 60), m: m % 60 }) : say("cli.hours", { h: Math.floor(m / 60) });
};

const MARKS = { done: "✓", failed: "✗", skipped: "-", stopped: "■", doing: "▸" } as const;
// A job's checklist, a line a step: taskbox's own setup steps, then the job's, each with how long it took.
export function checklist(p: JobProgress, now: number): string[] {
  const width = Math.max(...p.steps.map((s) => s.name.length));
  const out = p.steps.map((s) => {
    const ran = took((s.end ?? now) - s.at);
    const how = s.state === "doing" ? say("cli.so-far", { took: took(now - s.at) }) : s.state === "skipped" ? say("cli.skipped") : s.state === "stopped" ? say("cli.took-stopped", { took: ran }) : s.state === "failed" ? say("cli.took-failed", { took: ran }) : ran;
    return `${MARKS[s.state] ?? "?"} ${s.name.padEnd(width)}  ${how}`;
  });
  if (p.more) out.push(say("cli.checklist.more", { n: p.more.toLocaleString("en"), steps: p.more === 1 ? say("cli.checklist.step") : say("cli.checklist.steps") }));
  if (p.percent !== undefined) out.push(`${p.percent}%${p.text ? `, ${p.text}` : ""}`);
  return out;
}

// A paired Mac that didn't answer (unreached: nothing came back from it) is asked again, at 1, 2, 5, then every
// 15 s: its work runs on there whatever this Mac sees. Once it has been gone FOLLOW_QUIET_MS this says so, once,
// and when it answers again, that too. After FOLLOW_LOST_MS gone it gives up, saying what to do (lost: true).
export const FOLLOW_QUIET_MS = 5_000;
export const FOLLOW_LOST_MS = 15 * 60_000;
const AGAIN_MS = [1_000, 2_000, 5_000, 15_000];
async function patiently(io: Io, now: () => number, req: Record<string, unknown>, id: string, note: (l: string) => void, over?: () => boolean, sub: "logs" | "wait" = "logs"): Promise<Record<string, unknown>> {
  const on = typeof req.on === "string" ? req.on : undefined;
  let gone: number | undefined;
  let said = false;
  for (let n = 0; ; n++) {
    const asked = now();
    const r = await io.call(req);
    if (!on || r.ok || r.unreached !== true || over?.()) {
      if (said && r.ok) note(say("cli.follow.back", { on: on!, id }));
      return r;
    }
    gone ??= asked;
    if (now() - gone >= FOLLOW_LOST_MS) return { ok: false, lost: true, why: say("cli.follow.lost", { on, id, sub, time: took(now() - gone) }) };
    if (!said && now() - gone >= FOLLOW_QUIET_MS) note(say("cli.follow.reconnecting", { on, id })), (said = true);
    await io.sleep(AGAIN_MS[Math.min(n, AGAIN_MS.length - 1)]!);
  }
}

// An item's log, followed until it ends: its final state and reason, or undefined when it can't be read.
// A read that didn't reach the Mac is tried again (patiently) from the same offset, so no line comes twice.
// streams: stderr lines (marked ERR, work/folder.ts) go to io.err; note: where taskbox's own words go (NOTE).
// from: END follows where it stands and none of its log (job wait); sub: the job command that picks it up again.
async function follow(io: Io, now: () => number, id: string, on?: string, o: { over?: () => boolean; streams?: boolean; note?: (l: string) => void; from?: number; sub?: "logs" | "wait" } = {}): Promise<{ state: string; reason?: string } | undefined> {
  let offset = o.from ?? 0;
  const sub = o.sub ?? "logs";
  let said = "";
  const note = o.note ?? io.out;
  for (;;) {
    if (o.over?.()) return { state: "timeout" };
    const asked = now();
    const r = await patiently(io, now, { op: "logs", id, offset, wait: LOG_WAIT_MS, ...(o.streams ? { streams: true } : {}), ...(on ? { on } : {}) }, id, note, o.over, sub);
    if (!r.ok) {
      if (o.over?.()) return { state: "timeout" };
      note(on && r.lost !== true ? say("cli.follow.again", { why: whyOf(r), id, on, sub }) : whyOf(r));
      return undefined;
    }
    const text = String(r.text ?? "");
    if (text) for (const l of text.replace(/\n$/, "").split("\n")) l.startsWith(ERR) ? (io.err ?? io.out)(l.slice(1)) : l.startsWith(NOTE) ? note(l.slice(1)) : io.out(l);
    offset = Number(r.offset);
    const state = String(r.state);
    if (r.final === true) {
      const reason = typeof r.reason === "string" ? r.reason : undefined;
      note(say("cli.follow.ended", { id, state, reason: reason ? `: ${reasonText(reason, on ?? say("cli.this-mac"), on)}` : "" }));
      return { state, ...(reason ? { reason } : {}) };
    }
    if (state !== said && state === "waiting") note(say("cli.follow.waiting", { id }));
    said = state;
    // The agent held the read until there was something to show (LOG_WAIT_MS). One that answered sooner with
    // nothing (an older one), and any read of a paired Mac, each a signed exchange, waits out the second.
    const soon = 1_000 - (now() - asked);
    if ((!text || on) && soon > 0) await io.sleep(soon);
  }
}

// The item's out/ folder, into dir here. A private job's leave the Mac that ran it only once they are here.
// A file already in dir stops it, named, unless force.
async function outputs(io: Io, now: () => number, id: string, dir: string, on?: string, force = false): Promise<boolean> {
  const r = await patiently(io, now, { op: "outputs", id, ...(on ? { on } : {}) }, id, io.out);
  if (!r.ok) return io.out(whyOf(r)), false;
  const why = await io.unpack!(String(r.file), resolve(dir), force);
  if (why) return io.out(why), false;
  io.out(say("cli.outputs.in", { id, dir: resolve(dir) }));
  if (r.private === true) {
    const got = await io.call({ op: "outputs-got", id, ...(on ? { on } : {}) });
    if (!got.ok) io.out(say("cli.outputs.kept", { where: on ?? say("cli.this-mac-cap"), id, why: whyOf(got) }));
  }
  return true;
}

// taskbox serve: the service starts at once or says why not, then this waits for its URL to answer from
// outside and prints it, with how long it took.
async function serve({ io, now, rest, flags, fail, command = [] }: Ctx): Promise<number> {
  const [from, portText] = rest;
  if (!from || !portText) return fail(say("cli.serve.usage"));
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(say("cli.serve.bad-port", { port: portText }));
  const forMs = typeof flags.for === "string" ? durationOf(flags.for) : SERVICE_DEFAULT_MS;
  if (forMs === undefined) return fail(say("cli.serve.bad-for", { time: String(flags.for) }));
  const on = typeof flags.on === "string" ? flags.on : undefined;
  const dir = io.folder?.(from);
  const repo = dir ? undefined : repoOf(from);
  if (!dir && !repo) return fail(say("cli.serve.bad-from", { from }));
  const wide = dir ? serveFolderProblem(dir, homedir()) : undefined;
  if (wide) return fail(wide);
  if (dir && on) return fail(say("cli.serve.folder-here", { port, on }));
  const domain = typeof flags.domain === "string" ? flags.domain.toLowerCase() : undefined;
  const exit: ServiceExit = domain ? "cloudflare-named" : "cloudflare-quick";
  const token = domain ? io.env?.("TUNNEL_TOKEN") : undefined;
  if (domain && !token) return fail(say("cli.serve.no-token", { domain, port }));
  const memoryGB = flags.memory === undefined ? 2 : Number(flags.memory);
  if (!(memoryGB > 0)) return fail(say("cli.serve.memory"));
  const id = typeof flags.id === "string" ? flags.id : `svc-${randomBytes(3).toString("hex")}`;
  const service: ServiceSpec = { id, port, memoryGB, forMs, exit, ...(domain ? { domain, token: true } : {}) };
  const payload = { image: typeof flags.image === "string" ? flags.image : DEFAULT_IMAGES.linux, ...(dir ? { source: { dir } } : { source: repo }), ...(command.length ? { command } : {}) };
  const t0 = now();
  const r = await io.call({ op: "command", event: { type: "serve", service }, payload, ...(on ? { on } : {}), ...(token ? { token } : {}) });
  if (!r.ok) return fail(whyOf(r));
  const where = on ?? say("cli.this-mac");
  io.out(say("cli.serve.starting", { id, where }));
  if (domain) io.out(indent(say("cli.serve.token-note", { domain })));
  // While its image downloads it says how far, and the wait counts from the last word it gave.
  let said = "";
  let heard = t0;
  for (;;) {
    await io.sleep(on ? 2_000 : 1_000);
    const v = await io.call(on ? { op: "read", peer: on } : { op: "view" });
    const s = servicesOf(v).find((x) => x.s.id === id && x.mac === (on ?? v.name))?.s;
    if (s?.state === "starting" && s.reason && s.reason !== said) {
      said = s.reason;
      heard = now();
      io.out(indent(said));
    }
    if (s?.state === "live") {
      io.out(s.url!);
      io.out(indent(say("cli.serve.live", { secs: ((now() - t0) / 1000).toFixed(1), where, time: hhmm(s.until), id })));
      return 0;
    }
    if (s && s.state !== "starting") return fail(say("cli.serve.not-live", { id, why: s.reason ?? s.state }));
    if (now() - heard > 6 * 60_000) return fail(say("cli.serve.silent", { id }));
  }
}

// taskbox pair [MAC]: the tailnet's Macs from Tailscale, then the one named or picked. Without Tailscale's
// list a typed name is still tried as it is, and so is a typed address that isn't in it (the direct path).
// This taskbox pair, as one opener of Add a Mac's search (service.ts): its ending stops nobody else's.
const OPENER = `cli-${process.pid}`;

async function pairPicked(io: Io, now: () => number, typed?: string, told = false): Promise<number> {
  const fail = (why: string) => (io.out(why), 1);
  let r = await io.call({ op: "macs", opener: OPENER });
  // Nobody nearby yet: Bonjour starts with that read (bonjour.ts), so it is read once more, a moment later.
  if (!typed && r.ok === true && r.local === true && Array.isArray(r.macs) && !r.macs.length) {
    await io.sleep(BONJOUR_SETTLE_MS);
    r = await io.call({ op: "macs", opener: OPENER });
  }
  const list = r as unknown as MacList;
  // Why macOS will ask for Local Network access, once, before a dial on the direct path can bring it up (lan.ts).
  const lan = typeof list.lan === "string" && !told ? list.lan : undefined;
  const macs: MacRow[] = list.ok && Array.isArray(list.macs) ? list.macs : [];
  const width = Math.max(12, ...macs.map((m) => m.name.length)) + 2;
  // Found nearby (Bonjour): said so, each with its address, and the empty list says to open Add a Mac there.
  const local = list.ok && list.local === true;
  const empty = local ? say("app.add.empty-nearby") : EMPTY_HINT;
  const listing = () => (macs.length ? macs.map((m, i) => `  ${String(i + 1).padStart(2)}  ${rowLine(m, now(), width, local)}${m.why && !m.paired ? `  (${m.why})` : ""}`) : [`  ${empty}`]);
  const available = () => macs.filter((m) => !m.why).map((m) => m.name);
  if (typed) {
    if (!list.ok) return pairWhenReady(io, typed, typed, lan);
    const p = pick(macs, typed);
    if (!p && (!macs.length || isAddress(typed))) return pairWhenReady(io, typed.trim(), typed.trim(), lan);
    if (!p) {
      const a = available();
      return fail(say(local ? "cli.pair.no-mac-nearby" : "cli.pair.no-mac", { mac: typed, then: a.length ? say("cli.pair.available", { list: a.join(", ") }) : empty }));
    }
    if ("why" in p) return fail(say("cli.pair.why", { why: p.why }));
    return pairWhenReady(io, p.mac.address!, p.mac.name, lan);
  }
  if (!list.ok) return fail(say("cli.pair.list-failed", { why: whyOf(r) }));
  io.out(say(local ? "cli.pair.listing-nearby" : "cli.pair.listing"));
  for (const l of listing()) io.out(l);
  if (list.here) io.out(indent(say("app.add.here", { address: list.here })));
  if (lan && list.local) io.out(indent(lan));
  if (!available().length) return macs.length ? fail(say("cli.pair.none-now")) : 1;
  if (!io.tty) return fail(say("cli.pair.name-one"));
  const a = (await io.prompt(`${say("cli.pair.which")} `)).trim();
  if (!a) return 0;
  const n = Number(a);
  const chosen = Number.isInteger(n) && n >= 1 && n <= macs.length ? macs[n - 1]! : undefined;
  return pairPicked(io, now, chosen?.name ?? a, told || (lan !== undefined && list.local === true));
}

// Waits for the Mac at host to answer and finish its setup, showing where it is, then pairs.
async function pairWhenReady(io: Io, host: string, name = host, lan?: string): Promise<number> {
  let last = "";
  // On the direct path: an address on it, or a name on this network (.local); never a tailnet one.
  const h0 = host.replace(/:\d+$/, "");
  if (lan && (isDirectAddress(h0) || /\.local\.?$/i.test(h0))) io.out(indent(lan));
  for (;;) {
    const r = await io.call({ op: "hello", address: host });
    const h = r.hello as { name?: string; install?: string; setup?: { n: number; of: number; waiting?: string } } | undefined;
    if (h?.install === "installed") return pair(io, host);
    // Local Network refused: what to do, once; the loop goes on, so turning it on is enough.
    const now = r.code === "local-network" ? whyOf(r) : !r.ok ? say("cli.pair.not-answering") : h?.install === "setting-up" ? say("cli.pair.setting-up", { n: h.setup?.n ?? 0, of: h.setup?.of ?? 0, waiting: h.setup?.waiting ? say("cli.pair.waiting-for", { what: h.setup.waiting }) : "" }) : say("cli.pair.not-set-up");
    if (now !== last) io.out(indent(say("cli.pair.state", { name: h?.name ?? name, state: now }))), (last = now);
    await io.sleep(5_000);
  }
}

async function pair(io: Io, host: string): Promise<number> {
  const r = await io.call({ op: "pair", address: host });
  if (!r.ok) return io.out(whyOf(r)), 1;
  io.out(pairingLine(String(r.name ?? r.peer), String(r.code), typeof r.grants === "string" ? r.grants : undefined));
  return 0;
}
