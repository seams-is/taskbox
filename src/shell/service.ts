// The background process put together: the agent, the local socket for the CLI, and the port for other
// Macs. runAgent is what the LaunchAgent starts (taskbox agent run).
import { BUG } from "./report.ts";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { type Clock, realClock, within } from "./clock.ts";
import { realRun } from "./run.ts";
import { history, historyQuery, type OfferRow, offerRows, type Offers, progressOf, QUIT_SAYS, quitEnds, shownItems, status, waitingFor } from "../engine/index.ts";
import { Agent, type CommandBody, type Host, TURN_MS, type Transport } from "./agent.ts";
import type { Executor, Payload } from "./effects.ts";
import { listMacs } from "./macs.ts";
import { realHost, SOFTNET, type SetupHost, softnetReady } from "./host.ts";
import { type DeviceKey, enclaveKey, readPersonKey } from "./keys.ts";
import type { Proof } from "./person.ts";
import { CLI_LINK, LABEL, unregisterViaApp } from "./launchagent.ts";
import { lifecycle } from "./lifecycle.ts";
import { type Allow, httpTransport, peerListener } from "./net.ts";
import { type Handler, listen } from "./socket.ts";
import { type Binding, fileBinding, resumeNeeds, resumeSetup, setupPass, steps } from "./setup.ts";
import { type Paths, pathsFor } from "./store.ts";
import { realProcs, workExecutors } from "./work/index.ts";
import { EMBEDDED } from "./embedded.ts";
import { APP, copies, TEAM } from "./update/app.ts";
import { DEV } from "./dev.ts";
import { bundleOf, vanished } from "./placement.ts";
import { checkOnSchedule, rescue, Updater } from "./update/updater.ts";
import { ensureTart, TART_PIN, tartPath } from "./setup/tart.ts";
import { type About, aboutLines, type MacPart, readMac } from "./about.ts";
import { checkLines, type LogWant, type Part, reportText, saveReport, type VmLine, vmLines } from "./diagnose.ts";
import { proveGithub, realGithubSys } from "./setup/github.ts";
import { ensureRunners, GithubHub, keepWarm } from "./hub.ts";
import { dropInstaller, openTailscale } from "./setup/tailscale.ts";

// launchd starts the agent again only after an exit that isn't 0 (the plist's KeepAlive: SuccessfulExit false):
// a crash, or this, when it restarts on purpose. 0 is a stop that lasts: Quit, until Taskbox opens or next login.
export const RESTART_EXIT = 75;
const MAC_HELLO_MS = 3_000; // each listed Mac's hello: the sheet refreshes, so a slow one just shows next time

export const SHELL_VERSION = "4.0.0-rc.5";

