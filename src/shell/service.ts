// The background process put together: the agent, the local socket for the CLI, and the port for other
// Macs. runAgent is what the LaunchAgent starts (taskbox agent run).
import { say } from "../copy/copy.ts";
import { existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { type Clock, realClock, Ticker } from "./clock.ts";
import { realRun } from "./run.ts";
import { busyWith, type Code, history, historyQuery, type ItemSpec, machineId, nameOf, place, type NeedRec, type OfferRow, offerRows, type Offers, progressOf, QUIT_SAYS, quitEnds, shownItems, status, waitingFor } from "../engine/index.ts";
import { Agent, type CommandBody, type Host, TURN_MS, type Transport } from "./agent.ts";
import type { Executor, Payload } from "./effects.ts";
import { keptHello, listMacs, resolve } from "./machines.ts";
import { realHost, SOFTNET, type SetupHost, softnetReady } from "./host.ts";
import { appPersonKey, type DeviceKey, enclaveKey, PersonReader, personFailing } from "./keys.ts";
import { type Handover, HANDOVER_FILES } from "./handover.ts";
import type { Proof } from "./person.ts";
import { CLI_LINK, LABEL, unregisterViaApp } from "./launchagent.ts";
import { lifecycle } from "./lifecycle.ts";
import type { DataDeps } from "./remove-data.ts";
import { Tart } from "./work/tart.ts";
import { httpTransport, peerListener } from "./net.ts";
import type { Reach } from "./network.ts";
import { tailscaleNetwork } from "./tailnet.ts";
import { directNetwork } from "./direct.ts";
import { Bonjour, Openers, spawnHelper } from "./bonjour.ts";
import { LocalNetwork, udpProbe } from "./lan.ts";
import { PAIR_WINDOW_MS } from "./peer.ts";
import { lookup } from "node:dns/promises";
import { PEER_PORT } from "./wire.ts";
import { statementOf, TLS_FILE, tlsIdentity, type TlsIdentity } from "./tls.ts";
import { type Handler, listen } from "./socket.ts";
import { type CallerCheck, callerCheck } from "./security.ts";
import { type Binding, fileBinding, resumeNeeds, resumeSetup, setupPass, steps, wholeMacAccount } from "./setup.ts";
import { type Paths, pathsFor } from "./store.ts";
import { HostWatch, HostWork, hostClient, realProcs, workExecutors } from "./work/index.ts";
import { APP, type AppTrust } from "./update/app.ts";
import { DEV } from "./dev.ts";
import { bundleOf, vanished } from "./placement.ts";
import { checkNow, dropOldUpdater, Restarter } from "./update/restart.ts";
import { ensureTart, TART_PIN, tartPath } from "./setup/tart.ts";
import { type About, aboutLines, type MacPart, readMac } from "./about.ts";
import { agentLog, checkLines, type Log, type LogWant, type Part, reportText, saveReport, type VmLine, vmLines } from "./diagnose.ts";
import { type Connector, githubConnector, proveGithub, realGithubSys } from "./setup/github.ts";
import { ensureRunners, GithubHub, keepWarm } from "./hub.ts";
import { dropInstaller, openTailscale } from "./setup/tailscale.ts";

// launchd starts the agent again only after an exit that isn't 0 (the plist's KeepAlive: SuccessfulExit false):
// a crash, or this, when it restarts on purpose. 0 is a stop that lasts: Quit, until Taskbox opens or next login.
export const RESTART_EXIT = 75;
const MAC_HELLO_MS = 3_000; // each listed Mac's hello: the sheet refreshes, so a slow one just shows next time
const MACS_WAIT_MS = 4_000; // a macs read's hellos, in all

export const SHELL_VERSION = "4.0.0-rc.10";

// What the CLI may ask. Each op either sends the engine an event or reads what it shows.
// quit: stops taskbox here (Agent.quit), after the answer is sent.
// What the CLI follows of GitHub's connection: its state, its words and the org it is for. Never the connect's attempt.
const githubOf = (g: NeedRec) => ({ state: g.state, ...(g.detail ? { detail: g.detail } : {}), ...(g.org ? { org: g.org } : {}) });

// The requests only Taskbox.app sends: a person's yes (a proof, which only the app makes, after Touch ID or the
// password), its answer to an ask from the command line, and how its update check went. The socket takes them only
// from Taskbox.app, by code signature (socket.ts Gate); every other request, from any process of this user.
export const fromAppOnly = (req: Record<string, unknown>): boolean => req.proof !== undefined || req.op === "answer-ask" || req.op === "update-said";

// Who has Add a Mac open: the app, or one taskbox pair by its pid; a caller that doesn't say is one opener.
const openerOf = (req: Record<string, unknown>): string => (typeof req.opener === "string" ? req.opener.slice(0, 64) : "");

// The machine a request names (on: an id or a name), or none for this one; why: none such, or two by that name.
function onOf(a: Agent, on: unknown): { on?: string } | { why: string } {
  if (typeof on !== "string") return {};
  const r = resolve(a.model, on);
  return "why" in r ? r : r.id === a.model.self.id ? {} : { on: r.id };
}
// A command naming a machine here by name (taskbox unpair, pair cancel) names it by id: the one machine not
// released with that name. Two with one name stay as typed, and the engine says it knows none such.
function peerById(a: Agent, e: CommandBody): CommandBody {
  if (!("peer" in e) || typeof e.peer !== "string" || a.model.machines[e.peer]) return e;
  const hits = Object.values(a.model.machines).filter((p) => p.state !== "released" && p.name.toLowerCase() === (e.peer as string).toLowerCase());
  return hits.length === 1 ? ({ ...e, peer: hits[0]!.id } as CommandBody) : e;
}
// Each machine's name by its id, for the words shown: this one's, each paired one's, and those their reads name.
const namesOf = (a: Agent): Record<string, string> => {
  const names: Record<string, string> = {};
  for (const p of Object.values(a.model.machines)) Object.assign(names, p.read?.status.names);
  for (const p of Object.values(a.model.machines)) names[p.id] = p.name;
  return { ...names, [a.model.self.id]: a.model.self.name };
};

export function localHandler(a: Agent, h: SetupHost, b: Binding, version: string, u?: Restarter, quit: () => void = () => undefined): Handler {
  // Add a Mac's hellos, each address's kept a while (macs.ts keptHello).
  const hello = keptHello((address) => a.d.transport.hello(address, MAC_HELLO_MS), () => a.now);
  const viewOf = () => {
    const shown = shownItems(a.model, a.now);
    return {
      ok: true,
      id: a.model.self.id,
      name: a.model.self.name,
      names: namesOf(a),
      view: a.view(),
      install: a.model.install.state,
      version: a.model.install.version,
      generation: a.model.admission.generation,
      generations: Object.fromEntries(Object.values(a.model.machines).flatMap((p) => (p.read ? [[p.id, p.read.status.generation]] : []))),
      pairing: a.pairing(),
      // Open items and the last day's finished ones, as status sends paired Macs; older: how many it left out,
      // which the items op (taskbox job list --all) reads.
      items: shown.items.map((i) => {
        const reason = waitingFor(a.model, i, a.now);
        return { id: i.id, state: i.state, kind: i.kind, shape: i.shape, from: i.from, since: i.since, ...(reason ? { reason } : {}), ...progressOf(i), ...(i.private ? { private: true } : {}) };
      }),
      ...(shown.older ? { older: shown.older } : {}),
      peerItems: Object.fromEntries(Object.values(a.model.machines).flatMap((p) => (p.read ? [[p.id, p.read.status.items]] : []))),
      peerOlder: Object.fromEntries(Object.values(a.model.machines).flatMap((p) => (p.read?.status.older ? [[p.id, p.read.status.older]] : []))),
      services: status(a.model, a.now).services ?? [],
      peerServices: Object.fromEntries(Object.values(a.model.machines).flatMap((p) => (p.read ? [[p.id, p.read.status.services ?? []]] : []))),
      ...(a.model.install.state === "setting-up" ? { steps: steps(a) } : {}),
      notices: a.notices,
      offers: a.model.settings.offers,
      caps: a.model.settings.caps,
      // GitHub's connection as the engine has it: the connect under way, or the last read (taskbox connect github).
      github: githubOf(a.model.settings.needs.github),
      // A change the command line asked for that needs the person here: Taskbox asks them, and answers.
      ...(a.asking ? { asking: a.asking } : {}),
      // Quit: the app closes when it sees this, so a quit from the CLI closes it too.
      ...(a.model.facts.quitting ? { quitting: true } : {}),
      ...(u?.restartDue() ? { restartDue: u.restartDue() } : {}),
      // The last update check failed: status says so, with what to do (it was silent).
      ...(a.updateSaid?.state === "failed" ? { updateFailed: a.updateSaid } : {}),
    };
  };
  let watched: { n: number; v: ReturnType<typeof viewOf>; text: string } | undefined;
  return async (req, said, end, take, peer) => {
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
        // No secrets, which changes no row, still reaches the menu. Every watcher shares one view of each change.
        let shown = "";
        const send = (fresh = false) => {
          if (fresh || watched?.n !== a.changes) {
            const v = viewOf();
            watched = { n: a.changes, v, text: JSON.stringify(v) };
          }
          if (watched.text !== shown) write(watched.v), (shown = watched.text);
        };
        send(true);
        // Taskbox.app's own watch says so: while one is open, Taskbox is, and it checks for updates.
        const app = req.app === true;
        if (app) a.appOpen++;
        // Its pid, from the connection, once the caller check says it is Taskbox.app: taskbox reads its memory
        // and uptime by it (telemetry.ts), so the app needs no timer of its own.
        const counted = app && peer?.pid && peer.app() ? a.appWatch(peer.pid) : undefined;
        const stop = a.watch(() => send());
        return () => {
          stop();
          counted?.();
          if (app) a.appOpen--;
        };
      }
      // Taskbox says how its update check went (Updates.swift).
      case "update-said":
        write(a.saidUpdate(req));
        return end();
      case "command": {
        const event = peerById(a, req.event as CommandBody);
        const payload = req.payload as Payload | undefined;
        const token = typeof req.token === "string" ? req.token : undefined;
        const t = onOf(a, req.on);
        if ("why" in t) write({ ok: false, why: t.why });
        else write(t.on ? await a.remote(t.on, event, proof, payload, token) : a.local(event, proof, payload, token));
        return end();
      }
      // Where work with no machine named goes (place): here if it can start here now, else the ready machine with
      // the most room. run asks before it sends the code.
      case "place": {
        const { id, why } = place(a.model, req.spec as ItemSpec, a.now);
        write({ ok: true, id, name: nameOf(a.model, id), ...(why ? { why } : {}) });
        return end();
      }
      case "read": {
        // Read a paired Mac now rather than at the next 15 s turn: serve --on waits for its URL this way.
        const t = onOf(a, req.peer);
        if (!("why" in t) && t.on) await a.readPeer(t.on);
        write(viewOf());
        return end();
      }
      case "pair":
        write(await a.pair(String(req.address)));
        return end();
      case "confirm":
        write(a.confirm(String(req.peer), String(req.code), proof));
        return end();
      // The command line asks Taskbox for the person's yes, and waits for it; Taskbox answers with answer-ask.
      // The whole-Mac account comes by its name, as the person typed it: the account it is on this Mac, or why not.
      case "ask-person": {
        const ev = req.event as CommandBody | undefined;
        // Setup's two choices on one yes: what it offers, with the whole-Mac account by name (BOTH).
        if (ev?.type === "set-offers" && typeof req.wholeMac === "string") {
          const pick = await wholeMacAccount(a, h, req.wholeMac);
          if ("why" in pick) write({ ok: false, why: pick.why });
          else write(await a.askPerson(ev, pick));
          return end();
        }
        if (ev?.type === "set-whole-mac" && ev.account) {
          const pick = await wholeMacAccount(a, h, String(ev.account.name));
          if ("why" in pick) write({ ok: false, why: pick.why });
          else write(await a.askPerson({ type: "set-whole-mac", account: pick }));
          return end();
        }
        write(await a.askPerson(req.event as CommandBody));
        return end();
      }
      case "answer-ask":
        write(a.answerAsk(String(req.id), proof, typeof req.why === "string" ? req.why : undefined));
        return end();
      case "macs": {
        // The network's Macs for Add a Mac and taskbox pair; a Mac without the read says why.
        const paired = Object.values(a.model.machines).filter((p) => p.state === "ready");
        const known = { names: paired.map((p) => p.name), addresses: paired.flatMap((p) => (a.shell.addresses[p.id] ? [a.shell.addresses[p.id]!] : [])) };
        // The Macs found nearby only on a Mac that has no Tailscale or chose Without Tailscale: one whose Tailscale is
        // signed out or quit shows Tailscale's word, and starts no Bonjour.
        const withoutTailscale = a.model.install.setup.tailscale.state === "skipped";
        const read = h.nearby ? () => h.nearby!({ withoutTailscale }) : async () => ({ ok: false as const, why: "unreadable" as const, detail: "" });
        // Add a Mac (or taskbox pair) is open: this Mac takes direct asks for a while, and shows what to type on
        // the other Mac to reach it.
        a.peers.openToPairing();
        const here = a.peers.tls ? h.directAddress?.() : undefined;
        // On the direct path, until macOS allows it: the one line saying why macOS will ask (lan.ts).
        const lan = a.peers.tls ? h.lan?.() : undefined;
        // The hellos wait at most MACS_WAIT_MS in all: a slow one shows at the next read.
        const stop = new AbortController();
        const list = await listMacs(read, hello, known, a.d.clock.sleep(MACS_WAIT_MS, stop.signal)).finally(() => stop.abort());
        write({ ...list, ...(here ? { here } : {}), ...(lan ? { lan } : {}) });
        // Then, with that line shown, Bonjour looks for Macs on this network (bonjour.ts), and the next read lists
        // them: only when the list is the direct path's.
        if (list.ok && list.local) h.discover?.(openerOf(req));
        return end();
      }
      // Add a Mac closed (or taskbox pair is done): Bonjour stops now, not when the pairing window ends, unless
      // another is still open.
      case "macs-closed":
        h.undiscover?.(openerOf(req));
        write({ ok: true });
        return end();
      // Check tls-key's fix, from its button in Taskbox or taskbox tls reset.
      case "new-tls-key":
        write(h.newTlsKey ? h.newTlsKey() : { ok: false, why: say("tls.key-fine") });
        return end();
      // The person is adding this Mac (Add a Mac, taskbox pair): on the direct path the first dial may bring up
      // macOS's Local Network alert, and waits for their Allow (lan.ts).
      case "hello": {
        const address = String(req.address);
        const go = () => a.d.transport.hello(address, 10_000);
        try {
          write({ ok: true, hello: await (h.dialDirect ? h.dialDirect(address, go, () => peer?.closed?.() === true) : go()) });
        } catch (e) {
          const lan = (e as { code?: unknown }).code === "LOCAL_NETWORK";
          write({ ok: false, why: lan ? (e as Error).message : say("service.nothing-answered", { address, why: (e as Error).message }), ...(lan ? { code: "local-network" } : {}) });
        }
        return end();
      }
      case "update": {
        // Here, or on a paired Mac asked over the mesh: Taskbox's Sparkle checks now (updateHere).
        const t = onOf(a, req.on);
        const on = "why" in t ? undefined : t.on;
        if ("why" in t) write({ ok: false, why: t.why });
        else if (!on) write(await a.d.update!());
        else {
          const r = await a.remoteOp(on, "update", {});
          write(r.ok ? { ...r.body, ok: true } : r);
        }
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
      // Remove's choice: taskbox's VMs and images, with sizes, and what in ~/.tart isn't taskbox's.
      case "remove-plan":
        write(a.d.lifecycle.plan ? { ok: true, ...(await a.d.lifecycle.plan()) } : { ok: false, why: say("remove.data-unread") });
        return end();
      case "recheck":
        h.recheckPerson?.();
        void resumeNeeds(a, h, a.now, ["github"]).catch((e) => a.d.log(say("log.bug", { what: say("what.service-needs"), why: (e as Error).message }), "bug"));
        write({ ok: true });
        return end();
      case "setup":
        write(await setupPass(a, h, b, version, { ...(req.offers ? { offers: req.offers as Offers } : {}), ...(req.account === true ? { account: true } : {}), ...(typeof req.wholeMac === "string" ? { wholeMac: req.wholeMac } : {}), ...(req.addUser === true ? { addUser: true } : {}), ...(req.tailscale === "install" || req.tailscale === "later" ? { tailscale: req.tailscale } : {}) }, proof));
        // What the services need starts now, not at the next turn: Tart downloads while the person reads on.
        void resumeNeeds(a, h, a.now).catch((e) => a.d.log(say("log.bug", { what: say("what.service-needs"), why: (e as Error).message }), "bug"));
        return end();
      default:
        return work(a, req, write, end, take);
    }
  };
}

