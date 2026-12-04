// The background process put together: the agent, the local socket for the CLI, and the port for other
// Macs. runAgent is what the LaunchAgent starts (taskbox agent run).
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { type Clock, realClock } from "../clock.ts";
import { realRun } from "../controller/run.ts";
import { type Offers, status } from "../engine/index.ts";
import { Agent, type CommandBody, type Host, TURN_MS, type Transport } from "./agent.ts";
import type { Executor, Payload } from "./effects.ts";
import { findTart, realHost, SOFTNET, type SetupHost, TART_PATHS } from "./host.ts";
import { type DeviceKey, enclaveKey } from "./keys.ts";
import { remove } from "./launchagent.ts";
import { lifecycle } from "./lifecycle.ts";
import { type Allow, httpTransport, peerListener } from "./net.ts";
import { type Handler, listen } from "./socket.ts";
import { type Binding, fileBinding, setup, steps } from "./setup.ts";
import { type Paths, pathsFor } from "./store.ts";
import { realProcs, workExecutors } from "./work/index.ts";

export const SHELL_VERSION = "4.0.0-rc.1";

// What the CLI may ask. Each op either sends the engine an event or reads what it shows.
export function localHandler(a: Agent, h: SetupHost, b: Binding, version: string): Handler {
  const viewOf = () => ({
    ok: true,
    name: a.model.self.name,
    view: a.view(),
    install: a.model.install.state,
    generation: a.model.admission.generation,
    generations: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.generation]] : []))),
    pairing: a.pairing(),
    items: Object.values(a.model.items).map((i) => ({ id: i.id, state: i.state, kind: i.kind, shape: i.shape, from: i.from, since: i.since, ...(i.reason ? { reason: i.reason } : {}) })),
    peerItems: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.items]] : []))),
    services: status(a.model, a.now).services ?? [],
    peerServices: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.services ?? []]] : []))),
    ...(a.model.install.state === "setting-up" ? { steps: steps(a) } : {}),
  });
  return async (req, write, end) => {
    const person = req.person === true;
    switch (req.op) {
      case "view":
        write(viewOf());
        return end();
      case "watch": {
        write(viewOf());
        return a.watch(() => write(viewOf()));
      }
      case "command": {
        const event = req.event as CommandBody;
        const payload = req.payload as Payload | undefined;
        const token = typeof req.token === "string" ? req.token : undefined;
        const on = typeof req.on === "string" && req.on !== a.model.self.name ? req.on : undefined;
        write(on ? await a.remote(on, event, person, payload, token) : a.local(event, person, payload, token));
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
        write(a.confirm(String(req.peer), String(req.code), person));
        return end();
      case "hello":
        try {
          write({ ok: true, hello: await a.d.transport.hello(String(req.address), 10_000) });
        } catch (e) {
          write({ ok: false, why: `nothing answered at ${req.address}: ${(e as Error).message}` });
        }
        return end();
      case "setup":
        write(await setup(a, h, b, version, { ...(req.offers ? { offers: req.offers as Offers } : {}), ...(req.account === true ? { account: true } : {}) }));
        return end();
      default:
        write({ ok: false, why: `taskbox's background process doesn't take ${String(req.op)}` });
        return end();
    }
  };
}

// Everything the background process is made of. runAgent passes the real ones; tests pass temp folders, a
// test key, a fake Mac and loopback.
export interface ShellParts {
  paths: Paths;
  clock: Clock;
  uid: number;
  key: DeviceKey;
  host: Host & SetupHost & { name(): Promise<string>; tailnetAddress(): string | undefined };
  executors: Executor[];
  transport: Transport;
  binding: Binding;
  unregister(): Promise<void>;
  log(line: string): void;
  peerPort?: number;
  allow?: Allow; // who may talk to this Mac: the tailnet, unless a test says otherwise
}

// Starts the agent, the CLI's socket and the listener for other Macs, which follows the tailnet address.
export async function startShell(p: ShellParts): Promise<{ agent: Agent; peerPort(): number | undefined; stop(): void }> {
  const notify = (t: string) => p.log(`notice: ${t}`);
  const agent = new Agent({
    paths: p.paths, clock: p.clock, self: { name: await p.host.name(), uid: p.uid }, version: SHELL_VERSION, key: p.key, host: p.host, transport: p.transport, executors: p.executors,
    lifecycle: lifecycle({ paths: p.paths, unregister: p.unregister, log: p.log, notify }), notify, log: p.log,
  });
  await agent.start();
  const local = listen(p.paths.socket, p.uid, localHandler(agent, p.host, p.binding, SHELL_VERSION), p.log);
  const peers = peerListener(agent, () => p.host.tailnetAddress(), { ...(p.peerPort !== undefined ? { port: p.peerPort } : {}), ...(p.allow ? { allow: p.allow } : {}), log: p.log });
  peers.sync();
  const unsync = p.clock.every(TURN_MS, () => peers.sync());
  p.log(`taskbox ${SHELL_VERSION} started as ${agent.model.self.name}`);
  return {
    agent,
    peerPort: () => peers.port,
    stop: () => {
      unsync();
      agent.stop();
      local.stop(true);
      peers.stop();
    },
  };
}

// The LaunchAgent's process, put together from this Mac's real parts.
export async function runAgent(): Promise<never> {
  const home = homedir();
  const paths = pathsFor(home);
  const uid = process.getuid!();
  mkdirSync(dirname(paths.log), { recursive: true });
  const log = (l: string) => appendFileSync(paths.log, `${new Date(realClock.now()).toISOString()} ${l}\n`);
  let agent: Agent | undefined;
  const offers = () => agent?.model.settings.offers ?? { vm: false, host: false, github: false, gui: false, noSecrets: false };
  const paired = () => Object.values(agent?.model.peers ?? {}).filter((x) => x.pairing === "paired").length;
  const host = realHost(realRun, home, offers, paired);
  const key = await enclaveKey(realRun, paths.key);
  if ("why" in key) {
    log(`taskbox can't start: ${key.why}. This is a bug to report.`);
    process.exit(1);
  }
  // Tart is looked for when a VM starts, so one installed after the agent started is found. VM work waits on
  // the softnet check until the pkg's Softnet is in place. GitHub's runners come with Connect GitHub.
  let tart: string | undefined;
  const work = workExecutors({
    procs: realProcs(realClock),
    tart: { get bin() { return (tart ??= findTart()) ?? TART_PATHS[0]!; }, home, softnet: SOFTNET },
    uid,
    state: join(paths.dir, "work"),
    noSecrets: () => offers().noSecrets,
  });
  let shell: Awaited<ReturnType<typeof startShell>>;
  try {
    shell = await startShell({
      paths, clock: realClock, uid, key, host, executors: [work.host, work.vm], transport: httpTransport(realClock), binding: fileBinding(paths.binding),
      unregister: () => remove({ run: realRun, uid, home }), log,
    });
  } catch (e) {
    log(`taskbox can't start: ${(e as Error).message}. This is a bug to report; the state file is left as it is.`);
    process.exit(1);
  }
  agent = shell.agent;
  const stop = () => {
    shell.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return new Promise<never>(() => {});
}