// What the CLI may ask. Each op either sends the engine an event or reads what it shows.
// quit: stops taskbox here (Agent.quit), after the answer is sent.
export function localHandler(a: Agent, h: SetupHost, b: Binding, version: string, u?: Updater, quit: () => void = () => undefined): Handler {
  const viewOf = () => {
    const shown = shownItems(a.model, a.now);
    return {
      ok: true,
      name: a.model.self.name,
      view: a.view(),
      install: a.model.install.state,
      version: a.model.install.version,
      generation: a.model.admission.generation,
      generations: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.generation]] : []))),
      pairing: a.pairing(),
      // Open items and the last day's finished ones, as status sends paired Macs; older: how many it left out,
      // which the items op (taskbox job list --all) reads.
      items: shown.items.map((i) => {
        const reason = waitingFor(a.model, i, a.now);
        return { id: i.id, state: i.state, kind: i.kind, shape: i.shape, from: i.from, since: i.since, ...(reason ? { reason } : {}), ...progressOf(i), ...(i.private ? { private: true } : {}) };
      }),
      ...(shown.older ? { older: shown.older } : {}),
      peerItems: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.items]] : []))),
      peerOlder: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read?.status.older ? [[p.name, p.read.status.older]] : []))),
      services: status(a.model, a.now).services ?? [],
      peerServices: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.services ?? []]] : []))),
      ...(a.model.install.state === "setting-up" ? { steps: steps(a) } : {}),
      notices: a.notices,
      offers: a.model.settings.offers,
      // Quit: the app closes when it sees this, so a quit from the CLI closes it too.
      ...(a.model.facts.quitting ? { quitting: true } : {}),
      ...(u?.restartDue() ? { restartDue: u.restartDue() } : {}),
    };
  };
  return async (req, said, end, take) => {
    // Every answer says which version of the agent gave it: the app and the CLI tell a person when it isn't theirs.
    // restartDue: the app here was replaced, and this agent restarts on that version once no work runs.
    const due = () => u?.restartDue();
    const write = (v: unknown) => said(v && typeof v === "object" && !Array.isArray(v) ? { ...v, agent: version, ...(due() ? { restartDue: due() } : {}) } : v);
    // A person's yes is a proof made by Taskbox.app after Touch ID or the password (person.ts), checked by the agent. "person" is ignored.
    const proof = req.proof && typeof req.proof === "object" ? (req.proof as Proof) : undefined;
    switch (req.op) {
      case "view":
        write(viewOf());
        return end();
      case "watch": {
        // A line each time what it shows changes: all of it, not only the engine's view, so a setting such as
        // No secrets, which changes no row, still reaches the menu.
        let shown = "";
        const send = () => {
          const v = viewOf();
          const text = JSON.stringify(v);
          if (text !== shown) write(v), (shown = text);
        };
        send();
        return a.watch(send);
      }
      case "command": {
        const event = req.event as CommandBody;
        const payload = req.payload as Payload | undefined;
        const token = typeof req.token === "string" ? req.token : undefined;
        const on = typeof req.on === "string" && req.on !== a.model.self.name ? req.on : undefined;
        write(on ? await a.remote(on, event, proof, payload, token) : a.local(event, proof, payload, token));
        return end();
      }
      case "read":
        // Read a paired Mac now rather than at the next 15 s turn: serve --on waits for its URL this way.
        if (typeof req.peer === "string" && a.model.peers[req.peer]?.pairing === "paired") await a.readPeer(req.peer);
        write(viewOf());
        return end();
      case "pair":
        write(await a.pair(String(req.address)));
        return end();
      case "confirm":
        write(a.confirm(String(req.peer), String(req.code), proof));
        return end();
      case "macs": {
        // The tailnet's Macs for Add a Mac and taskbox pair; a Mac without the read says why.
        const paired = Object.values(a.model.peers).filter((p) => p.pairing === "paired").map((p) => p.name);
        const known = { names: paired, addresses: paired.flatMap((n) => (a.shell.addresses[n] ? [a.shell.addresses[n]!] : [])) };
        const read = h.tailnet ? h.tailnet.bind(h) : async () => ({ ok: false as const, why: "unreadable" as const, detail: "" });
        write(await listMacs(read, (address) => a.d.transport.hello(address, MAC_HELLO_MS), known));
        return end();
      }
      case "hello":
        try {
          write({ ok: true, hello: await a.d.transport.hello(String(req.address), 10_000) });
        } catch (e) {
          write({ ok: false, why: `nothing answered at ${req.address}: ${(e as Error).message}` });
        }
        return end();
      case "update": {
        // On a paired Mac: it checks and installs there (updateHere), asked over the mesh.
        const on = typeof req.on === "string" && req.on !== a.model.self.name ? req.on : undefined;
        const check = req.check === true;
        if (!on) write(await updateHere(a, u, { ...(typeof req.from === "string" ? { from: req.from } : {}), check }));
        else {
          const r = await a.remoteOp(on, "update", { check });
          write(r.ok ? { ...r.body, ok: true } : r);
        }
        return end();
      }
      case "rollback": {
        const prev = a.model.install.previous;
        write(prev ? { ...a.local({ type: "update-now", version: prev, verified: true, rollback: true }), version: prev } : { ok: false, why: "no earlier version is kept on this Mac to go back to" });
        return end();
      }
      // Quit: with work running, the person confirms first (force: the app's second button, or --yes).
      case "quit": {
        const ends = quitEnds(a.model);
        const go = !ends.length || req.force === true || !!a.model.facts.quitting;
        write(go ? { ok: true, ends } : { ok: false, confirm: true, why: QUIT_SAYS, ends });
        end();
        if (go) quit();
        return;
      }
      // The person looks: GitHub is read again now, rather than at the next minute's read. Nothing waits for it:
      // what's shown is the last read, with its time, and watch (the app's menu) shows the new one when it lands.
      case "recheck":
        void resumeNeeds(a, h, a.now, ["github"]).catch((e) => a.d.log(`bug: judging what a service needs: ${(e as Error).message}`));
        write({ ok: true });
        return end();
      case "setup":
        write(await setupPass(a, h, b, version, { ...(req.offers ? { offers: req.offers as Offers } : {}), ...(req.account === true ? { account: true } : {}), ...(req.tailscale === "install" || req.tailscale === "later" ? { tailscale: req.tailscale } : {}) }, proof));
        // What the services need starts now, not at the next turn: Tart downloads while the person reads on.
        void resumeNeeds(a, h, a.now).catch((e) => a.d.log(`bug: judging what a service needs: ${(e as Error).message}`));
        return end();
      default:
        return work(a, req, write, end, take);
    }
  };
}