// The run loop's reads and bytes: code sent ahead of a job, an item's log and outputs, the checks and this Mac's
// log. Each acts here, or on the paired Mac named in on.
function work(a: Agent, req: Record<string, unknown>, write: (v: unknown) => void, end: () => void, take: (sink: (b: Uint8Array) => void) => void): Promise<void> | void {
  const done = (v: unknown) => (write(v), end());
  const t = onOf(a, req.on);
  if ("why" in t) return done({ ok: false, why: t.why });
  const on = t.on;
  const onName = on && nameOf(a.model, on);
  switch (req.op) {
    case "upload": {
      const size = Number(req.size);
      const sha = String(req.sha256);
      const inc = a.incoming(a.model.self.id, size, sha);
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
      const wait = Number(req.wait ?? 0);
      return (on ? a.remoteLog(on, id, offset, streams, wait) : a.logWhen(id, offset, a.model.self.id, streams, wait)).then(done);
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
      return checks(a, on).then((r) => done(r.ok ? { ...r, lines: checkLines(r.name, r.failing, r.offered, r.fileVault, {}, r.stuck) } : r));
    // This Mac's own log, or a paired Mac's: its last lines, since sinceMs ago, or after offset (a follow); as text,
    // or json: a JSON line each.
    case "log": {
      const want: LogWant = typeof req.sinceMs === "number" ? { since: a.now - req.sinceMs } : typeof req.offset === "number" ? { offset: req.offset } : { lines: 100 };
      const json = req.json === true;
      if (!on) {
        const r = a.ownLog(want, json);
        return done({ ok: true, tail: r.text, end: r.end, ...(r.cut ? { cut: true } : {}) });
      }
      return a.peerLog(on, want, json).then((r) => done(r.ok ? { ok: true, tail: r.text, end: r.end, ...(r.cut ? { cut: true } : {}) } : r));
    }
    case "restart":
      return (async () => {
        const now = req.now === true;
        const r = on ? await a.remoteOp(on, "restart", { now }) : a.restart(a.model.self.id, now);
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
        if (!about || typeof about !== "object" || typeof about.name !== "string" || !about.install || !about.launchd) return done({ ok: false, why: say("service.about-unread", { mac: onName ?? "" }) });
        done({ ok: true, about, lines: [...aboutLines(about), ...notShared(onName, r.body)] });
      })();
    // Jobs older than status carries, here or on the paired Mac named: a page at a time, or the one id asks for.
    case "items":
      return (async () => {
        const q = historyQuery(req);
        const r = on ? await a.remoteOp(on, "items", { ...q }) : { ok: true as const, body: history(a.model, a.now, q) };
        if (!r.ok) return done(r);
        const next = r.body.next as { since?: unknown; id?: unknown } | undefined;
        done({ ok: true, name: onName ?? a.model.self.name, items: Array.isArray(r.body.items) ? r.body.items : [], ...(next && typeof next.since === "number" && typeof next.id === "string" ? { next } : {}) });
      })();
    case "vms":
      return (async () => {
        const r = on ? await a.remoteOp(on, "vm-list") : { ok: true as const, body: { vms: await a.vms() } };
        if (!r.ok) return done(r);
        done({ ok: true, name: onName ?? a.model.self.name, vms: Array.isArray(r.body.vms) ? r.body.vms : [] });
      })();
    case "vm-stop":
      return (async () => {
        const vm = String(req.vm ?? "");
        const r = on ? await a.remoteOp(on, "vm-stop", { vm }) : await a.stopVm(vm);
        if (!r.ok) return done(r);
        done({ ok: true, said: "said" in r ? r.said : String(r.body.said ?? "") });
      })();
    default:
      return done({ ok: false, why: say("service.unknown-op", { op: String(req.op) }) });
  }
}

// taskbox check: this Mac's checks, or a paired Mac's read now (not the last 15 s read).
async function checks(a: Agent, on: string | undefined): Promise<{ ok: true; name: string; failing: string[]; offered: OfferRow[]; fileVault?: boolean; stuck?: string[] } | { ok: false; why: string; code?: Code }> {
  const stuck = (s: string[] | undefined) => (s?.length ? { stuck: s } : {});
  if (!on) return { ok: true, name: a.model.self.name, failing: a.model.facts.failing, offered: offerRows(a.model), ...(a.model.facts.fileVault ? { fileVault: true } : {}), ...stuck(a.model.facts.failing.includes("job-stuck") ? a.model.facts.stuck : undefined) };
  const mac = nameOf(a.model, on);
  if (a.model.machines[on]?.state !== "ready") return { ok: false, why: say("peer.not-paired-here", { me: a.model.self.name, peer: mac }), code: "not-paired" };
  const why = await a.readPeer(on);
  const read = a.model.machines[on]?.read;
  if (why || !read) return { ok: false, why: say("service.didnt-answer", { mac, why: why ?? say("service.no-reply") }) };
  return { ok: true, name: mac, failing: read.status.failing, offered: [], ...(read.status.fileVault ? { fileVault: true } : {}), ...stuck(read.status.stuck) };
}

// A paired Mac's about without its health, as it doesn't share it: the one line that says so and where to turn it on.
const notShared = (on: string | undefined, body: Record<string, unknown>): string[] => (on && body.code === "not-shared" ? [say("peer.not-shared", { mac: on })] : []);

// taskbox report: about, check, vm list, the log's last lines and the versions, for this Mac or a paired one,
// in one file here. A part that can't be read says why; the rest is still there. Nothing is sent anywhere.
async function report(a: Agent, on: string | undefined, by?: string): Promise<Record<string, unknown>> {
  const me = a.model.self.name;
  const mac = on ? nameOf(a.model, on) : me;
  const part = (r: { ok: true; lines: string[] } | { ok: false; why: string }): Part => (r.ok ? { lines: r.lines } : { why: r.why });
  const [about, check, vms, log] = await Promise.all([
    (on ? a.remoteOp(on, "about") : a.about().then((x) => ({ ok: true as const, body: { about: x } }))).then((r) => {
      if (!r.ok) return part(r);
      const x = r.body.about as About | undefined;
      return x && typeof x.name === "string" && x.install && x.launchd ? { lines: [...aboutLines(x), ...(x.telemetry ? [JSON.stringify({ telemetry: x.telemetry })] : []), ...notShared(on && mac, r.body)] } : { why: say("service.about-unread", { mac }) };
    }),
    checks(a, on).then((r) => part(r.ok ? { ok: true, lines: checkLines(r.name, r.failing, r.offered, r.fileVault, {}, r.stuck) } : r)),
    (on ? a.remoteOp(on, "vm-list") : a.vms().then((v) => ({ ok: true as const, body: { vms: v } }))).then((r) => part(r.ok ? { ok: true, lines: vmLines(mac, Array.isArray(r.body.vms) ? (r.body.vms as VmLine[]) : []) } : r)),
    (on ? a.peerLog(on, { lines: 300 }) : Promise.resolve({ ok: true as const, ...a.ownLog({ lines: 300 }) })).then((r) => part(r.ok ? { ok: true, lines: r.text ? r.text.split("\n") : [say("report.empty")] } : r)),
  ]);
  const versions = [
    by ? say("report.made-here-by", { mac: me, version: a.d.version, by }) : say("report.made-here", { mac: me, version: a.d.version }),
    ...Object.values(a.model.machines).filter((p) => p.state === "ready").map((p) => (p.read ? say("report.peer-read", { mac: p.name, version: p.read.status.version, time: new Date(p.read.at).toISOString().slice(11, 16) }) : say("report.peer-unread", { mac: p.name }))),
  ];
  const text = a.secretless(reportText({ mac, madeOn: me, at: a.now, versions, about, check, vms, log }));
  try {
    const path = saveReport(join(dirname(a.d.paths.log), "reports"), mac, a.now, text);
    return { ok: true, path, text };
  } catch (e) {
    return { ok: false, why: say("report.cant-save", { why: (e as Error).message }) };
  }
}

// Everything the background process is made of. runAgent passes the real ones; tests pass temp folders, a
// test key, a fake Mac and loopback.
export interface ShellParts {
  paths: Paths;
  clock: Clock;
  ticker?: Ticker; // the process's one timer (clock.ts), made before the agent so the bundle watch runs on it too
  uid: number;
  caller: CallerCheck; // who may send what only Taskbox.app sends (fromAppOnly): the app this runs inside (security.ts)
  key: DeviceKey;
  person?(): string | undefined; // this Mac's person key, once Taskbox.app has made it
  handover?(): Handover | undefined; // the key from before rc.6's handover, until it is done (handover.ts)
  host: Host & SetupHost & { name(): Promise<string> };
  // Where this machine answers others, and whom: each network (network.ts), Tailscale's then the direct path's.
  // reads: how many times a network has been read: its listener counts a missing address in reads. tls: the
  // direct path's listeners answer over TLS with this identity (tls.ts), and its statement goes in hello.
  networks: Reach[];
  tls?: TlsIdentity; // none: the direct path is off (its key file couldn't be read: tls.ts tlsIdentity)
  executors: Executor[];
  transport: Transport;
  binding: Binding;
  unregister(): Promise<void>;
  log: Log;
  peerPort?: number;
  version?: string;
  restarter?: Restarter; // the installed app's agent: it restarts once the app here holds a new version
  update?(): Promise<Record<string, unknown>>; // taskbox update here: Taskbox's Sparkle checks now
  about?(): Promise<MacPart>; // what taskbox about reads from this Mac (about.ts)
  restart?(): void; // taskbox restart: ends this process cleanly, and launchd starts it again
  connect?: Connector; // Connect GitHub in the person's browser (setup/github.ts)
  data?: DataDeps; // Tart, for Remove's VMs and images (remove-data.ts)
  githubKey?: { forget(): void }; // the GitHub App's key, which Remove deletes (setup/github.ts)
  made?(a: Agent): void; // the agent, before it starts: the restarter reads its model from it
  // After Quit has stopped everything: the process exits 0, so launchd leaves it stopped (taskbox quit).
  exit?(): void;
}

// Starts the agent, the CLI's socket and the listener for other Macs, which follows this Mac's address on the network.
export async function startShell(p: ShellParts): Promise<{ agent: Agent; peerPort(): number | undefined; stop(): void }> {
  const notify = (t: string) => p.log(`notice: ${t}`);
  const version = p.version ?? SHELL_VERSION;
  const u = p.restarter;
  let made: Agent | undefined;
  const notice = (t: string) => (made ? made.notice(t) : notify(t));
  const agent = new Agent({
    paths: p.paths, clock: p.clock, ...(p.ticker ? { ticker: p.ticker } : {}), self: { id: machineId(p.key.key), name: await p.host.name(), uid: p.uid }, version, key: p.key, ...(p.person ? { person: p.person } : {}), ...(p.handover ? { handover: p.handover } : {}), host: p.host, transport: p.transport, executors: p.executors,
    lifecycle: lifecycle({ paths: p.paths, unregister: p.unregister, log: p.log, notify: notice, wait: (ms) => p.clock.sleep(ms), ...(p.data ? { data: p.data } : {}), ...(p.githubKey ? { githubKey: p.githubKey } : {}), ending: () => (made ? busyWith(made.model) : 0) }), notify, log: p.log,
    ...(p.about ? { about: p.about } : {}),
    ...(p.restart ? { restart: p.restart } : {}),
    ...(u ? { restartDue: () => u.restartDue() } : {}),
    ...(p.connect ? { connect: p.connect } : {}),
    // Taskbox checks for updates, so with it closed here nothing would: say so rather than "checking".
    update: p.update ? async () => (made && made.appOpen > 0 ? p.update!() : { ok: false, why: say("update.app-closed", { mac: await p.host.name() }) }) : async () => ({ ok: false, why: say("update.not-installed", { mac: await p.host.name() }) }),
  });
  made = agent;
  p.made?.(agent);
  await u?.init();
  await agent.start();
  let quitting = false;
  const quit = () => {
    if (quitting) return;
    quitting = true;
    void agent.quit().catch((e) => p.log(say("log.bug", { what: say("what.quitting"), why: (e as Error).message }), "bug")).finally(() => {
      p.log(say("service.quit", { version }));
      stop();
      p.exit?.();
    });
  };
  const local = listen(p.paths.socket, p.uid, localHandler(agent, p.host, p.binding, version, u, quit), p.log, { needs: fromAppOnly, check: p.caller });
  // The direct path's certificate, bound to the device key by a signed statement (tls.ts): signed once, and while
  // it couldn't be (the device key didn't answer), tried again at most once a minute, one at a time.
  const tls = p.tls;
  let tried: number | undefined;
  const bind = async () => {
    if (!tls || agent.peers.tls || (tried !== undefined && (tried < 0 || p.clock.now() - tried < 60_000))) return;
    tried = -1; // under way
    try {
      agent.peers.tls = await statementOf(p.key, agent.model.self.name, tls.der, p.clock.now());
    } catch (e) {
      p.log(say("tls.unsigned", { why: (e as Error).message }), "warn");
    }
    tried = p.clock.now();
  };
  await bind();
  // One listener per network: a network whose wire is TLS answers only once this machine can say its certificate
  // is its own.
  // The direct path's listens only while it is in use (a Mac paired directly, or Add a Mac open here: peer.ts
  // directInUse), and answers only machines on a network this one is directly on (direct.ts answersIn).
  const inUse = (n: Reach) => !n.tls || (tls !== undefined && agent.peers.tls !== undefined && agent.peers.directInUse());
  const listeners = p.networks.map((n) => ({ n, synced: undefined as unknown, l: peerListener(agent, () => n.listen(), { ...(p.peerPort !== undefined ? { port: p.peerPort } : {}), allow: n.answers ?? n.allows, log: p.log, ...(n.tls && tls ? { tls } : {}) }) }));
  const syncAll = () => {
    for (const x of listeners) {
      if (!inUse(x.n)) {
        // Out of use: stopped at once, not after DOWN_READS (that is for a network that may come back).
        if (x.synced !== "off" && x.l.port !== undefined) x.l.stop(), p.log(say("net.direct-off"));
        x.synced = "off";
        continue;
      }
      const now = x.n.reads?.() ?? NaN;
      if (!Object.is(now, x.synced) || Number.isNaN(now)) (x.synced = now), x.l.sync();
    }
  };
  syncAll();
  agent.peers.onWindow = syncAll;
  const unsync = agent.ticker.every(TURN_MS, () => {
    if (tls && !agent.peers.tls) void bind();
    // Each listener follows each new read of its network (Tailscale's every TAILSCALE_EVERY_MS, more often while
    // a failure is in doubt: tailnet.ts), so DOWN_READS counts reads; a network that doesn't count them is
    // followed every turn, and the direct path's when it comes into use or goes out of it.
    syncAll();
    void resumeSetup(agent, p.host, p.binding, version).catch((e) => p.log(say("log.bug", { what: say("what.setup-steps"), why: (e as Error).message }), "bug"));
    void resumeNeeds(agent, p.host, p.clock.now()).catch((e) => p.log(say("log.bug", { what: say("what.service-needs"), why: (e as Error).message }), "bug"));
  });
  p.log(say("service.started", { version, mac: agent.model.self.name }));
  const stop = () => {
    unsync();
    agent.stop();
    local.stop(true);
    for (const x of listeners) x.l.stop();
  };
  return { agent, peerPort: () => listeners.map((x) => x.l.port).find((port) => port !== undefined), stop };
}

// A promise that failed with nothing waiting for it would end Bun, and with it every job running here: it is
// logged plainly, with where to report it, and the agent keeps running.
export function keepRunning(on: (event: "unhandledRejection", f: (reason: unknown) => void) => void, log: Log): void {
  on("unhandledRejection", (r) => log(say("agent.unhandled", { why: (r instanceof Error ? r.message : String(r)).slice(0, 500) }), "bug"));
}

// The LaunchAgent's process, put together from this Mac's real parts.
// exe: the engine's own file, as bin.ts read it. A dev build updates nothing: Sparkle and the restart act on the
// installed app.
export async function runAgent(exe: string): Promise<never> {
  const home = homedir();
  const paths = pathsFor(home);
  const uid = process.getuid!();
  // The log cuts out the secret values the agent holds now, once it is made.
  const live = { secrets: (): Iterable<string> => [] };
  const log = agentLog(paths.log, () => realClock.now(), { known: () => live.secrets() });
  keepRunning((event, f) => void process.on(event, f), log);
  // Its app gone, or not the installed one: it stops cleanly and stays stopped; the app starts it again (placement.ts).
  let shell: Awaited<ReturnType<typeof startShell>> | undefined;
  let leaving = false;
  const watchBundle = async () => {
    const why = vanished(exe, DEV, existsSync);
    if (!why || leaving) return;
    leaving = true;
    log(why);
    // What it runs is ended first: a job or VM left behind would belong to a bundle that is gone.
    await shell?.agent.halt(say("service.app-gone")).catch((e) => log(say("log.bug", { what: say("what.stopping-work"), why: (e as Error).message }), "bug"));
    process.exit(0);
  };
  // The process's one timer (clock.ts): the agent's turn and every periodic job here share its wakeups.
  const ticker = new Ticker(realClock, TURN_MS);
  void watchBundle();
  ticker.every(2 * TURN_MS, () => void watchBundle());
  const store = join(paths.dir, "app");
  // What taskbox's own updater kept, up to v4.0.0-rc.5: Sparkle updates the app now.
  if (!DEV) dropOldUpdater(store, paths.marker);
  // Host jobs' process records, up to v4.0.0-rc.7, when they ran in this account: they run in the host-work account
  // now, and an update restarts only once no work runs, so the records name nothing.
  rmSync(join(paths.dir, "work", "host-pids"), { recursive: true, force: true });
  let agent: Agent | undefined;
  const offers = () => agent?.model.settings.offers ?? { vm: false, host: false, github: false, noSecrets: false, ask: false };
  const paired = () => Object.values(agent?.model.machines ?? {}).flatMap((x) => (x.state === "ready" && agent!.shell.addresses[x.id] ? [{ address: agent!.shell.addresses[x.id]!, direct: agent!.shell.certs?.[x.id] !== undefined }] : []));
  let runnersHere = false;
  const tools = {
    tart: () => ensureTart({ run: realRun, fetch: (u, i) => fetch(u, i), support: paths.dir }),
    // Read from GitHub each time, then the pinned actions runners, fetched like Tart once per start.
    github: async (progress?: (r: { state: "doing"; detail: string }) => void) => {
      const g = await proveGithub(realGithubSys, paths.dir);
      if (g.state !== "done") return { state: g.state, detail: g.detail, ...(g.blip ? { blip: true as const } : {}) };
      await hub.recheck();
      if (runnersHere) return g;
      progress?.({ state: "doing", detail: say("service.getting-runners", { detail: g.detail ?? "" }) });
      const r = await ensureRunners({ fetch: (u, i) => fetch(u, i), support: paths.dir });
      runnersHere = r.ok;
      return r.ok ? g : { state: "failed" as const, detail: r.why };
    },
  };
  // The networks between machines: Tailscale, recommended, when it is installed (its setup step opening the app,
  // its checked installer or its store page), and the direct path, always: TLS with pinned keys to an address.
  const network = tailscaleNetwork({ run: realRun, now: realClock.now, setup: { open: () => openTailscale({ run: realRun, fetch: (u, i) => fetch(u, i), support: paths.dir, exists: existsSync }), up: () => dropInstaller(paths.dir) } });
  // Bonjour, while Add a Mac is open (bonjour.ts), and macOS's Local Network permission (lan.ts): both only on the
  // direct path, both only when the person starts them.
  const lan = new LocalNetwork({
    probe: (ip) => udpProbe(ip, realClock),
    sleep: (ms) => realClock.sleep(ms),
    now: realClock.now,
    resolve: (name) => lookup(name, { family: 4 }).then((r) => r.address, () => undefined),
    direct: (ip) => direct.allows(ip),
  });
  const bonjour = new Bonjour({ app: bundleOf(exe) ?? "", spawn: spawnHelper, now: realClock.now, log });
  // Each opener of Add a Mac keeps Bonjour on for the pairing window from its last read.
  const openers = new Openers();
  const direct = directNetwork({ now: realClock.now, found: (keep) => bonjour.machines(agent?.model.self.name ?? "", keep) });
  // Advertises and looks while Add a Mac has asked within the pairing window and the direct listener is up.
  const discoverTurn = () => {
    const on = agent !== undefined && openers.any(realClock.now()) && agent.peers.openForPairing && agent.peers.tls !== undefined;
    bonjour.want(on ? { name: agent!.model.self.name, port: PEER_PORT, interfaces: direct.interfaces() } : undefined);
  };
  ticker.every(TURN_MS, discoverTurn);
  const networks = [network, direct];
  const hub = new GithubHub({ sys: realGithubSys, support: paths.dir, log });
  const base = realHost(realRun, home, offers, paired, realClock.now, softnetReady, tools, networks);
  // Only ever the app the running engine is inside: never another Taskbox.app found in ~/Applications. A
  // release checks it is Taskbox signed by taskbox's team before it runs it; a dev build's app holds a stand-in key.
  const app = bundleOf(exe) ?? "";
  const trust: AppTrust = DEV ? "stand-in" : "release";
  // Host work: the helper's client in this app, and its checks each turn while host jobs are offered.
  const hostWork = { client: hostClient(exe, app || APP) };
  const hostWatch = new HostWatch(new HostWork(realProcs(realClock), hostWork.client), realClock.now, log);
  // Check tls-key's one-step fix: the unreadable file is set aside (kept, never deleted), and taskbox restarts
  // once no work runs, making a new one. Macs paired directly pinned the old certificate: they are named.
  const newTlsKey = () => {
    if (!tlsWhy) return { ok: false as const, why: say("tls.key-fine") };
    const file = join(paths.key, TLS_FILE);
    const aside = `${file}.damaged-${new Date(realClock.now()).toISOString().replace(/[:.]/g, "-")}`;
    try {
      if (existsSync(file)) renameSync(file, aside);
    } catch (e) {
      return { ok: false as const, why: say("tls.cant-set-aside", { file, why: (e as Error).message }) };
    }
    const a = agent!;
    const redo = Object.values(a.model.machines).filter((x) => x.state === "ready" && a.shell.certs?.[x.id] !== undefined).map((x) => x.name);
    const r = a.restart(a.model.self.id, false);
    const then = redo.length ? say("tls.pair-again", { macs: redo.join(", ") }) : say("tls.none-to-redo");
    return r.ok ? { ok: true as const, said: say("tls.new-key", { aside, then, restart: r.said }) } : { ok: false as const, why: r.why };
  };
  const host = { ...base, directAddress: () => direct.listen()[0], newTlsKey,
  // Bonjour's own refusal says why the list stays empty; else the line before macOS can ask (lan.ts).
  lan: () => (bonjour.denied ? say("bonjour.denied") : lan.line()),
  discover: (opener: string) => {
    openers.open(opener, realClock.now() + PAIR_WINDOW_MS);
    discoverTurn();
  },
  undiscover: (opener: string) => {
    openers.close(opener);
    discoverTurn();
  },
  // A dial the person started, to an address or name on the direct path, goes through macOS's permission (lan.ts).
  dialDirect: <T>(address: string, go: () => Promise<T>, cancelled?: () => boolean) => lan.dialTo(address, go, cancelled),
  facts: async () => {
    const f = await base.facts();
    const signing = handover()?.state === "due" && Object.values(agent?.model.machines ?? {}).some((p) => p.state === "ready");
    return { ...f, failing: [...(f.failing ?? []), ...hub.failing(), ...personFailing(reader, signing), ...(tlsWhy ? ["tls-key" as const] : []), ...(await hostWatch.failing(offers().host))] };
  }, recheckPerson: () => {
    const k = reader.now;
    if (!k || k.changed || k.handover?.state === "due") void reader.again(true);
  } };
  const key = await enclaveKey(realRun, paths.key, { uid, clock: realClock, log });
  if ("why" in key) {
    log(say("agent.cant-start", { why: key.why }), "bug");
    process.exit(1);
  }
  // The person key, from the app, which alone reads it from its protected keychain. Read again, at most once a
  // minute, while there is none yet or it is changed (Needs you: the person accepts it in the app, which asks for
  // a read at once), and while its handover is due.
  const reader = new PersonReader(() => appPersonKey(realRun, app, home, { trust, log }), realClock.now);
  await reader.again(true);
  // The old key's handover, while its files are there: the agent deletes them once it is done (handover.ts).
  const handover = () => (HANDOVER_FILES.some((f) => existsSync(join(paths.key, f))) ? reader.now?.handover : undefined);
  const person = () => {
    if (!reader.now || reader.now.changed) void reader.again();
    return reader.now?.changed ? undefined : reader.now?.key;
  };
  // Only the pinned Tart that setup downloaded, by its full path. VM work waits on the softnet check until the
  // pkg's Softnet is in place. GitHub's runners come with Connect GitHub.
  const work = workExecutors({
    procs: realProcs(realClock),
    tart: { bin: tartPath(paths.dir), home, softnet: SOFTNET },
    uid,
    hostClient: hostWork.client,
    state: join(paths.dir, "work"),
    noSecrets: () => offers().noSecrets,
    hub,
  });
  const restart = () => {
    shell?.stop();
    process.exit(RESTART_EXIT);
  };
  // The direct path's TLS identity. One that can't be read turns off only the direct path, said in the log and in
  // Needs you; Tailscale and everything else run as ever.
  let tls: TlsIdentity | undefined;
  let tlsWhy: string | undefined;
  try {
    tls = tlsIdentity(join(paths.key, TLS_FILE), realClock.now());
  } catch (e) {
    tlsWhy = (e as Error).message;
    log(tlsWhy, "warn");
  }
  const restarter = DEV || !app ? undefined : new Restarter({ run: realRun, app, version: SHELL_VERSION, model: () => agent!.model, log, restart });
  try {
    shell = await startShell({
      paths, clock: realClock, ticker, uid, caller: callerCheck(app, trust), key, person, handover, host, executors: [work.host, work.vm], transport: httpTransport(realClock, (ip) => networks.some((n) => n.allows(ip)), direct.allows, (ip) => network.carries?.(ip) === true), networks, ...(tls ? { tls } : {}), binding: fileBinding(paths.binding),
      data: { tart: new Tart(realProcs(realClock), { bin: tartPath(paths.dir), home, softnet: SOFTNET }), tartHome: join(home, ".tart"), wait: (ms) => realClock.sleep(ms) },
      unregister: () => unregisterViaApp({ run: realRun, app }, log), log, githubKey: realGithubSys.key,
      connect: githubConnector({ sys: realGithubSys, support: paths.dir, log, open: (u) => void realRun(["/usr/bin/open", u], { limitMs: 30_000, maxBytes: 4_000 }) }), ...(restarter ? { restarter, update: () => checkNow(realRun) } : {}), made: (a) => void ((agent = a), (live.secrets = () => a.liveSecrets())), exit: () => process.exit(0),
      // Only under launchd, which starts it again (KeepAlive); run by hand, it would only stop.
      ...(process.env.XPC_SERVICE_NAME === LABEL ? { restart } : {}),
      // A dev build is its own app, with no pkg and no CLI link: its CLI is the engine inside it (dev.ts).
      about: () =>
        readMac({
          run: realRun, uid, exe, label: LABEL, identity: DEV ? "dev" : "release", app, cli: DEV ? exe : CLI_LINK,
          ...(DEV ? {} : { pkgId: "is.seams.taskbox" }),
          tart: { path: tartPath(paths.dir), version: TART_PIN.version }, softnet: softnetReady, tailscale: () => base.tailscale(), address: () => network.listen()[0], direct: () => direct.listen(),
        }),
    });
  } catch (e) {
    log(say("agent.cant-start-state", { why: (e as Error).message }), "bug");
    process.exit(1);
  }
  agent = shell.agent;
  // GitHub jobs: one warm runner VM of each kind waits while they're offered (hub.ts).
  ticker.every(TURN_MS, () => void hub.probe().then(() => { for (const f of keepWarm(agent!.model, hub)) agent!.fact(f); }, (e) => log(say("log.bug", { what: say("what.runners"), why: (e as Error).message }), "bug")));
  if (restarter) ticker.every(TURN_MS, () => void restarter.turn().catch((e) => log(say("log.bug", { what: say("what.app-here"), why: (e as Error).message }), "bug")));
  const stop = () => {
    bonjour.stop();
    shell!.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return new Promise<never>(() => {});
}
