// taskbox's CLI on the new engine: a thin client. Each command sends one request to this Mac's background
// process over the local socket and prints what the engine shows (view and status). It keeps no state and
// never uses sudo. A command names another Mac as its last word: taskbox pause taskbox-1.
import { type Headline, type ItemSpec, type JobProgress, OFFER_NAMES, progressText, OFFER_WORDS, type OfferRow, type Offers, SERVICE_DEFAULT_MS, type ServiceExit, type ServiceSpec, spaced, type StatusAnswer, unpairEnds, type View, type WorkKind } from "../engine/index.ts";
import { randomBytes } from "node:crypto";
import { DEFAULT_IMAGES, imageProblem, OUT_DIR } from "./work/order.ts";
import { resolve } from "node:path";
import type { Packed } from "./source.ts";
import { BUG, LOG_PATH } from "./report.ts";
import { ERR, NOTE } from "./work/folder.ts";
import { checkLines, commandFor, hhmm, vmLines } from "./diagnose.ts";
import { EMPTY_HINT, type MacList, type MacRow, pick, rowLine } from "./macs.ts";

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
  // taskbox start: opens Taskbox, which starts the background process, and waits for it to answer.
  start?(): Promise<{ ok: true } | { ok: false; why: string }>;
  connectGithub?(org: string, mac: string): Promise<boolean>; // runs here: the person's browser makes the App
  connectedOrg?(): string | undefined; // the org this Mac's GitHub App is for, if one was made
  version?: string;
  // A job's code: the folder named, or the repo the CLI runs in at HEAD (undefined: in no repo). source.ts.
  pack?(dir?: string): Promise<Packed | { why: string } | undefined>;
  // A request with a file's bytes after it, as a stream; the agent's answer.
  upload?(req: Record<string, unknown>, file: string): Promise<Record<string, unknown>>;
  // Outputs (an archive of out/) into a folder here; or why not.
  unpack?(archive: string, dir: string): Promise<string | undefined>;
}

// What every command that needs the background process says while it's stopped (quit, or not started yet).
export const NOT_RUNNING = "taskbox isn't running on this Mac. Open Taskbox to start it, or run taskbox start.";

// The Ask first setting's words, the same in Taskbox's setup and menu (SetupView.swift, MenuContent.swift).
export const ASK_HELP = "a person here approves host and whole-Mac work from other Macs; without it, pairing is the consent";

export const USAGE = `taskbox: share this Mac's compute with your other Macs. A command acts on this Mac, or on
the Mac named as its last word.

  taskbox status [MAC] [--json]          what each Mac is doing
  taskbox watch --json                   the same, a line each time it changes
  taskbox check [MAC] [--json]           what needs fixing, and how
  taskbox log [MAC] [--since 1h] [--follow] [--json]
                                         taskbox's own log: its last 100 lines, or those in the last
                                         --since (90s, 30m, 2h); --follow prints each new line as it comes
  taskbox report [MAC] [--json]          about, check, vm list, the log's last lines and the versions, in
                                         one file here to attach to a bug report; keys and tokens cut out,
                                         sent nowhere
  taskbox restart [MAC] [--now]          restart taskbox there once no work runs; --now at once, ending
                                         what runs
  taskbox about [MAC] [--json]           which taskbox runs there, since when and why, and the Mac under it
  taskbox vm list [MAC] [--json]         taskbox's VMs there, clones in progress included, and what each is for
  taskbox vm stop VM [MAC]               stop and delete one (a job's VM: the job is cancelled)
  taskbox exec [MAC] [--timeout 10m] [--json] -- COMMAND...
                                         one command on that Mac as its taskbox account, no code sent: its
                                         stdout and stderr here, and its exit status. It's host work: that Mac must offer
                                         it, and with Ask first a person there approves it. Diagnosing a Mac:
                                         docs/diagnose.md
  taskbox setup [--offer LIST] [--yes] [--later]
                                         set this Mac up; LIST: vm,host,github,no-secrets,ask,private or none.
                                         --later: finish without Tailscale, and set it up before pairing
  taskbox offer [LIST]                   what this Mac offers, or change it; no-secrets: it never takes secrets;
                                         ask: ${ASK_HELP.replace("; ", ";\n                                         ")};
                                         private: every job it takes is private (as run --private)
  taskbox pause [--now] [MAC]            stop starting work (--now also cancels what runs)
  taskbox resume [MAC]

  taskbox run --kind linux|macos|host [--on MAC] [--memory GB] [--out DIR] -- COMMAND...
                                         sends the git repo you're in at HEAD (or --source DIR), runs COMMAND
                                         in it, shows its log and exits with its exit status. What the job
                                         leaves in out/ comes back into DIR. --memory defaults to 4 (macOS 8);
                                         --image IMAGE (a registry reference) replaces the kind's default;
                                         --no-secrets: it never gets secrets; --detach: place it and return;
                                         --id ID names it.
                                         --private: only this Mac sees its steps, log and outputs (deleted
                                         once fetched, or 24 h after it ends); every Mac still sees that
                                         it runs, its size and who sent it. Not a sandbox: the box's own
                                         person could still look at its files while it runs.
  taskbox run --whole-mac --on MAC [-- COMMAND...]
                                         hold a whole Mac for GPU- or memory-heavy apps, as its logged-in
                                         user
  taskbox job list [--all] [MAC]         open jobs and the last day's; --all: every job it still holds
  taskbox job show|logs ID [MAC]         one job; logs follows it until it ends
  taskbox job outputs ID DIR [MAC]       what it left in out/, into DIR
  taskbox job cancel ID [MAC]            stop a job; taskbox job end ID [MAC] ends a workspace

  taskbox serve DIR|REPO@REF PORT [--for 1h] [--domain HOST] [--on MAC] [-- COMMAND...]
                                         a public URL for a server in its own Linux VM, closed --for after it goes live
                                         (1 min to 24 h). Default: a Cloudflare quick tunnel, no account;
                                         --domain HOST uses your own tunnel, its token in TUNNEL_TOKEN:
                                         a tunnel for this alone, its token rotated once the service closes.
                                         With no COMMAND, the files are served as they are.
  taskbox services                       every Mac's services and their URLs
  taskbox close ID / taskbox extend ID TIME   close a service, or give it more time, from any Mac

  taskbox pair [MAC]                     pair with another Mac on this tailnet, by its tailnet name, once
                                         its setup is done (both show the same code). With no MAC: pick one
  taskbox pair cancel MAC
  taskbox unpair MAC                     stop trusting a Mac (also one whose key changed)
  Approving or denying work or a pairing is in Taskbox, with Touch ID or this Mac's password.

  taskbox quit [--yes]                   stop taskbox on this Mac (the menu's Quit): running work here ends,
                                         after a confirmation (--yes skips it); it stays stopped until you
                                         open Taskbox, run taskbox start, or log in again
  taskbox start                          start it again
  taskbox update [MAC] [--check] [--from DIR]
                                         install the newest release once no work runs, here or on a paired
                                         Mac (DIR: a downloaded release, on this Mac)
  taskbox rollback                       go back to the version kept from the last update
  taskbox connect github                 connect GitHub for GitHub jobs: asks for the organisation, then
                                         GitHub makes and installs this Mac's App in the browser; run
                                         again, it reads GitHub again and opens what needs fixing
  taskbox version                        (or taskbox --version)`;