// taskbox update, here or asked by a paired Mac: the newest release on this Mac's channel (or the release
// folder given) checked and staged, then installed once no work runs. Set up, the engine installs it (I4);
// partway through setup the updater swaps it in itself (Updater.replaced).
export async function updateHere(a: Agent, u: Updater | undefined, o: { from?: string; check?: boolean } = {}): Promise<Record<string, unknown>> {
  if (!u) return { ok: false, why: `taskbox on ${a.model.self.name} isn't running from its installed app, so it doesn't update itself. Install it from its pkg` };
  const s = o.from ? await u.stage(o.from) : await u.check();
  if (!s.ok) return s;
  if ("none" in s) return { ok: true, none: s.none };
  if (o.check) return { ok: true, ready: s.version };
  if (a.model.install.state === "setting-up") return u.soon(s.version), { ok: true, version: s.version, setup: true };
  return { ...a.local({ type: "update-now", version: s.version, verified: true }), version: s.version };
}

// A paired Mac's taskbox update waits this long for the answer, under the 20 s a request to another Mac has: a
// download that takes longer goes on, and says how it ended in this Mac's notices.
export const UPDATE_ANSWER_MS = 15_000;

// The run loop's reads and bytes: code sent ahead of a job, an item's log and outputs, the checks and this Mac's
// log. Each acts here, or on the paired Mac named in on.
function work(a: Agent, req: Record<string, unknown>, write: (v: unknown) => void, end: () => void, take: (sink: (b: Uint8Array) => void) => void): Promise<void> | void {
  const on = typeof req.on === "string" && req.on !== a.model.self.name ? req.on : undefined;
  const done = (v: unknown) => (write(v), end());
  switch (req.op) {
    case "upload": {
      const size = Number(req.size);
      const sha = String(req.sha256);
      const inc = a.incoming(a.model.self.name, size, sha);
      if (typeof inc === "string") return done({ ok: false, why: inc });
      return new Promise<void>((resolve) => {
        take((b) => {
          inc.write(b);
          if (!inc.done) return;
          const why = inc.finish();
          if (why) return resolve(done({ ok: false, why }));
          if (!on) return resolve(done({ ok: true }));
          void a.forward(on, sha, size).then((r) => resolve(done(r)));
        });
      });
    }
    case "logs": {
      const id = String(req.id);
      const offset = Number(req.offset ?? 0);
      const streams = req.streams === true;
      if (!on) return done(a.logOf(id, offset, a.model.self.name, streams));
      return a.remoteLog(on, id, offset, streams).then(done);
    }
    case "outputs": {
      const id = String(req.id);
      return (on ? a.fetchOutputs(on, id) : Promise.resolve(a.outputsOf(id))).then(done);
    }
    // They arrived where the person asked: a private job's leave the Mac that ran it.
    case "outputs-got": {
      const id = String(req.id);
      return (on ? a.remoteOp(on, "outputs-got", { id }) : Promise.resolve(a.outputsGot(id))).then((r) => done(r.ok ? { ok: true } : r));
    }
    case "checks":
      return checks(a, on).then((r) => done(r.ok ? { ...r, lines: checkLines(r.name, r.failing, r.offered) } : r));
    // This Mac's own log, or a paired Mac's: its last lines, since sinceMs ago, or after offset (a follow).
    case "log": {
      const want: LogWant = typeof req.sinceMs === "number" ? { since: a.now - req.sinceMs } : typeof req.offset === "number" ? { offset: req.offset } : { lines: 100 };
      if (!on) {
        const r = a.ownLog(want);
        return done({ ok: true, tail: r.text, end: r.end, ...(r.cut ? { cut: true } : {}) });
      }
      return a.peerLog(on, want).then((r) => done(r.ok ? { ok: true, tail: r.text, end: r.end, ...(r.cut ? { cut: true } : {}) } : r));
    }
    case "restart":
      return (async () => {
        const now = req.now === true;
        const r = on ? await a.remoteOp(on, "restart", { now }) : a.restart(a.model.self.name, now);
        if (!r.ok) return done(r);
        done({ ok: true, said: "said" in r ? r.said : String(r.body.said ?? "") });
      })();
    case "report":
      return report(a, on, typeof req.by === "string" ? req.by.slice(0, 80) : undefined).then(done);
    // Diagnostics, here or on the paired Mac named (docs/diagnose.md).
    case "about":
      return (async () => {
        const r = on ? await a.remoteOp(on, "about") : { ok: true as const, body: { about: await a.about() } };
        if (!r.ok) return done(r);
        const about = r.body.about as About | undefined;
        if (!about || typeof about !== "object" || typeof about.name !== "string" || !about.install || !about.launchd) return done({ ok: false, why: `${on} answered an about taskbox can't read` });
        done({ ok: true, about, lines: aboutLines(about) });
      })();
    // Jobs older than status carries, here or on the paired Mac named: a page at a time, or the one id asks for.
    case "items":
      return (async () => {
        const q = historyQuery(req);
        const r = on ? await a.remoteOp(on, "items", { ...q }) : { ok: true as const, body: history(a.model, a.now, q) };
        if (!r.ok) return done(r);
        const next = r.body.next as { since?: unknown; id?: unknown } | undefined;
        done({ ok: true, name: on ?? a.model.self.name, items: Array.isArray(r.body.items) ? r.body.items : [], ...(next && typeof next.since === "number" && typeof next.id === "string" ? { next } : {}) });
      })();
    case "vms":
      return (async () => {
        const r = on ? await a.remoteOp(on, "vm-list") : { ok: true as const, body: { vms: await a.vms() } };
        if (!r.ok) return done(r);
        done({ ok: true, name: on ?? a.model.self.name, vms: Array.isArray(r.body.vms) ? r.body.vms : [] });
      })();
    case "vm-stop":
      return (async () => {
        const vm = String(req.vm ?? "");
        const r = on ? await a.remoteOp(on, "vm-stop", { vm }) : await a.stopVm(vm);
        if (!r.ok) return done(r);
        done({ ok: true, said: "said" in r ? r.said : String(r.body.said ?? "") });
      })();
    default:
      return done({ ok: false, why: `taskbox's background process doesn't take ${String(req.op)}` });
  }
}

