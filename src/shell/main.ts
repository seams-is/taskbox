// taskbox's CLI on the new engine: a thin client. Each command sends one request to this Mac's background
// process over the local socket and prints what the engine shows (view and status). It keeps no state and
// never uses sudo. A command names another Mac as its last word: taskbox pause taskbox-1.
import { type Headline, type ItemSpec, type Offers, SERVICE_DEFAULT_MS, type ServiceExit, type ServiceSpec, type StatusAnswer, type View, type WorkKind } from "../engine/index.ts";
import { randomBytes } from "node:crypto";
import { imageProblem } from "./work/order.ts";
import { resolve } from "node:path";

export interface Io {
  call(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  stream(req: Record<string, unknown>, onLine: (v: Record<string, unknown>) => boolean | void): Promise<void>;
  out(line: string): void;
  tty: boolean; // a person at a terminal, who can answer prompts. It proves nothing: a person's yes is Touch ID, in the app
  prompt(q: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  // A folder's full path, if it is one on this Mac; and a variable of the CLI's own environment.
  folder?(path: string): string | undefined;
  env?(name: string): string | undefined;
  connectGithub?(org: string, mac: string): Promise<boolean>; // runs here: the person's browser makes the App
  version?: string;
}

export const USAGE = `taskbox: share this Mac's compute with your other Macs.

  taskbox status [MAC] [--json]          what each Mac is doing
  taskbox watch --json                   the same, a line each time it changes
  taskbox setup [--offer LIST] [--yes] [--later]
                                         set this Mac up; LIST: vm,host,github,gui,no-secrets or none.
                                         --later: finish without Tailscale, and set it up before pairing
  taskbox offer LIST [MAC]               change what a Mac offers
  taskbox pause [--now] [MAC]            stop starting work (--now also cancels what runs)
  taskbox resume [MAC]
  taskbox run --kind macos|linux|host --memory GB [--image IMAGE] [--id ID] [--workspace] [--whole-mac] [--on MAC] -- COMMAND...
  taskbox job list|show|cancel|end [ID] [MAC]
  taskbox serve DIR|REPO@REF PORT [--for 1h] [--domain HOST] [--on MAC] [-- COMMAND...]
                                         a public URL for a server in its own Linux VM, closed after --for
                                         (1 min to 24 h). Default: a Cloudflare quick tunnel, no account;
                                         --domain HOST uses your own tunnel, its token in TUNNEL_TOKEN:
                                         a tunnel for this alone, its token rotated once the service closes.
                                         With no COMMAND, the files are served as they are.
  taskbox services                       every Mac's services and their URLs
  taskbox close ID / taskbox extend ID TIME   close a service, or give it more time, from any Mac
  (approve and deny are in Taskbox's menu: they need Touch ID)
  taskbox pair HOST                      pair with the Mac at HOST, its tailnet name (a code shows on both)
  taskbox pair confirm MAC CODE          type the code the other Mac shows
  taskbox add HOST                       wait for a new Mac's setup, then pair with it
  taskbox unpair MAC / taskbox forget MAC
  taskbox update [--check] [--from DIR]  install the newest release once no work runs (DIR: a downloaded release)
  taskbox rollback                       go back to the version kept from the last update
  taskbox connect github ORG             make and install this Mac's GitHub App (setup's GitHub step)
  taskbox remove [--now]                 take taskbox off this Mac`;

type Args = { words: string[]; flags: Record<string, string | true> };
const VALUE_FLAGS = new Set(["offer", "kind", "memory", "id", "on", "image", "for", "domain", "from"]);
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
  const o: Offers = { vm: false, host: false, github: false, gui: false, noSecrets: false };
  if (list === "none") return o;
  for (const w of list.split(",").map((x) => x.trim())) {
    if (w === "vm") o.vm = true;
    else if (w === "host") o.host = true;
    else if (w === "github") o.github = true;
    else if (w === "gui") o.gui = o.host = true;
    else if (w === "no-secrets") o.noSecrets = true;
    else return `"${w}" isn't something a Mac offers: vm, host, github, gui, no-secrets or none`;
  }
  return o;
}

const ago = (now: number, t: number) => `${Math.max(0, Math.round((now - t) / 1000))} s ago`;
const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);
export function line(name: string, h: Headline | undefined, now: number, width = 14): string {
  if (!h) return `${name.padEnd(width)} not paired`;
  const tail = [h.detail, h.since ? `since ${hhmm(h.since)}` : "", h.grey && h.asOf ? `as of ${ago(now, h.asOf)}` : ""].filter(Boolean).join(", ");
  return `${name.padEnd(width)} ${h.word}${tail ? `: ${tail}` : ""}${h.action ? `  [${h.action}]` : ""}`;
}