type Args = { words: string[]; flags: Record<string, string | true> };
const VALUE_FLAGS = new Set(["offer", "kind", "memory", "id", "on", "image", "for", "domain", "from", "source", "out", "timeout", "since"]);
export function parse(argv: string[]): Args {
  const words: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      flags["--"] = JSON.stringify(argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      flags[k] = v ?? (VALUE_FLAGS.has(k) ? (argv[++i] ?? "") : true);
    } else words.push(a);
  }
  return { words, flags };
}

export function offersOf(list: string): Offers | string {
  const o: Offers = { vm: false, host: false, github: false, noSecrets: false, ask: false };
  if (list === "none") return o;
  for (const w of list.split(",").map((x) => x.trim())) {
    if (w === "vm") o.vm = true;
    else if (w === "host") o.host = true;
    else if (w === "github") o.github = true;
    else if (w === "no-secrets") o.noSecrets = true;
    else if (w === "ask") o.ask = true;
    else if (w === "private") o.private = true;
    else return `"${w}" isn't something a Mac offers: vm, host, github, no-secrets, ask, private or none`;
  }
  return o;
}

const ago = (now: number, t: number) => `${Math.max(0, Math.round((now - t) / 1000))} s ago`;
export function line(name: string, h: Headline | undefined, now: number, width = 14): string {
  if (!h) return `${name.padEnd(width)} not paired`;
  const tail = [h.detail, h.since ? `since ${hhmm(h.since)}` : "", h.grey && h.asOf ? `as of ${ago(now, h.asOf)}` : ""].filter(Boolean).join(", ");
  return `${name.padEnd(width)} ${h.word}${tail ? `: ${tail}` : ""}${h.action ? `  [${h.action}]` : ""}`;
}

// A service this Mac offers, in its state: "  GitHub jobs: Waiting for setup, GitHub isn't connected yet  [taskbox connect github]".
export const offeredLine = (r: View["offered"][number]) => `  ${r.name}: ${[r.word, r.detail, r.checked !== undefined ? `checked ${hhmm(r.checked)}` : ""].filter(Boolean).join(", ")}${r.action ? `  [${commandFor(r.action)}]` : ""}`;

export function show(v: Record<string, unknown>, now: number, only?: string): string[] {
  const view = v.view as View;
  const name = v.name as string;
  const out: string[] = [];
  if (view.banner) out.push(view.banner);
  const width = Math.max(name.length, ...view.peers.map((p) => p.name.length)) + 2;
  if (!only || only === name) out.push(line(name, view.self, now, width), ...(view.offered ?? []).map(offeredLine));
  for (const p of view.peers) if (!only || only === p.name) out.push(line(p.name, p.headline, now, width), ...(p.offers ? [`  ${p.offers}`] : []));
  for (const s of (v.steps as { step: string; state: string; detail?: string }[] | undefined) ?? []) out.push(`  ${s.state === "done" ? "done" : s.state.padEnd(14)} ${s.step}${s.detail ? `: ${s.detail}` : ""}`);
  for (const p of (v.pairing as { peer: string; code: string; grants?: string }[]) ?? []) out.push(pairingLine(p.peer, p.code, p.grants));
  for (const n of view.needsYou) if (!only || only === n.mac) out.push(`Needs you on ${n.mac}: ${n.text}${n.action ? ` [${commandFor(n.action)}]` : ""}`);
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
  ...Object.entries((v.peerServices as Record<string, ServiceRow[]> | undefined) ?? {}).flatMap(([mac, list]) => list.map((s) => ({ mac, s }))),
];

// One code, the same on both Macs: the person compares them, and approves in Taskbox on each, which asks for
// Touch ID or the password (the CLI can't). grants: what pairing lets peer do here (pairingGrant), as Taskbox says.
export const pairingLine = (peer: string, code: string, grants?: string) =>
  `Pairing with ${peer} · Code ${spaced(code)} · Taskbox shows this code on both Macs. If they match, approve in Taskbox on each (Touch ID or the Mac's password); if not, deny.${grants ? `\n  ${grants}` : ""}`;

class Stop extends Error {}

// When the background process answering isn't this version: after an install, it restarts once no work runs.
export const agentSkew = (r: Record<string, unknown>, mine: string, who: string): string => {
  const was = typeof r.agent === "string" ? `still ${r.agent}` : "an older version";
  return r.restartDue === mine
    ? `taskbox's background process is ${was}: it restarts on ${mine} when the running work ends.`
    : `taskbox's background process is ${was}, but ${who} is ${mine}. Taskbox restarts it on ${mine} once no work runs: open Taskbox if it isn't open.`;
};