// taskbox check: this Mac's checks, or a paired Mac's read now (not the last 15 s read).
async function checks(a: Agent, on: string | undefined): Promise<{ ok: true; name: string; failing: string[]; offered: OfferRow[] } | { ok: false; why: string }> {
  if (!on) return { ok: true, name: a.model.self.name, failing: a.model.facts.failing, offered: offerRows(a.model) };
  if (a.model.peers[on]?.pairing !== "paired") return { ok: false, why: `${a.model.self.name} isn't paired with ${on}: taskbox pair ${on}` };
  const why = await a.readPeer(on);
  const read = a.model.peers[on]?.read;
  if (why || !read) return { ok: false, why: `${on} didn't answer just now: ${why ?? "no reply"}. taskbox status shows when it last did` };
  return { ok: true, name: on, failing: read.status.failing, offered: [] };
}

// taskbox report: about, check, vm list, the log's last lines and the versions, for this Mac or a paired one,
// in one file here. A part that can't be read says why; the rest is still there. Nothing is sent anywhere.
async function report(a: Agent, on: string | undefined, by?: string): Promise<Record<string, unknown>> {
  const me = a.model.self.name;
  const mac = on ?? me;
  const part = (r: { ok: true; lines: string[] } | { ok: false; why: string }): Part => (r.ok ? { lines: r.lines } : { why: r.why });
  const [about, check, vms, log] = await Promise.all([
    (on ? a.remoteOp(on, "about") : a.about().then((x) => ({ ok: true as const, body: { about: x } }))).then((r) => {
      if (!r.ok) return part(r);
      const x = r.body.about as About | undefined;
      return x && typeof x.name === "string" && x.install && x.launchd ? { lines: aboutLines(x) } : { why: `${mac} answered an about taskbox can't read` };
    }),
    checks(a, on).then((r) => part(r.ok ? { ok: true, lines: checkLines(r.name, r.failing, r.offered) } : r)),
    (on ? a.remoteOp(on, "vm-list") : a.vms().then((v) => ({ ok: true as const, body: { vms: v } }))).then((r) => part(r.ok ? { ok: true, lines: vmLines(mac, Array.isArray(r.body.vms) ? (r.body.vms as VmLine[]) : []) } : r)),
    (on ? a.peerLog(on, { lines: 300 }) : Promise.resolve({ ok: true as const, ...a.ownLog({ lines: 300 }) })).then((r) => part(r.ok ? { ok: true, lines: r.text ? r.text.split("\n") : ["(empty)"] } : r)),
  ]);
  const versions = [
    `${me} (made here): taskbox ${a.d.version}${by ? `, asked by ${by}` : ""}`,
    ...Object.values(a.model.peers).filter((p) => p.pairing === "paired").map((p) => `${p.name}: ${p.read ? `taskbox ${p.read.status.version}, read ${new Date(p.read.at).toISOString().slice(11, 16)} UTC` : "not read yet"}`),
  ];
  const text = a.secretless(reportText({ mac, madeOn: me, at: a.now, versions, about, check, vms, log }));
  try {
    const path = saveReport(join(dirname(a.d.paths.log), "reports"), mac, a.now, text);
    return { ok: true, path, text };
  } catch (e) {
    return { ok: false, why: `taskbox couldn't save the report: ${(e as Error).message}. Check there's free space, then try again` };
  }
}

