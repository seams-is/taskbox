// The new taskbox entry: `taskbox agent run` is the background process the LaunchAgent starts; every other
// command is the thin client (main.ts). src/cli.ts stays the v2 CLI until the release that deletes it.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { realClock } from "../clock.ts";
import { realRun } from "../controller/run.ts";
import { CLI_LINK, install, remove } from "./launchagent.ts";
import { main } from "./main.ts";
import { runAgent, SHELL_VERSION } from "./service.ts";
import { connectGithub } from "./setup/github.ts";
import { realSys } from "../sys.ts";
import { ask, request } from "./socket.ts";
import { pathsFor } from "./store.ts";

const argv = process.argv.slice(2);
const paths = pathsFor(homedir());
const uid = process.getuid!();

if (argv[0] === "agent" && argv[1] === "run") {
  await runAgent();
} else {
  const notRunning = (e: unknown) => ({ ok: false, why: `taskbox isn't running on this Mac (${(e as Error).message}). Start it with taskbox agent install; its log is ${paths.log}.` });
  // The pkg's link to the engine inside Taskbox.app. In a checkout, run taskbox agent run in a terminal instead.
  const self = [CLI_LINK];
  let rl: ReturnType<typeof createInterface> | undefined;
  const code = await main(
    argv,
    {
      call: (req) => ask(paths.socket, req).catch(notRunning),
      stream: (req, onLine) => request(paths.socket, req, onLine).catch((e) => void onLine(notRunning(e))),
      out: (l) => console.log(l),
      tty: !!process.stdin.isTTY && !!process.stdout.isTTY,
      prompt: async (q) => {
        rl ??= createInterface({ input: process.stdin, output: process.stdout });
        return rl.question(q);
      },
      agent: async (what) => (what === "install" ? install({ run: realRun, uid, home: homedir() }, [...self, "agent", "run"], paths.log) : (await remove({ run: realRun, uid, home: homedir() }), { ok: true })),
      sleep: (ms) => realClock.sleep(ms),
      folder: (p) => {
        try {
          return statSync(p).isDirectory() ? resolve(p) : undefined;
        } catch {
          return undefined;
        }
      },
      env: (name) => process.env[name],
      version: SHELL_VERSION,
      connectGithub: (org, mac) =>
        connectGithub({ sys: realSys(homedir()), support: paths.dir, mac, say: (l) => console.log(l), open: (u) => void realRun(["/usr/bin/open", u], { limitMs: 30_000, maxBytes: 4_000 }) }, org),
    },
    () => realClock.now(),
  );
  rl?.close();
  process.exit(code);
}
