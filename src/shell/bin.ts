// The new taskbox entry: `taskbox agent run` is the background process the LaunchAgent starts; every other
// command is the thin client (main.ts). src/cli.ts stays the v2 CLI until the release that deletes it.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { realClock } from "./clock.ts";
import { realRun } from "./run.ts";
import { startViaApp } from "./launchagent.ts";
import { main, NOT_RUNNING } from "./main.ts";
import { runAgent, SHELL_VERSION } from "./service.ts";
import { ask, notAnswering, request, send } from "./socket.ts";
import { pack, unpackInto } from "./source.ts";
import { pathsFor } from "./store.ts";
import { bundleOf, misplaced } from "./placement.ts";
import { DEV } from "./dev.ts";
import { say } from "../copy/copy.ts";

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
  // "Isn't running" only when nothing listens on the socket: quit, or not started yet. The CLI never starts it
  // behind the person's back: Quit means stopped until Taskbox opens or taskbox start. An answer that broke off
  // is a bug (BUG).
  const notRunning = (e: unknown) =>
    notAnswering(e)
      ? { ok: false, stopped: true, why: NOT_RUNNING }
      : { ok: false, why: say("bin.broke-off", { why: (e as Error).message }) };
  // taskbox start: Taskbox.app starts the background process (it registers it with macOS, or asks launchd to
  // start it), so open it and wait for the socket, at most 30 s. A dev build's CLI opens its own app.
  const start = async (): Promise<{ ok: true } | { ok: false; why: string }> => {
    const o = await startViaApp({ run: realRun, ...(DEV ? { app: bundleOf(exe) ?? "" } : {}) });
    if (!o.ok) return o;
    for (let i = 0; i < 60; i++) {
      if (await ask(paths.socket, { op: "view" }).then(() => true, () => false)) return { ok: true };
      await realClock.sleep(500);
    }
    return { ok: false, why: say("bin.no-answer", { log: paths.log }) };
  };
  const call = (req: Record<string, unknown>) => ask(paths.socket, req).catch(notRunning);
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
      // Over ssh, or this account isn't the one logged in at the screen (/dev/console is that account's).
      screen: () => {
        try {
          return !process.env.SSH_CONNECTION && statSync("/dev/console").uid === process.getuid?.();
        } catch {
          return false;
        }
      },
      version: SHELL_VERSION,
      pack: (dir) => pack(realRun, resolve("."), dir),
      upload: (req, file) => send(paths.socket, req, file).catch(notRunning),
      unpack: (archive, dir, force) => unpackInto(realRun, archive, dir, force),
      spawn: async (argv, env) => {
        const p = Bun.spawn(argv, { env: { ...env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir() }, stdio: ["inherit", "inherit", "inherit"] });
        return await p.exited;
      },
      start,
    },
    () => realClock.now(),
  );
  rl?.close();
  process.exit(code);
}