// Everything the background process is made of. runAgent passes the real ones; tests pass temp folders, a
// test key, a fake Mac and loopback.
export interface ShellParts {
  paths: Paths;
  clock: Clock;
  uid: number;
  key: DeviceKey;
  person?(): string | undefined; // this Mac's person key, once Taskbox.app has made it
  host: Host & SetupHost & { name(): Promise<string>; tailnetAddress(): string | undefined };
  executors: Executor[];
  transport: Transport;
  binding: Binding;
  unregister(): Promise<void>;
  log(line: string): void;
  peerPort?: number;
  allow?: Allow; // who may talk to this Mac: the tailnet, unless a test says otherwise
  version?: string;
  updater?: Updater;
  about?(): Promise<MacPart>; // what taskbox about reads from this Mac (about.ts)
  restart?(): void; // taskbox restart: ends this process cleanly, and launchd starts it again
  made?(a: Agent): void; // the agent, before it starts: the updater reads its model from the first act
  // After Quit has stopped everything: the process exits 0, so launchd leaves it stopped (taskbox quit).
  exit?(): void;
}

// Starts the agent, the CLI's socket and the listener for other Macs, which follows the tailnet address.
export async function startShell(p: ShellParts): Promise<{ agent: Agent; peerPort(): number | undefined; stop(): void }> {
  const notify = (t: string) => p.log(`notice: ${t}`);
  const version = p.version ?? SHELL_VERSION;
  const u = p.updater;
  let made: Agent | undefined;
  const notice = (t: string) => (made ? made.notice(t) : notify(t));
  const agent = new Agent({
    paths: p.paths, clock: p.clock, self: { name: await p.host.name(), uid: p.uid }, version, key: p.key, ...(p.person ? { person: p.person } : {}), host: p.host, transport: p.transport, executors: p.executors,
    lifecycle: lifecycle({ paths: p.paths, unregister: p.unregister, log: p.log, notify: notice, ...(u ? { updater: u } : {}) }), notify, log: p.log,
    ...(u ? { vet: (c) => u.vet(c) } : {}),
    ...(p.about ? { about: p.about } : {}),
    ...(p.restart ? { restart: p.restart } : {}),
    update: async (o) => {
      const go = updateHere(made!, u, o).catch((e: Error) => ({ ok: false, why: `${e.message}. This is ${BUG}` }));
      const r = await within(p.clock, go, UPDATE_ANSWER_MS);
      if (r) return r;
      void go.then((x) => !x.ok && made!.notice(`taskbox update, asked from another Mac: ${String(x.why)}`));
      return { ok: true, checking: true };
    },
  });
  made = agent;
  p.made?.(agent);
  await u?.init();
  await agent.start();
  u?.afterStart();
  let quitting = false;
  const quit = () => {
    if (quitting) return;
    quitting = true;
    void agent.quit().catch((e) => p.log(`bug: quitting: ${(e as Error).message}`)).finally(() => {
      p.log(`taskbox ${version} quit`);
      stop();
      p.exit?.();
    });
  };
  const local = listen(p.paths.socket, p.uid, localHandler(agent, p.host, p.binding, version, u, quit), p.log);
  const peers = peerListener(agent, () => p.host.tailnetAddress(), { ...(p.peerPort !== undefined ? { port: p.peerPort } : {}), ...(p.allow ? { allow: p.allow } : {}), log: p.log });
  peers.sync();
  const unsync = p.clock.every(TURN_MS, () => {
    peers.sync();
    void resumeSetup(agent, p.host, p.binding, version).catch((e) => p.log(`bug: judging setup's steps: ${(e as Error).message}`));
    void resumeNeeds(agent, p.host, p.clock.now()).catch((e) => p.log(`bug: judging what a service needs: ${(e as Error).message}`));
  });
  p.log(`taskbox ${version} started as ${agent.model.self.name}`);
  const stop = () => {
    unsync();
    agent.stop();
    local.stop(true);
    peers.stop();
  };
  return { agent, peerPort: () => peers.port, stop };
}