export function show(v: Record<string, unknown>, now: number, only?: string): string[] {
  const view = v.view as View;
  const name = v.name as string;
  const out: string[] = [];
  if (view.banner) out.push(view.banner);
  const width = Math.max(name.length, ...view.peers.map((p) => p.name.length)) + 2;
  if (!only || only === name) out.push(line(name, view.self, now, width));
  for (const p of view.peers) if (!only || only === p.name) out.push(line(p.name, p.headline, now, width));
  for (const s of (v.steps as { step: string; state: string; detail?: string }[] | undefined) ?? []) out.push(`  ${s.state === "done" ? "done" : s.state.padEnd(14)} ${s.step}${s.detail ? `: ${s.detail}` : ""}`);
  for (const p of (v.pairing as { peer: string; code: string }[]) ?? []) out.push(`Pairing with ${p.peer}: code ${p.code}. If ${p.peer} shows the same, type: taskbox pair confirm ${p.peer} CODE-FROM-${p.peer}`);
  for (const n of view.needsYou) if (!only || only === n.mac) out.push(`Needs you on ${n.mac}: ${n.text}${n.action ? ` [${n.action}]` : ""}`);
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

class Stop extends Error {}

export async function main(argv: string[], io: Io, now: () => number): Promise<number> {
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
  const answer = (r: Record<string, unknown>, what: string): number => (r.ok ? (io.out(what), 0) : fail(String(r.why)));
  const view = async () => {
    const v = await io.call({ op: "view" });
    if (!v.ok) throw new Stop(String(v.why));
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
        if (!r.ok) return fail(String(r.why));
        for (const s of r.steps as { step: string; state: string; detail?: string }[]) io.out(`  ${s.state.padEnd(14)} ${s.step}${s.detail ? `: ${s.detail}` : ""}`);
        if (r.installed) return io.out("taskbox is set up on this Mac."), 0;
        const ask = r.ask as { account?: string; offers?: boolean; tailscale?: boolean } | undefined;
        if (!ask) return io.out("Setup is waiting for the step above. Run taskbox setup again once it's done."), 0;
        if (ask.tailscale) {
          if (!io.tty) return io.out("Setup waits for Tailscale (above) and ticks it off by itself; taskbox status shows it. Or: taskbox setup --later"), 0;
          const t = (await io.prompt("Press Return once Tailscale is up, type again to open its installer again, or later to set it up before pairing: ")).trim().toLowerCase();
          tailscale = t === "later" ? "later" : t === "again" ? "install" : undefined;
          continue;
        }
        if (!io.tty) return fail(`Setup needs answers: taskbox setup --offer LIST${ask.account ? " --yes" : ""}`);
        if (ask.offers && !offers) {
          offers = offersOf((await io.prompt("What does this Mac offer? vm, host, github, gui, no-secrets, or none: ")).trim() || "none");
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
      const { on, ws } = await macOf(rest);
      const o = offersOf(ws[0] ?? "");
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
    case "run": {
      const kind = flags.kind as WorkKind;
      if (!kinds.includes(kind)) return fail("--kind macos, linux or host");
      const memoryGB = Number(flags.memory);
      if (!Number.isFinite(memoryGB) || memoryGB <= 0) return fail("--memory GB: how much memory it needs");
      const command = flags["--"] ? (JSON.parse(flags["--"] as string) as string[]) : [];
      if (kind !== "host" && typeof flags.image !== "string") return fail("--image IMAGE: the Tart image a VM runs, such as ghcr.io/cirruslabs/ubuntu:latest");
      if (kind !== "host" && imageProblem(flags.image)) return fail(`--image ${flags.image}: ${imageProblem(flags.image)}`);
      const id = typeof flags.id === "string" ? flags.id : `job-${randomBytes(4).toString("hex")}`;
      const item: ItemSpec = { id, kind, memoryGB, shape: flags.workspace || flags["whole-mac"] ? "workspace" : "job", ...(flags["whole-mac"] ? { wholeMac: true } : {}), ...(flags["no-secrets"] ? { noSecrets: true } : {}) };
      const on = typeof flags.on === "string" ? flags.on : undefined;
      const r = await send({ type: "submit", item }, on, { payload: { command, ...(kind !== "host" ? { image: flags.image } : {}) } });
      return answer(r, `${id} placed on ${on ?? "this Mac"}: taskbox job show ${id}${on ? ` ${on}` : ""}`);
    }
    case "job": {
      const [sub, ...more] = rest;
      const { v, on, ws } = await macOf(more);
      type Row = { id: string; state: string; kind: string; from: string; reason?: string };
      const items: Row[] = on ? ((v.peerItems as Record<string, Row[]>)[on] ?? []) : (v.items as Row[]);
      const row = (i: Row) => `${i.id.padEnd(20)} ${i.state.padEnd(10)} ${i.kind.padEnd(6)} from ${i.from}${i.reason ? `: ${i.reason}` : ""}`;
      if (sub === "list") {
        if (!items.length) io.out(`Nothing on ${on ?? v.name}.`);
        for (const i of items) io.out(row(i));
        return 0;
      }
      const id = ws[0];
      if (!id) return fail(`taskbox job ${sub ?? "show"} ID`);
      if (sub === "show") {
        const i = items.find((x) => x.id === id);
        return i ? (io.out(row(i)), 0) : fail(`No ${id} on ${on ?? v.name}.`);
      }
      if (sub === "cancel" || sub === "end") return answer(await send({ type: sub, id }, on), `${sub === "end" ? "Ending" : "Cancelling"} ${id}`);
      return fail("taskbox job list, show, cancel or end");
    }
    case "serve":
      return serve(io, now, rest, flags);
    case "services": {
      const v = await view();
      const list = servicesOf(v).filter((x) => !rest[0] || x.mac === rest[0]);
      if (!list.length) return io.out("No services."), 0;
      for (const { mac, s } of list) {
        const open = s.state === "starting" || s.state === "live";
        io.out(`${mac.padEnd(14)} ${s.id.padEnd(16)} ${s.state.padEnd(9)} ${s.url ?? ""}${open ? `  closes ${hhmm(s.until)}` : s.reason ? `  ${s.reason}` : ""}`);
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
      // Only a person's Touch ID approves, and only Taskbox.app can ask for it: any process can run the CLI.
      return fail(`The CLI can't ${cmd}: it needs a person's Touch ID. Open Taskbox's menu in the menu bar and choose ${cmd === "approve" ? "Approve" : "Deny"}${ws[0] ? ` under ${ws[0]}` : ""}, in "Needs you".`);
    }
    case "pair": {
      if (rest[0] === "confirm") {
        const [, peer, code] = rest;
        if (!peer || !code) return fail("taskbox pair confirm MAC CODE");
        if (!io.tty) return fail("Confirming a pairing needs a person at a terminal.");
        return answer(await io.call({ op: "confirm", peer, code }), `Paired with ${peer} here. Confirm this Mac's code on ${peer} too, if you haven't.`);
      }
      if (rest[0] === "cancel") return answer(await send({ type: "cancel-pairing", peer: rest[1] }), `Stopped pairing with ${rest[1]}`);
      if (!rest[0]) {
        for (const l of show(await view(), now()).filter((l) => l.startsWith("Pairing"))) io.out(l);
        return 0;
      }
      return pair(io, rest[0]);
    }
    case "add": {
      const host = rest[0];
      if (!host) return fail("taskbox add HOST: the new Mac's tailnet name or address");
      io.out(`On ${host}, at its screen or through Screen Sharing: install taskbox and run taskbox setup. Waiting for it...`);
      let last = "";
      for (;;) {
        const r = await io.call({ op: "hello", address: host });
        const h = r.hello as { name?: string; install?: string; setup?: { n: number; of: number; waiting?: string } } | undefined;
        const now = !r.ok ? "not answering yet" : h?.install === "installed" ? "set up" : h?.install === "setting-up" ? `setting up: step ${h.setup?.n} of ${h.setup?.of}${h.setup?.waiting ? `, waiting for ${h.setup.waiting}` : ""}` : "not set up yet";
        if (now !== last) io.out(`  ${h?.name ?? host}: ${now}`), (last = now);
        if (h?.install === "installed") return pair(io, host);
        await io.sleep(5_000);
      }
    }
    case "unpair":
    case "forget":
      if (!rest[0]) return fail(`taskbox ${cmd} MAC`);
      return answer(await send({ type: cmd, peer: rest[0] }), `${cmd === "unpair" ? "Unpaired from" : "Forgot"} ${rest[0]}`);
    case "version":
      io.out(io.version ?? "unknown");
      return 0;
    case "update": {
      const r = await io.call({ op: "update", ...(typeof flags.from === "string" ? { from: resolve(flags.from) } : {}), ...(flags.check ? { check: true } : {}) });
      if (!r.ok) return fail(String(r.why));
      if (typeof r.none === "string") return io.out(`Nothing to update: ${r.none}.`), 0;
      if (typeof r.ready === "string") return io.out(`v${r.ready} is downloaded and checked. taskbox update installs it once no work runs.`), 0;
      return io.out(`Updating to v${r.version}: it waits for running work to finish, then swaps the app and proves the new version (taskbox status shows each step).`), 0;
    }
    case "rollback": {
      const r = await io.call({ op: "rollback" });
      return answer(r, `Going back to v${r.version}: once no work runs. taskbox status shows it.`);
    }
    case "connect": {
      if (rest[0] !== "github" || !rest[1]) return fail("taskbox connect github ORG: the GitHub organisation whose jobs this Mac runs");
      if (!io.connectGithub || !io.tty) return fail("Connect GitHub needs a person at this Mac's screen: its browser makes the App.");
      const v = await view();
      if (!(await io.connectGithub(rest[1], String(v.name)))) return 1;
      const r = await io.call({ op: "setup" });
      return r.ok ? (io.out(r.installed ? "taskbox is set up on this Mac." : "taskbox setup shows the next step."), 0) : fail(String(r.why));
    }
    case "remove":
      return answer(await send({ type: "remove", ...(flags.now ? { now: true } : {}) }), "Removing taskbox from this Mac. taskbox status shows each step.");
    default:
      return fail(`taskbox doesn't know "${cmd}".\n\n${USAGE}`);
  }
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
  if (!r.ok) return fail(String(r.why));
  const where = on ?? "this Mac";
  io.out(`${id}: starting on ${where} in its own Linux VM...`);
  if (domain) io.out(`  Your tunnel's token goes to cloudflared in the VM, not to your server. Use a tunnel made for ${domain} alone, and rotate its token in Cloudflare once the service closes.`);
  for (;;) {
    await io.sleep(on ? 2_000 : 1_000);
    const v = await io.call(on ? { op: "read", peer: on } : { op: "view" });
    const s = servicesOf(v).find((x) => x.s.id === id && x.mac === (on ?? v.name))?.s;
    if (s?.state === "live") {
      io.out(s.url!);
      io.out(`  live in ${((now() - t0) / 1000).toFixed(1)} s on ${where}; closes at ${hhmm(s.until)}. taskbox close ${id}, or taskbox extend ${id} 30m`);
      return 0;
    }
    if (s && s.state !== "starting") return fail(`${id} didn't go live: ${s.reason ?? s.state}`);
    if (now() - t0 > 6 * 60_000) return fail(`${id} isn't live after 6 min. taskbox services shows it; taskbox close ${id} ends it.`);
  }
}

async function pair(io: Io, host: string): Promise<number> {
  const r = await io.call({ op: "pair", address: host });
  if (!r.ok) return io.out(String(r.why)), 1;
  io.out(`${r.peer} and this Mac both show a code. This Mac's: ${r.code}`);
  if (!io.tty) return io.out(`Type the code ${r.peer} shows: taskbox pair confirm ${r.peer} CODE`), 0;
  const theirs = (await io.prompt(`Type the code ${r.peer} shows: `)).trim();
  const c = await io.call({ op: "confirm", peer: r.peer, code: theirs });
  if (!c.ok) return io.out(String(c.why)), 1;
  const me = (await io.call({ op: "view" })).name;
  io.out(`Paired here. On ${r.peer}, type this Mac's code: taskbox pair confirm ${me} ${r.code}`);
  return 0;
}
