// The new taskbox entry: `taskbox agent run` is the background process the LaunchAgent starts; every other
// command is the thin client (main.ts). src/cli.ts stays the v2 CLI until the release that deletes it.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { realClock } from "./clock.ts";
import { realRun } from "./run.ts";
import { startViaApp } from "./launchagent.ts";
import { main } from "./main.ts";
import { runAgent, SHELL_VERSION } from "./service.ts";
import { connectGithub, readGithub, realGithubSys } from "./setup/github.ts";
import { ask, notAnswering, request, send } from "./socket.ts";
import { BUG } from "./report.ts";
import { pack, unpackInto } from "./source.ts";
import { pathsFor } from "./store.ts";
import { bundleOf, misplaced } from "./placement.ts";
import { DEV } from "./dev.ts";

const argv = process.argv.slice(2);
const paths = pathsFor(homedir());

// A release copy outside /Applications (placement.ts) does nothing: no agent, no command. A dev build runs anywhere.
const exe = realpathSync(process.execPath);
const stray = DEV ? undefined : await misplaced(realRun, exe);
if (stray) {
  console.error(stray);
  process.exit(1);
}

if (argv[0] === "agent" && argv[1] === "run") {
  await runAgent(exe);
} else {
  // "Isn't running" only when nothing listens on the socket; an answer that broke off is a bug (BUG).
  const notRunning = (e: unknown) =>
    notAnswering(e)
      ? { ok: false, why: `taskbox isn't running on this Mac (${(e as Error).message}). Open Taskbox, which starts it; its log is ${paths.log}.` }
      : { ok: false, why: `taskbox's answer broke off (${(e as Error).message}). This is ${BUG}; taskbox log shows what the background process said.` };
  // Nothing answers: Taskbox.app starts the background process (it registers it with macOS), so open it and
  // wait for the socket, at most 30 s. In a checkout, run taskbox agent run in a terminal instead.
  let started: Promise<boolean> | undefined;
  const start = () =>
    (started ??= (async () => {
      // A dev build's CLI opens its own app, never the installed one.
      if (!(await startViaApp({ run: realRun, ...(DEV ? { app: bundleOf(exe) ?? "" } : {}) })).ok) return false;
      for (let i = 0; i < 60; i++) {
        if (await ask(paths.socket, { op: "view" }).then(() => true, () => false)) return true;
        await realClock.sleep(500);
      }
      return false;
    })());
  const call = async (req: Record<string, unknown>) => {
    try {
      return await ask(paths.socket, req);
    } catch (e) {
      if (!notAnswering(e) || !(await start())) return notRunning(e);
      return ask(paths.socket, req).catch(notRunning);
    }
  };
  let rl: ReturnType<typeof createInterface> | undefined;
  const code = await main(
    argv,
    {
      call,
      stream: (req, onLine) => request(paths.socket, req, onLine).catch((e) => void onLine(notRunning(e))),
      out: (l) => console.log(l),
      err: (l) => console.error(l),
      tty: !!process.stdin.isTTY && !!process.stdout.isTTY,
      prompt: async (q) => {
        rl ??= createInterface({ input: process.stdin, output: process.stdout });
        return rl.question(q);
      },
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
      pack: (dir) => pack(realRun, resolve("."), dir),
      upload: (req, file) => send(paths.socket, req, file).catch(notRunning),
      unpack: (archive, dir) => unpackInto(realRun, archive, dir),
      connectedOrg: () => readGithub(paths.dir)?.rec.org,
      connectGithub: (org, mac) =>
        connectGithub({ sys: realGithubSys, support: paths.dir, mac, say: (l) => console.log(l), open: (u) => void realRun(["/usr/bin/open", u], { limitMs: 30_000, maxBytes: 4_000 }) }, org),
    },
    () => realClock.now(),
  );
  rl?.close();
  process.exit(code);
}