// The LaunchAgent's process, put together from this Mac's real parts.
// exe: the engine's own file, as bin.ts read it. A dev build updates nothing: the updater and its rescue act on
// the installed app.
export async function runAgent(exe: string): Promise<never> {
  const home = homedir();
  const paths = pathsFor(home);
  const uid = process.getuid!();
  mkdirSync(dirname(paths.log), { recursive: true });
  const log = (l: string) => appendFileSync(paths.log, `${new Date(realClock.now()).toISOString()} ${l}\n`);
  // Its app gone, or not the installed one: it stops cleanly and stays stopped; the app starts it again (placement.ts).
  let shell: Awaited<ReturnType<typeof startShell>> | undefined;
  let leaving = false;
  const watchBundle = async () => {
    const why = vanished(exe, DEV, existsSync);
    if (!why || leaving) return;
    leaving = true;
    log(why);
    // What it runs is ended first: a job or VM left behind would belong to a bundle that is gone.
    await shell?.agent.halt("its app is gone").catch((e) => log(`bug: stopping its work: ${(e as Error).message}`));
    process.exit(0);
  };
  void watchBundle();
  realClock.every(10_000, () => void watchBundle());
  const store = join(paths.dir, "app");
  // The first act, before the state is read: a new version that keeps failing to start puts the old one back.
  if (!DEV && (await rescue({ run: realRun, app: APP, store, marker: paths.marker, version: SHELL_VERSION, now: realClock.now() })) === "restart") {
    log(`v${SHELL_VERSION} didn't prove itself after several starts: the previous version is back in place`);
    process.exit(RESTART_EXIT);
  }
  let agent: Agent | undefined;
  const offers = () => agent?.model.settings.offers ?? { vm: false, host: false, github: false, noSecrets: false, ask: false };
  const paired = () => Object.values(agent?.model.peers ?? {}).filter((x) => x.pairing === "paired").length;
  let runnersHere = false;
  const tools = {
    tart: () => ensureTart({ run: realRun, fetch: (u, i) => fetch(u, i), support: paths.dir }),
    // Read from GitHub each time, then the pinned actions runners, fetched like Tart once per start.
    github: async (progress?: (r: { state: "doing"; detail: string }) => void) => {
      const g = await proveGithub(realGithubSys, paths.dir);
      if (g.state !== "done") return { state: g.state, detail: g.detail };
      await hub.recheck();
      if (runnersHere) return g;
      progress?.({ state: "doing", detail: `${g.detail}; getting GitHub's actions runners` });
      const r = await ensureRunners({ fetch: (u, i) => fetch(u, i), support: paths.dir });
      runnersHere = r.ok;
      return r.ok ? g : { state: "failed" as const, detail: r.why };
    },
    tailscale: { open: () => openTailscale({ run: realRun, fetch: (u, i) => fetch(u, i), support: paths.dir, exists: existsSync }), up: () => dropInstaller(paths.dir) },
  };
  const hub = new GithubHub({ sys: realGithubSys, support: paths.dir, log });
  const base = realHost(realRun, home, offers, paired, realClock.now, softnetReady, tools);
  let updater: Updater | undefined;
  const host = { ...base, facts: async () => {
    const f = await base.facts();
    return { ...f, failing: [...(f.failing ?? []), ...(updater?.failing() ?? []), ...hub.failing()] };
  } };
  const key = await enclaveKey(realRun, paths.key, { uid, clock: realClock, log });
  if ("why" in key) {
    log(`taskbox can't start: ${key.why}. This is ${BUG}.`);
    process.exit(1);
  }
  const person = () => readPersonKey(paths.key);
  // Only the pinned Tart that setup downloaded, by its full path. VM work waits on the softnet check until the
  // pkg's Softnet is in place. GitHub's runners come with Connect GitHub.
  const work = workExecutors({
    procs: realProcs(realClock),
    tart: { bin: tartPath(paths.dir), home, softnet: SOFTNET },
    uid,
    state: join(paths.dir, "work"),
    noSecrets: () => offers().noSecrets,
    hub,
  });
  const restart = () => {
    shell?.stop();
    process.exit(RESTART_EXIT);
  };
  if (!DEV) updater = new Updater({
    run: realRun, fetch: (u, i) => fetch(u, i), clock: realClock, app: APP, store, marker: paths.marker, version: SHELL_VERSION, pinned: EMBEDDED["signers/allowed_signers"], team: TEAM,
    log, notify: (t) => (agent ? agent.notice(t) : log(`notice: ${t}`)), restart,
    probe: async () => {
      await base.facts();
      const o = offers();
      if (!(o.vm || o.github)) return undefined;
      const t = await tools.tart();
      return !t.ok ? `Tart: ${t.why}` : softnetReady() ? undefined : "Softnet isn't in place";
    },
    model: () => agent!.model,
    fact: (f) => void agent?.fact(f),
  });
  try {
    shell = await startShell({
      paths, clock: realClock, uid, key, person, host, executors: [work.host, work.vm], transport: httpTransport(realClock), binding: fileBinding(paths.binding),
      unregister: () => unregisterViaApp({ run: realRun, app: DEV ? bundleOf(exe) ?? "" : APP }, log), log, updater, made: (a) => void (agent = a), exit: () => process.exit(0),
      // Only under launchd, which starts it again (KeepAlive); run by hand, it would only stop.
      ...(process.env.XPC_SERVICE_NAME === LABEL ? { restart } : {}),
      // A dev build is its own app, with no pkg and no CLI link: its CLI is the engine inside it (dev.ts).
      about: () =>
        readMac({
          run: realRun, uid, exe, label: LABEL, identity: DEV ? "dev" : "release", app: DEV ? bundleOf(exe) ?? "" : APP, cli: DEV ? exe : CLI_LINK,
          ...(DEV ? {} : { pkgId: "is.seams.taskbox", kept: async () => (await copies(realRun, store)).map((c) => c.version) }),
          tart: { path: tartPath(paths.dir), version: TART_PIN.version }, softnet: softnetReady, tailscale: () => base.tailscale(), address: () => base.tailnetAddress(),
        }),
    });
  } catch (e) {
    log(`taskbox can't start: ${(e as Error).message}. This is ${BUG}; the state file is left as it is.`);
    process.exit(1);
  }
  agent = shell.agent;
  // GitHub jobs: one warm runner VM of each kind waits while they're offered (hub.ts).
  realClock.every(TURN_MS, () => void hub.probe().then(() => { for (const f of keepWarm(agent!.model, hub)) agent!.fact(f); }, (e) => log(`bug: GitHub runners: ${(e as Error).message}`)));
  if (updater) realClock.every(TURN_MS, () => void updater!.replaced().catch((e) => log(`bug: checking the app here: ${(e as Error).message}`)));
  if (updater) checkOnSchedule(updater, realClock, log);
  const stop = () => {
    shell!.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return new Promise<never>(() => {});
}
