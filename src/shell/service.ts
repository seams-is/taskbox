// The background process put together: the agent, the local socket for the CLI, and the port for other
// Macs. runAgent is what the LaunchAgent starts (taskbox agent run).
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { realClock } from "../clock.ts";
import { realRun } from "../controller/run.ts";
import type { Offers } from "../engine/index.ts";
import { Agent, type CommandBody } from "./agent.ts";
import type { Executor, Payload } from "./effects.ts";
import { realHost, type SetupHost } from "./host.ts";
import { enclaveKey } from "./keys.ts";
import { remove } from "./launchagent.ts";
import { lifecycle } from "./lifecycle.ts";
import { httpTransport, serve } from "./net.ts";
import { type Handler, listen } from "./socket.ts";
import { type Binding, fileBinding, setup, steps } from "./setup.ts";
import { pathsFor } from "./store.ts";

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
    items: Object.values(a.model.items).map((i) => ({ id: i.id, state: i.state, kind: i.kind, from: i.from, since: i.since, ...(i.reason ? { reason: i.reason } : {}) })),
    peerItems: Object.fromEntries(Object.values(a.model.peers).flatMap((p) => (p.read ? [[p.name, p.read.status.items]] : []))),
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
        const on = typeof req.on === "string" && req.on !== a.model.self.name ? req.on : undefined;
        write(on ? await a.remote(on, event, person, payload) : a.local(event, person, payload));
        return end();
      }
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

// The LaunchAgent's process. Work executors are passed in (src/shell/work/); with none, starts fail at once.
export async function runAgent(executors: Executor[] = []): Promise<never> {
  const home = homedir();
  const paths = pathsFor(home);
  const uid = process.getuid!();
  mkdirSync(dirname(paths.log), { recursive: true });
  const log = (l: string) => appendFileSync(paths.log, `${new Date(realClock.now()).toISOString()} ${l}\n`);
  const notify = (t: string) => log(`notice: ${t}`);
  let agent: Agent | undefined;
  const offers = () => agent?.model.settings.offers ?? { vm: false, host: false, github: false, gui: false, noSecrets: false };
  const paired = () => Object.values(agent?.model.peers ?? {}).filter((p) => p.pairing === "paired").length;
  const host = realHost(realRun, home, offers, paired);
  const key = await enclaveKey(realRun, paths.key);
  if ("why" in key) {
    log(`taskbox can't start: ${key.why}. This is a bug to report.`);
    process.exit(1);
  }
  const unregister = () => remove({ run: realRun, uid, home });
  agent = new Agent({
    paths, clock: realClock, self: { name: await host.name(), uid }, version: SHELL_VERSION, key, host, transport: httpTransport(realClock), executors,
    lifecycle: lifecycle({ paths, unregister, log, notify }), notify, log,
  });
  try {
    await agent.start();
  } catch (e) {
    log(`taskbox can't start: ${(e as Error).message}. This is a bug to report; the state file is left as it is.`);
    process.exit(1);
  }
  const local = listen(paths.socket, uid, localHandler(agent, host, fileBinding(paths.binding), SHELL_VERSION), log);
  const net = serve(agent);
  log(`taskbox ${SHELL_VERSION} started as ${agent.model.self.name}`);
  const stop = () => {
    agent!.stop();
    local.stop(true);
    void net.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return new Promise<never>(() => {});
}