export async function main(argv: string[], io: Io, now: () => number): Promise<number> {
  // Said once, the first time an answer comes from another version (not in --json, whose lines are JSON only).
  const mine = io.version;
  if (mine && !argv.includes("--json")) {
    let said = false;
    const check = (r: Record<string, unknown>) => {
      if (said || (r.ok !== true && !("agent" in r)) || r.agent === mine) return;
      said = true;
      io.out(agentSkew(r, mine, "this CLI"));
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

async function run(argv: string[], io: Io, now: () => number): Promise<number> {
  const { words, flags } = parse(argv);
  const [cmd, ...rest] = words;
  const fail = (why: string) => (io.out(why), 1);
  const answer = (r: Record<string, unknown>, what: string): number => (r.ok ? (io.out(what), 0) : fail(whyOf(r)));
  // The person looks: GitHub is read again in the background; what shows now is the last read, with its time
  // (an agent too old for it says no; that's fine).
  const look = () => io.call({ op: "recheck" }).catch(() => undefined);
  const view = async () => {
    const v = await io.call({ op: "view" });
    if (!v.ok) throw new Stop(whyOf(v));
    return v;
  };
  // The Mac a command acts on: its last word, when that is a Mac this one knows.
  const macOf = async (ws: string[]) => {
    const v = await view();
    const names = [v.name as string, ...(v.view as View).peers.map((p) => p.name)];
    const last = ws[ws.length - 1];
    return { v, on: last && names.includes(last) ? last : undefined, ws: last && names.includes(last) ? ws.slice(0, -1) : ws };
  };
  const send = async (event: Record<string, unknown>, on?: string, extra: Record<string, unknown> = {}) => io.call({ op: "command", event, ...(on ? { on } : {}), ...extra });

  if (cmd === undefined && flags.version === true) return io.out(io.version ?? "unknown"), 0;
  switch (cmd) {
    case undefined:
    case "help":
      io.out(USAGE);
      return 0;
    case "status": {
      await look();
      const first = await io.call({ op: "view" });
      // Stopped is a state, not a failure: status says it, and how to start it.
      if (!first.ok && first.stopped === true) return io.out(flags.json ? JSON.stringify({ ok: true, stopped: true, why: whyOf(first) }) : `This Mac: Stopped. ${whyOf(first)}`), 0;
      const v = await view();
      if (flags.json) return io.out(JSON.stringify(v)), 0;
      for (const l of show(v, now(), rest[0])) io.out(l);
      return 0;
    }
    case "watch":
      await io.stream({ op: "watch" }, (v) => io.out(flags.json ? JSON.stringify(v) : show(v, now()).join("\n")));
      return 0;
    case "setup": {
      let offers: Offers | string | undefined = typeof flags.offer === "string" ? offersOf(flags.offer) : undefined;
      if (typeof offers === "string") return fail(offers);
      let account = flags.yes === true;
      let tailscale: "install" | "later" | undefined = flags.later === true ? "later" : undefined;
      for (;;) {
        const r = await io.call({ op: "setup", ...(offers ? { offers } : {}), ...(account ? { account } : {}), ...(tailscale ? { tailscale } : {}) });
        if (tailscale === "install") tailscale = undefined;
        if (!r.ok) return fail(whyOf(r));
        for (const s of r.steps as { step: string; state: string; detail?: string }[]) io.out(`  ${s.state.padEnd(14)} ${s.step}${s.detail ? `: ${s.detail}` : ""}`);
        if (r.installed) {
          io.out("taskbox is set up on this Mac.");
          for (const o of (r.offered as OfferRow[] | undefined) ?? []) io.out(offeredLine({ ...o, name: OFFER_NAMES[o.type], word: OFFER_WORDS[o.state] }));
          return 0;
        }
        const ask = r.ask as { account?: string; offers?: boolean; tailscale?: boolean } | undefined;
        if (!ask) return io.out("Setup is waiting for the step above and goes on by itself once it's met; taskbox status shows it."), 0;
        if (ask.tailscale) {
          if (!io.tty) return io.out("Setup waits for Tailscale (above) and ticks it off by itself; taskbox status shows it. Or: taskbox setup --later"), 0;
          const t = (await io.prompt("Press Return once Tailscale is up, type again to open its installer again, or later to set it up before pairing: ")).trim().toLowerCase();
          tailscale = t === "later" ? "later" : t === "again" ? "install" : undefined;
          continue;
        }
        if (!io.tty) return fail(`Setup needs answers: taskbox setup --offer LIST${ask.account ? " --yes" : ""}`);
        if (ask.offers && !offers) {
          io.out(`ask: ${ASK_HELP}`);
          offers = offersOf((await io.prompt("What does this Mac offer? vm, host, github, no-secrets, ask, or none: ")).trim() || "none");
          if (typeof offers === "string") return fail(offers);
        }
        if (ask.account && !account) {
          const yes = (await io.prompt(`taskbox will run work as ${ask.account}. Other Macs will run host work in this account's files. Use this account? (yes/no) `)).trim().toLowerCase();
          if (yes !== "yes" && yes !== "y") return fail(`Log in as the account taskbox should use, and run taskbox setup there.`);
          account = true;
        }
      }
    }
    case "offer": {
      const { v, on, ws } = await macOf(rest);
      if (on && on !== v.name) return fail(`To change what ${on} offers, use the taskbox menu on ${on}.`);
      if (!ws[0]) {
        // No list: what this Mac offers now, as a list the command takes, and how to change it.
        const now = (v.offers as Offers | undefined) ?? (offersOf("none") as Offers);
        const words = (["vm", "host", "github", "noSecrets", "ask", "private"] as const).filter((k) => now[k]).map((k) => (k === "noSecrets" ? "no-secrets" : k));
        io.out(`${v.name} offers ${words.join(",") || "none"}`);
        io.out("To change it: taskbox offer LIST, where LIST is vm, host, github, no-secrets, ask and private, comma-separated, or none");
        return 0;
      }
      const o = offersOf(ws[0]);
      if (typeof o === "string") return fail(o);
      return answer(await send({ type: "set-offers", offers: o }, on), `${on ?? "this Mac"} now offers ${ws[0]}`);
    }
    case "pause":
    case "resume": {
      const { v, on } = await macOf(rest);
      if (cmd === "pause") return answer(await send({ type: flags.now ? "pause-now" : "pause" }, on), `Paused ${on ?? v.name}`);
      const generation = on ? (v.generations as Record<string, number>)[on] : (v.generation as number);
      if (generation === undefined) return fail(`taskbox hasn't read ${on} yet: try again in 15 s`);
      return answer(await send({ type: "resume", generation }, on), `Resumed ${on ?? v.name}`);
    }
    case "run":
      return runJob(io, flags, send);
    case "check": {
      const { on } = await macOf(rest);
      if (!on) await look();
      const r = await io.call({ op: "checks", ...(on ? { on } : {}) });
      if (!r.ok) return fail(whyOf(r));
      if (flags.json) return io.out(JSON.stringify(r)), 0;
      for (const l of checkLines(String(r.name), (r.failing as string[] | undefined) ?? [], (r.offered as OfferRow[] | undefined) ?? [])) io.out(l);
      return 0;
    }
    case "log": {
      const { on, ws } = await macOf(rest);
      if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with.`);
      return log(io, flags, on);
    }
    case "restart": {
      const { v, on, ws } = await macOf(rest);
      if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with.`);
      const r = await io.call({ op: "restart", ...(flags.now ? { now: true } : {}), ...(on ? { on } : {}) });
      return r.ok ? (io.out(`${on ?? v.name}: ${r.said}.`), 0) : fail(whyOf(r));
    }
    case "report": {
      const { on, ws } = await macOf(rest);
      if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with.`);
      const r = await io.call({ op: "report", by: `the CLI, taskbox ${io.version ?? "unknown"}`, ...(on ? { on } : {}) });
      if (!r.ok) return fail(whyOf(r));
      if (flags.json) return io.out(JSON.stringify({ ok: true, path: r.path, text: r.text })), 0;
      io.out(`Saved ${on ? `${on}'s` : "this Mac's"} report: ${r.path}`);
      io.out("Keys and tokens are cut out of it, and it went nowhere: read it, then attach it to your bug report.");
      return 0;
    }
    case "about": {
      const { on, ws } = await macOf(rest);
      if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with.`);
      const r = await io.call({ op: "about", ...(on ? { on } : {}) });
      if (!r.ok) return fail(whyOf(r));
      if (flags.json) return io.out(JSON.stringify(r.about)), 0;
      for (const l of (r.lines as string[] | undefined) ?? []) io.out(l);
      return 0;
    }
    case "vm": {
      const [sub, ...more] = rest;
      const { v, on, ws } = await macOf(more);
      if (sub === "list") {
        if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with.`);
        const r = await io.call({ op: "vms", ...(on ? { on } : {}) });
        if (!r.ok) return fail(whyOf(r));
        if (flags.json) return io.out(JSON.stringify(r)), 0;
        for (const l of vmLines(String(r.name), (r.vms as { name: string; state: string; progress?: string; for: string; since?: number }[]) ?? [])) io.out(l);
        return 0;
      }
      if (sub === "stop") {
        if (!ws[0]) return fail("taskbox vm stop VM [MAC]: taskbox vm list names them");
        const r = await io.call({ op: "vm-stop", vm: ws[0], ...(on ? { on } : {}) });
        return r.ok ? (io.out(`${on ?? v.name}: ${r.said}`), 0) : fail(whyOf(r));
      }
      return fail("taskbox vm list [MAC], or taskbox vm stop VM [MAC]");
    }
    case "exec": {
      const { on, ws } = await macOf(rest);
      if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with. taskbox exec [MAC] -- COMMAND...`);
      return exec(io, now, flags, send, on);
    }
    case "job": {
      const [sub, ...more] = rest;
      const { v, on, ws } = await macOf(more);
      type Row = { id: string; state: string; kind: string; from: string; reason?: string; step?: string; n?: number; percent?: number; text?: string; private?: boolean };
      const items: Row[] = on ? ((v.peerItems as Record<string, Row[]>)[on] ?? []) : (v.items as Row[]);
      const said = (i: Row) => progressText(i) ?? i.reason;
      const row = (i: Row) => `${i.id.padEnd(20)} ${i.state.padEnd(10)} ${i.kind.padEnd(6)} from ${i.from}${i.private ? " (private)" : ""}${said(i) ? `: ${said(i)}` : ""}`;
      // Jobs that finished more than a day ago aren't in status: the items op reads them, a page at a time.
      const older = async (q: Record<string, unknown>): Promise<{ ok: true; items: Row[]; next?: unknown } | { ok: false; why: string }> => {
        const r = await io.call({ op: "items", ...q, ...(on ? { on } : {}) });
        return r.ok ? { ok: true, items: Array.isArray(r.items) ? (r.items as Row[]) : [], ...(r.next ? { next: r.next } : {}) } : { ok: false, why: whyOf(r) };
      };
      if (sub === "list") {
        if (flags.all) {
          let n = 0;
          for (let before: unknown; ; ) {
            const r = await older(before ? { before } : {});
            if (!r.ok) return fail(r.why);
            for (const i of r.items) io.out(row(i)), n++;
            if (!r.next) break;
            before = r.next;
          }
          if (!n) io.out(`Nothing on ${on ?? v.name}.`);
          return 0;
        }
        if (!items.length) io.out(`Nothing on ${on ?? v.name}.`);
        for (const i of items) io.out(row(i));
        const left = Number((on ? (v.peerOlder as Record<string, number> | undefined)?.[on] : v.older) ?? 0);
        if (left) io.out(`${left} finished more than a day ago: taskbox job list --all${on ? ` ${on}` : ""} lists them.`);
        return 0;
      }
      const id = ws[0];
      if (!id) return fail(`taskbox job ${sub ?? "show"} ID`);
      if (sub === "show") {
        let i = items.find((x) => x.id === id);
        if (!i) {
          const r = await older({ id });
          if (!r.ok) return fail(r.why);
          i = r.items.find((x) => x.id === id);
        }
        if (!i) return fail(`No ${id} on ${on ?? v.name}: taskbox job list --all${on ? ` ${on}` : ""} lists every job it holds.`);
        // The checklist comes with its log, which only the Mac that sent it and the box may read. END: none of
        // the log's text, only where it stands.
        const r = await io.call({ op: "logs", id, offset: END, ...(on ? { on } : {}) });
        const p = r.ok && r.progress && typeof r.progress === "object" ? (r.progress as JobProgress) : undefined;
        const first = p?.steps[0]?.at;
        io.out(`${id} on ${on ?? v.name}: ${i.state}${first && !["done", "failed", "cancelled", "denied"].includes(i.state) ? ` for ${took(now() - first)}` : ""}, ${i.kind}, from ${i.from}${i.private ? " (private)" : ""}${said(i) ? `: ${said(i)}` : ""}`);
        // Private, and this isn't the Mac that sent it: the box says why there's no checklist.
        if (!r.ok && i.private) io.out(`  ${whyOf(r)}`);
        if (!p?.steps.length) return 0;
        for (const l of checklist(p, now())) io.out(`  ${l}`);
        io.out(`  The steps are what the job reports. taskbox job logs ${id}${on ? ` ${on}` : ""} ${r.final === true ? "prints" : "follows"} its log.`);
        return 0;
      }
      if (sub === "logs") return (await follow(io, id, on)) ? 0 : 1;
      if (sub === "outputs") {
        if (!ws[1]) return fail(`taskbox job outputs ${id} DIR${on ? ` ${on}` : ""}: the folder its outputs go into`);
        return (await outputs(io, id, ws[1], on)) ? 0 : 1;
      }
      if (sub === "cancel" || sub === "end") return answer(await send({ type: sub, id }, on), `${sub === "end" ? "Ending" : "Cancelling"} ${id}`);
      return fail("taskbox job list, show, logs, outputs, cancel or end");
    }
    case "serve":
      return serve(io, now, rest, flags);
    case "services": {
      const v = await view();
      const list = servicesOf(v).filter((x) => !rest[0] || x.mac === rest[0]);
      if (!list.length) return io.out("No services."), 0;
      for (const { mac, s } of list) {
        const open = s.state === "starting" || s.state === "live";
        io.out(`${mac.padEnd(14)} ${s.id.padEnd(16)} ${s.state.padEnd(9)} ${s.url ?? ""}${open ? `  closes ${hhmm(s.until)}${s.state === "starting" && s.reason ? `  ${s.reason}` : ""}` : s.reason ? `  ${s.reason}` : ""}`);
      }
      return 0;
    }
    case "close":
    case "extend": {
      const [id, time] = rest;
      if (!id || (cmd === "extend" && !time)) return fail(cmd === "close" ? "taskbox close ID" : "taskbox extend ID TIME, such as 30m or 2h");
      const forMs = cmd === "extend" ? durationOf(time!) : 0;
      if (forMs === undefined) return fail(`${time} isn't a time: use 90s, 30m or 2h`);
      const v = await view();
      const held = servicesOf(v).find((x) => x.s.id === id && (x.s.state === "starting" || x.s.state === "live"));
      if (!held) return fail(`No open service ${id} on this Mac or a paired one. taskbox services lists them.`);
      const on = held.mac === v.name ? undefined : held.mac;
      if (cmd === "close") return answer(await send({ type: "close", id }, on), `Closing ${id} on ${held.mac}`);
      return answer(await send({ type: "extend", id, forMs }, on), `${id} on ${held.mac} now closes ${forMs >= 60_000 ? `${Math.round(forMs / 60_000)} min` : `${forMs / 1000} s`} later`);
    }
    case "approve":
    case "deny": {
      const { ws } = await macOf(rest);
      // Only a person approves, and only Taskbox.app can ask them: any process can run the CLI.
      return fail(`The CLI can't ${cmd}: it needs a person. Open Taskbox's menu in the menu bar and choose ${cmd === "approve" ? "Approve" : "Deny"}${ws[0] ? ` under ${ws[0]}` : ""}, in "Needs you", then use Touch ID or the Mac's password.`);
    }
    case "pair": {
      if (rest[0] === "confirm") {
        // A person approves, and only Taskbox.app can ask them: any process can run the CLI.
        return fail("Approving a pairing needs a person: Taskbox shows the pairing on this Mac. Check its code matches the other Mac's, then choose Approve and use Touch ID or the Mac's password.");
      }
      if (rest[0] === "cancel") {
        if (!rest[1]) return fail("taskbox pair cancel MAC");
        return answer(await send({ type: "cancel-pairing", peer: rest[1] }), `Stopped pairing with ${rest[1]}`);
      }
      if (!rest[0]) for (const l of show(await view(), now()).filter((l) => l.startsWith("Pairing"))) io.out(l);
      return pairPicked(io, now, rest[0]);
    }
    case "unpair": {
      if (!rest[0]) return fail("taskbox unpair MAC");
      const r = await send({ type: "unpair", peer: rest[0] });
      if (r.ok) return io.out(`Unpaired from ${rest[0]}. ${unpairEnds(rest[0])}`), 0;
      // A Mac whose key changed is forgotten here rather than told: it no longer proves it is that Mac.
      const f = await send({ type: "forget", peer: rest[0] });
      return f.ok ? (io.out(`Forgot ${rest[0]}, whose key had changed`), 0) : fail(whyOf(r));
    }
    case "version":
      io.out(io.version ?? "unknown");
      return 0;
    case "update": {
      const { on, ws } = await macOf(rest);
      if (ws[0]) return fail(`No Mac called ${ws[0]} here: taskbox status lists this Mac and the ones it's paired with.`);
      if (on && typeof flags.from === "string") return fail(`--from takes a release folder on this Mac. Copy it to ${on} and run taskbox update --from DIR there, or run taskbox update ${on} to have it download the newest release.`);
      const r = await io.call({ op: "update", ...(on ? { on } : {}), ...(typeof flags.from === "string" ? { from: resolve(flags.from) } : {}), ...(flags.check ? { check: true } : {}) });
      if (!r.ok) return fail(whyOf(r));
      const at = on ? `${on}: ` : "";
      if (r.checking === true) return io.out(`${at}checking for the newest release, and installing it once no work runs. taskbox about ${on} shows its version.`), 0;
      if (typeof r.none === "string") return io.out(`${at}Nothing to update: ${r.none}.`), 0;
      if (typeof r.ready === "string") return io.out(`${at}v${r.ready} is downloaded and checked. taskbox update${on ? ` ${on}` : ""} installs it once no work runs.`), 0;
      if (r.setup === true) return io.out(`${at}Updating to v${r.version}: the app is swapped and taskbox restarts on it once no setup step is running; setup carries on where it was.`), 0;
      return io.out(`${at}Updating to v${r.version}: it waits for running work to finish, then swaps the app and proves the new version (taskbox status shows each step).`), 0;
    }
    case "rollback": {
      const r = await io.call({ op: "rollback" });
      return answer(r, `Going back to v${r.version}: once no work runs. taskbox status shows it.`);
    }
    case "connect": {
      if (rest[0] !== "github") return fail("taskbox connects only GitHub: taskbox connect github");
      if (!io.connectGithub || !io.tty) return fail("Connect GitHub needs a person at this Mac's screen: its browser makes the App.");
      const v = await view();
      const org = rest[1] ?? io.connectedOrg?.() ?? (await io.prompt("Which GitHub organisation's jobs should this Mac run? ")).trim();
      if (!org) return fail("No organisation given, so nothing was made.");
      const ok = await io.connectGithub(org, String(v.name));
      await look();
      return ok ? 0 : 1;
    }
    case "remove":
      return fail("To remove taskbox from this Mac, open the taskbox menu and choose Remove.");
    case "quit":
    case "start": {
      if (rest.length) return fail(`taskbox ${cmd} acts on this Mac only: run it on ${rest[0]}, or use Taskbox's menu there.`);
      if (cmd === "quit") return quit(io, flags.yes === true || flags.force === true);
      if ((await io.call({ op: "view" })).ok) return io.out("taskbox is already running on this Mac."), 0;
      if (!io.start) return fail("This taskbox can't start itself: open Taskbox.");
      io.out("Opening Taskbox, which starts taskbox on this Mac…");
      const r = await io.start();
      return r.ok ? (io.out("taskbox is running on this Mac."), 0) : fail(r.why);
    }
    default:
      return fail(`taskbox doesn't know "${cmd}".\n\n${USAGE}`);
  }
}

// taskbox quit, as the menu's Quit: with work running it says what ends and asks (--yes: don't ask), then
// waits until the background process has gone, so taskbox start can follow it.
export const QUIT_GONE_MS = 60_000;
async function quit(io: Io, yes: boolean): Promise<number> {
  let r = await io.call({ op: "quit", ...(yes ? { force: true } : {}) });
  if (!r.ok && r.stopped === true) return io.out("taskbox isn't running on this Mac, so there's nothing to quit."), 0;
  if (!r.ok && r.confirm === true) {
    io.out(whyOf(r));
    for (const e of (r.ends as string[] | undefined) ?? []) io.out(`  - ${e}`);
    if (!io.tty) return io.out("Nothing was stopped. To quit anyway: taskbox quit --yes"), 1;
    const a = (await io.prompt("Quit taskbox and end this work? (yes/no) ")).trim().toLowerCase();
    if (a !== "yes" && a !== "y") return io.out("taskbox is still running; nothing was stopped."), 1;
    r = await io.call({ op: "quit", force: true });
  }
  if (!r.ok) return io.out(whyOf(r)), 1;
  if (((r.ends as string[] | undefined) ?? []).length) io.out("Ending the running work…");
  for (let waited = 0; waited < QUIT_GONE_MS; waited += 500) {
    const v = await io.call({ op: "view" });
    if (!v.ok && v.stopped === true) return io.out("taskbox has quit on this Mac. Open Taskbox or run taskbox start to start it again."), 0;
    await io.sleep(500);
  }
  return io.out(`taskbox was asked to quit but is still running after ${QUIT_GONE_MS / 1000} s. taskbox log says what it's doing; if it doesn't stop, this is ${BUG}.`), 1;
}

// taskbox log: the last 100 lines, or those since --since; --follow then prints each new line as it comes, until
// that Mac stops answering (or Ctrl-C).
async function log(io: Io, flags: Record<string, string | true>, on?: string): Promise<number> {
  const fail = (why: string) => (io.out(flags.json ? JSON.stringify({ ok: false, why }) : why), 1);
  const sinceMs = typeof flags.since === "string" ? durationOf(flags.since) : undefined;
  if (flags.since !== undefined && !sinceMs) return fail(`--since ${flags.since === true ? "" : flags.since} isn't a time: use 90s, 30m or 2h`);
  const at = on ? { on } : {};
  const print = (r: Record<string, unknown>) => (flags.json ? io.out(JSON.stringify(r)) : r.tail ? io.out(String(r.tail)) : undefined);
  const r = await io.call({ op: "log", ...at, ...(sinceMs ? { sinceMs } : {}) });
  if (!r.ok) return fail(whyOf(r));
  if (!flags.json && r.cut) io.out(`(earlier lines left out: taskbox sends at most 64 KB of its log. All of it is ${LOG_PATH}${on ? ` on ${on}` : ""}.)`);
  if (!flags.json && !r.tail && !flags.follow) io.out(sinceMs ? `Nothing in taskbox's log${on ? ` on ${on}` : ""} in the last ${flags.since}.` : "taskbox's log is empty.");
  else print(r);
  if (!flags.follow) return 0;
  for (let end = Number(r.end); ; ) {
    if (!Number.isSafeInteger(end)) return fail(`taskbox${on ? ` on ${on}` : " here"} can't follow its log: update it`);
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
async function exec(io: Io, now: () => number, flags: Record<string, string | true>, send: (event: Record<string, unknown>, on?: string, extra?: Record<string, unknown>) => Promise<Record<string, unknown>>, on?: string): Promise<number> {
  const fail = (why: string) => (io.out(flags.json ? JSON.stringify({ ok: false, why }) : why), 1);
  const command = flags["--"] ? (JSON.parse(flags["--"] as string) as string[]) : [];
  if (!command.length) return fail("taskbox exec [MAC] -- COMMAND...: the command to run");
  const limit = flags.timeout === undefined ? EXEC_MS : typeof flags.timeout === "string" ? durationOf(flags.timeout) : undefined;
  if (!limit) return fail(`--timeout ${flags.timeout === true ? "" : flags.timeout} isn't a time: use 90s, 10m or 1h`);
  const id = `exec-${randomBytes(4).toString("hex")}`;
  const where = on ?? "this Mac";
  const item: ItemSpec = { id, kind: "host", memoryGB: 0, shape: "job" };
  const r = await send({ type: "submit", item }, on, { payload: { command, maxMinutes: limit / 60_000 } });
  if (!r.ok) return fail(`${where} didn't take it: ${whyOf(r)}`);
  const t0 = now();
  // The command's stdout here on stdout, its stderr on stderr, and taskbox's words around it on stderr too.
  const stdout: string[] = [];
  const stderr: string[] = [];
  const notes: string[] = [];
  const err = io.err ?? io.out;
  const end = await follow(flags.json ? { ...io, out: (l) => void stdout.push(l), err: (l) => void stderr.push(l) } : io, id, on, { over: () => now() - t0 > limit, streams: true, note: flags.json ? (l) => void notes.push(l) : err });
  if (!end) return flags.json ? fail(notes.join("\n")) : 1;
  let code: number;
  let state = end.state;
  let reason = end.reason;
  if (end.state === "timeout") {
    const c = await send({ type: "cancel", id }, on);
    state = "cancelled";
    reason = `ran past --timeout ${typeof flags.timeout === "string" ? flags.timeout : "10m"}${c.ok ? "" : `, and cancelling it failed: ${whyOf(c)}`}`;
    if (!flags.json) err(`taskbox: ${id} ${reason}${c.ok ? ": cancelled" : ""}`);
    code = TIMED_OUT;
  } else {
    const exit = /^exit (\d+)$/.exec(end.reason ?? "");
    code = end.state !== "done" ? 1 : exit ? Number(exit[1]) : 0;
  }
  if (flags.json) io.out(JSON.stringify({ ok: true, mac: where, id, state, ...(reason ? { reason } : {}), exit: code, stdout: stdout.join("\n"), stderr: stderr.join("\n") }));
  return code;
}

const whyOf = (r: Record<string, unknown>): string => (typeof r.why === "string" && r.why ? r.why : `taskbox's background process answered without a reason: ${BUG}`);

// Memory a job gets when it names none: a Linux VM, a macOS VM, the box itself (no declared limit).
export const DEFAULT_MEMORY_GB: Record<WorkKind, number> = { linux: 4, macos: 8, host: 0 };

// taskbox run: the code goes first (its bytes, streamed), then the item; then it follows the log to the end,
// brings the outputs back, and exits as the job did. A job that was refused, failed or was cancelled never exits 0.
async function runJob(io: Io, flags: Record<string, string | true>, send: (event: Record<string, unknown>, on?: string, extra?: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<number> {
  const fail = (why: string) => (io.out(why), 1);
  const whole = flags["whole-mac"] === true;
  const workspace = whole || flags.workspace === true;
  const kind = (flags.kind ?? (whole ? "host" : undefined)) as WorkKind;
  if (!kinds.includes(kind)) return fail("--kind linux, macos or host: where it runs (a Linux or macOS VM, or the Mac itself)");
  if (whole && kind !== "host") return fail("--whole-mac holds the Mac itself: leave out --kind, or use --kind host");
  const memoryGB = flags.memory === undefined ? DEFAULT_MEMORY_GB[kind] : Number(flags.memory);
  if (!Number.isFinite(memoryGB) || memoryGB < 0) return fail("--memory GB: how much memory it needs");
  const command = flags["--"] ? (JSON.parse(flags["--"] as string) as string[]) : [];
  if (!workspace && !command.length) return fail("taskbox run --kind KIND -- COMMAND...: the command to run");
  const image = kind === "host" ? undefined : typeof flags.image === "string" ? flags.image : DEFAULT_IMAGES[kind];
  if (image !== undefined && imageProblem(image)) return fail(`--image ${image}: ${imageProblem(image)}`);
  if (flags.out !== undefined && (typeof flags.out !== "string" || !flags.out)) return fail("--out DIR: the folder its outputs go into");
  if (flags.out && (workspace || flags.detach)) return fail("--out waits for the job's end: leave out --detach, or fetch them later with taskbox job outputs ID DIR");
  const priv = flags.private === true;
  // A private job's id is random: a name chosen for it could say what it is about.
  if (priv && flags.id !== undefined) return fail("--private gives the job a random id, so its name says nothing about it: leave out --id");
  const id = typeof flags.id === "string" ? flags.id : `job-${randomBytes(4).toString("hex")}`;
  const on = typeof flags.on === "string" ? flags.on : undefined;
  const where = on ?? "this Mac";

  let source: { size: number; sha256: string; commit?: string } | undefined;
  if (typeof flags.source === "string" || !workspace) {
    const p = io.pack ? await io.pack(typeof flags.source === "string" ? flags.source : undefined) : undefined;
    if (p && "why" in p) return fail(p.why);
    if (!p) io.out("No code sent: this folder isn't in a git repo. --source DIR sends a folder.");
    else {
      try {
        io.out(`Sending ${p.what} to ${where}...`);
        const u = await io.upload!({ op: "upload", size: p.size, sha256: p.sha256, ...(on ? { on } : {}) }, p.file);
        if (!u.ok) return fail(`The code didn't reach ${where}: ${whyOf(u)}`);
      } finally {
        p.drop();
      }
      source = { size: p.size, sha256: p.sha256, ...(p.commit ? { commit: p.commit } : {}) };
    }
  }
  const item: ItemSpec = { id, kind, memoryGB, shape: workspace ? "workspace" : "job", ...(whole ? { wholeMac: true } : {}), ...(flags["no-secrets"] ? { noSecrets: true } : {}), ...(priv ? { private: true } : {}) };
  const payload = { command, ...(image ? { image } : {}), ...(source ? { source } : {}), ...(workspace ? {} : { outputs: [OUT_DIR] }) };
  const r = await send({ type: "submit", item }, on, { payload });
  if (!r.ok) return fail(whyOf(r));
  const state = ((r.status as StatusAnswer | undefined)?.items ?? []).find((i) => i.id === id)?.state;
  const later = on ? ` ${on}` : "";
  io.out(`${id} placed on ${where}${priv ? ", private: only this Mac sees its steps, log and outputs" : ""}${state === "asking" ? `: waiting for a person to approve it in Taskbox's menu on ${where}` : ""}.`);
  if (workspace) {
    // The address taskbox reached it on: a bare name may resolve to another tailnet node.
    const at = on && typeof r.address === "string" ? r.address : undefined;
    if (whole) io.out(`Once it runs, ${where} is yours${at ? `: reach it with Screen Sharing (vnc://${at}) or ssh ${at}, as its logged-in user` : on ? ", as its logged-in user, over Screen Sharing or ssh" : ""}. New jobs wait meanwhile.`);
    io.out(`taskbox job show ${id}${later} shows it; taskbox job end ${id}${later} ends it.`);
    return 0;
  }
  if (flags.detach) return io.out(`taskbox job logs ${id}${later} follows it; taskbox job outputs ${id} DIR${later} brings back its out/ folder.`), 0;
  const end = await follow(io, id, on);
  if (!end) return 1;
  if (typeof flags.out === "string" && !(await outputs(io, id, flags.out, on))) return 1;
  if (end.state !== "done") return 1;
  const exit = /^exit (\d+)$/.exec(end.reason ?? "");
  return exit ? Number(exit[1]) : 0;
}

// Past any log's end: a log read that brings none of its text, only where the job stands and its checklist.
const END = Number.MAX_SAFE_INTEGER;

// How long, said short: "40 s", "12 min", "2 h 5 min".
export const took = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
};

const MARKS = { done: "✓", failed: "✗", skipped: "-", stopped: "■", doing: "▸" } as const;
// A job's checklist, a line a step: taskbox's own setup steps, then the job's, each with how long it took.
export function checklist(p: JobProgress, now: number): string[] {
  const width = Math.max(...p.steps.map((s) => s.name.length));
  const out = p.steps.map((s) => {
    const how = s.state === "doing" ? `${took(now - s.at)} so far` : s.state === "skipped" ? "skipped" : `${took((s.end ?? now) - s.at)}${s.state === "stopped" ? ", stopped" : s.state === "failed" ? ", failed" : ""}`;
    return `${MARKS[s.state] ?? "?"} ${s.name.padEnd(width)}  ${how}`;
  });
  if (p.more) out.push(`… and ${p.more.toLocaleString("en")} more step${p.more === 1 ? "" : "s"}, in its log`);
  if (p.percent !== undefined) out.push(`${p.percent}%${p.text ? `, ${p.text}` : ""}`);
  return out;
}

// An item's log, followed until it ends: its final state and reason, or undefined when it can't be read.
// streams: stderr lines (marked ERR, work/folder.ts) go to io.err; note: where taskbox's own words go (NOTE).
async function follow(io: Io, id: string, on?: string, o: { over?: () => boolean; streams?: boolean; note?: (l: string) => void } = {}): Promise<{ state: string; reason?: string } | undefined> {
  let offset = 0;
  let said = "";
  const note = o.note ?? io.out;
  for (;;) {
    if (o.over?.()) return { state: "timeout" };
    const r = await io.call({ op: "logs", id, offset, ...(o.streams ? { streams: true } : {}), ...(on ? { on } : {}) });
    if (!r.ok) {
      note(`${whyOf(r)}${on ? `. taskbox job logs ${id} ${on} follows it again.` : ""}`);
      return undefined;
    }
    const text = String(r.text ?? "");
    if (text) for (const l of text.replace(/\n$/, "").split("\n")) l.startsWith(ERR) ? (io.err ?? io.out)(l.slice(1)) : l.startsWith(NOTE) ? note(l.slice(1)) : io.out(l);
    offset = Number(r.offset);
    const state = String(r.state);
    if (r.final === true) {
      const reason = typeof r.reason === "string" ? r.reason : undefined;
      note(`taskbox: ${id} ${state}${reason ? `: ${reason}` : ""}`);
      return { state, ...(reason ? { reason } : {}) };
    }
    if (state !== said && (state === "asking" || state === "waiting")) note(`taskbox: ${id} is ${state === "asking" ? "waiting for a person to approve it" : "waiting for room"}...`);
    said = state;
    if (!text) await io.sleep(1_000);
  }
}

// The item's out/ folder, into dir here. A private job's leave the Mac that ran it only once they are here.
async function outputs(io: Io, id: string, dir: string, on?: string): Promise<boolean> {
  const r = await io.call({ op: "outputs", id, ...(on ? { on } : {}) });
  if (!r.ok) return io.out(whyOf(r)), false;
  const why = await io.unpack!(String(r.file), resolve(dir));
  if (why) return io.out(why), false;
  io.out(`${id}'s outputs are in ${resolve(dir)}`);
  if (r.private === true) {
    const got = await io.call({ op: "outputs-got", id, ...(on ? { on } : {}) });
    if (!got.ok) io.out(`${on ?? "This Mac"} keeps a copy until 24 h after ${id} ended, as it couldn't be told they arrived: ${whyOf(got)}`);
  }
  return true;
}

// taskbox serve: the service starts at once or says why not, then this waits for its URL to answer from
// outside and prints it, with how long it took.
async function serve(io: Io, now: () => number, rest: string[], flags: Record<string, string | true>): Promise<number> {
  const fail = (why: string) => (io.out(why), 1);
  const [from, portText] = rest;
  if (!from || !portText) return fail("taskbox serve DIR|REPO@REF PORT: a folder on this Mac, or a public repo at a commit, and the server's port");
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(`${portText} isn't a port: 1 to 65535`);
  const forMs = typeof flags.for === "string" ? durationOf(flags.for) : SERVICE_DEFAULT_MS;
  if (forMs === undefined) return fail(`--for ${flags.for} isn't a time: use 30m or 2h (at most 24h)`);
  const on = typeof flags.on === "string" ? flags.on : undefined;
  const dir = io.folder?.(from);
  const repo = dir ? undefined : repoOf(from);
  if (!dir && !repo) return fail(`${from} is neither a folder on this Mac nor a repo at a commit (owner/name@COMMIT)`);
  if (dir && on) return fail(`A folder is served from this Mac only. Push it, then: taskbox serve OWNER/REPO@COMMIT ${port} --on ${on}`);
  const domain = typeof flags.domain === "string" ? flags.domain.toLowerCase() : undefined;
  const exit: ServiceExit = domain ? "cloudflare-named" : "cloudflare-quick";
  const token = domain ? io.env?.("TUNNEL_TOKEN") : undefined;
  if (domain && !token) return fail(`--domain needs your tunnel's token in TUNNEL_TOKEN (cloudflared's own variable), and the tunnel routing ${domain} to http://localhost:${port}`);
  const memoryGB = flags.memory === undefined ? 2 : Number(flags.memory);
  if (!(memoryGB > 0)) return fail("--memory GB: how much memory its VM gets");
  const id = typeof flags.id === "string" ? flags.id : `svc-${randomBytes(3).toString("hex")}`;
  const command = flags["--"] ? (JSON.parse(flags["--"] as string) as string[]) : [];
  const service: ServiceSpec = { id, port, memoryGB, forMs, exit, ...(domain ? { domain, token: true } : {}) };
  const payload = { image: typeof flags.image === "string" ? flags.image : "ghcr.io/cirruslabs/ubuntu:latest", ...(dir ? { source: { dir } } : { source: repo }), ...(command.length ? { command } : {}) };
  const t0 = now();
  const r = await io.call({ op: "command", event: { type: "serve", service }, payload, ...(on ? { on } : {}), ...(token ? { token } : {}) });
  if (!r.ok) return fail(whyOf(r));
  const where = on ?? "this Mac";
  io.out(`${id}: starting on ${where} in its own Linux VM...`);
  if (domain) io.out(`  Your tunnel's token goes to cloudflared in the VM, not to your server. Use a tunnel made for ${domain} alone, and rotate its token in Cloudflare once the service closes.`);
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
      io.out(`  ${said}`);
    }
    if (s?.state === "live") {
      io.out(s.url!);
      io.out(`  live in ${((now() - t0) / 1000).toFixed(1)} s on ${where}; closes at ${hhmm(s.until)}. taskbox close ${id}, or taskbox extend ${id} 30m`);
      return 0;
    }
    if (s && s.state !== "starting") return fail(`${id} didn't go live: ${s.reason ?? s.state}`);
    if (now() - heard > 6 * 60_000) return fail(`${id} isn't live, and has said nothing new for 6 min. taskbox services shows it; taskbox close ${id} ends it.`);
  }
}

// taskbox pair [MAC]: the tailnet's Macs from Tailscale, then the one named or picked. Without Tailscale's
// list a typed name is still tried as it is.
async function pairPicked(io: Io, now: () => number, typed?: string): Promise<number> {
  const fail = (why: string) => (io.out(why), 1);
  const r = await io.call({ op: "macs" });
  const list = r as unknown as MacList;
  const macs: MacRow[] = list.ok && Array.isArray(list.macs) ? list.macs : [];
  const width = Math.max(12, ...macs.map((m) => m.name.length)) + 2;
  const listing = () => (macs.length ? macs.map((m, i) => `  ${String(i + 1).padStart(2)}  ${rowLine(m, now(), width)}${m.why && !m.paired ? `  (${m.why})` : ""}`) : [`  ${EMPTY_HINT}`]);
  const available = () => macs.filter((m) => !m.why).map((m) => m.name);
  if (typed) {
    if (!list.ok) return pairWhenReady(io, typed);
    const p = pick(macs, typed);
    if (!p) {
      const a = available();
      return fail(`No Mac called ${typed} on this tailnet. ${a.length ? `Macs you can pair with: ${a.join(", ")}.` : EMPTY_HINT}`);
    }
    if ("why" in p) return fail(`${p.why}.`);
    return pairWhenReady(io, p.mac.address!, p.mac.name);
  }
  if (!list.ok) return fail(`${whyOf(r)}\nOr: taskbox pair MAC, with the other Mac's tailnet name.`);
  io.out("Macs on this tailnet:");
  for (const l of listing()) io.out(l);
  if (!available().length) return macs.length ? fail("None of them can be paired now: see why above.") : 1;
  if (!io.tty) return fail("taskbox pair MAC: name one of the Macs above.");
  const a = (await io.prompt("Which Mac? Its number or name (Return to stop): ")).trim();
  if (!a) return 0;
  const n = Number(a);
  const chosen = Number.isInteger(n) && n >= 1 && n <= macs.length ? macs[n - 1]! : undefined;
  return pairPicked(io, now, chosen?.name ?? a);
}

// Waits for the Mac at host to answer and finish its setup, showing where it is, then pairs.
async function pairWhenReady(io: Io, host: string, name = host): Promise<number> {
  let last = "";
  for (;;) {
    const r = await io.call({ op: "hello", address: host });
    const h = r.hello as { name?: string; install?: string; setup?: { n: number; of: number; waiting?: string } } | undefined;
    if (h?.install === "installed") return pair(io, host);
    const now = !r.ok ? "not answering yet: install taskbox there and open it (at its screen or through Screen Sharing)" : h?.install === "setting-up" ? `setting up: step ${h.setup?.n} of ${h.setup?.of}${h.setup?.waiting ? `, waiting for ${h.setup.waiting}` : ""}` : "not set up yet: finish Taskbox's setup there";
    if (now !== last) io.out(`  ${h?.name ?? name}: ${now}`), (last = now);
    await io.sleep(5_000);
  }
}

async function pair(io: Io, host: string): Promise<number> {
  const r = await io.call({ op: "pair", address: host });
  if (!r.ok) return io.out(whyOf(r)), 1;
  io.out(pairingLine(String(r.peer), String(r.code), typeof r.grants === "string" ? r.grants : undefined));
  return 0;
}
