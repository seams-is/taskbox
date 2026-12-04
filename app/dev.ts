// For working on the app without an install: two background processes (startShell) on temp folders, with a
// fake Tart and a fake Mac, paired over loopback, one job running and one approval waiting. Prints the
// TASKBOX_SOCKET the app should use, and deletes its folders on Ctrl-C. Usage: bun app/dev.ts
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/shell/main.ts";
import { httpTransport } from "../src/shell/net.ts";
import { startShell } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { ask, request } from "../src/shell/socket.ts";
import { pathsFor } from "../src/shell/store.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { workExecutors } from "../src/shell/work/index.ts";
import { FakeHost, testKey } from "../test/shell-kit.ts";
import { FakeMac, SOFTNET, TART, UID } from "../test/work-fake.ts";

const loopback = (ip: string) => ip === "127.0.0.1";
const dirs: string[] = [];
const stops: (() => void)[] = [];

async function macAt(name: string, offers: string) {
  const fm = new FakeMac();
  fm.t = Date.now();
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  const dir = mkdtempSync(`/tmp/tb-app-${name}-`); // short: the socket's path has a length limit
  dirs.push(dir);
  const paths = pathsFor(dir, join(dir, "state"));
  mkdirSync(paths.dir, { recursive: true });
  const host = Object.assign(new FakeHost(), {
    name: async () => name,
    tailnetAddress: () => "127.0.0.1",
    macos: async () => 26,
    account: async () => ({ uid: process.getuid!(), guid: "11111111-2222-3333-4444-555555555555", name: "builder" }),
    accountGone: async () => false,
    checks: async () => ({ failed: [], shown: ["FileVault is On"] }),
    tailscale: async () => "up" as const,
    tools: async () => ({ state: "done" as const, detail: "Tart" }),
    github: async () => ({ state: "done" as const, detail: "GitHub" }),
  });
  const x = workExecutors({ procs: fm, tart: { bin: TART, home: dir, softnet: SOFTNET }, uid: UID, state: join(paths.dir, "work"), noSecrets: () => false });
  const shell = await startShell({
    paths, clock: fm, uid: process.getuid!(), key: testKey(), host, executors: [x.host, x.vm], transport: httpTransport(fm, loopback),
    binding: fileBinding(join(dir, "binding.json"), join(dir, "none")), unregister: async () => {}, log: (l) => console.log(`${name}: ${l}`), peerPort: 0, allow: loopback,
  });
  stops.push(() => shell.stop());
  // Real time, a second at a time, on the fake Mac's clock.
  const tick = setInterval(() => void fm.advance(1_000), 1_000);
  stops.push(() => clearInterval(tick));
  const cli = (argv: string[], prompt = async () => "") =>
    main(argv, { call: (r) => ask(paths.socket, r), stream: (r, f) => request(paths.socket, r, f), out: (l) => console.log(`${name}$ ${l}`), tty: true, prompt, agent: async () => ({ ok: true }), sleep: (ms) => Bun.sleep(ms) }, () => fm.now());
  await cli(["setup", "--offer", offers, "--yes"]);
  return { name, paths, agent: shell.agent, port: shell.peerPort()!, cli };
}

const here = await macAt("mac-a", "none");
const box = await macAt("box", "vm,host");
const boxCode = async () => ((await ask(box.paths.socket, { op: "view" })).pairing as { peer: string; code: string }[]).find((p) => p.peer === "mac-a")!.code;
let mine = "";
await here.cli(["pair", `127.0.0.1:${box.port}`], async () => {
  mine = ((await ask(here.paths.socket, { op: "view" })).pairing as { peer: string; code: string }[]).find((p) => p.peer === "box")!.code;
  return boxCode();
});
await box.cli(["pair", "confirm", "mac-a", mine]);
box.agent.shell.addresses["mac-a"] = `127.0.0.1:${here.port}`; // one loopback: the two differ by port
while (here.agent.view().peers[0]?.reach !== "fresh") await Bun.sleep(500);
await here.cli(["run", "--kind", "linux", "--memory", "4", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "build-1", "--on", "box", "--", "long"]);
await here.cli(["run", "--kind", "host", "--memory", "16", "--whole-mac", "--id", "render-1", "--on", "box", "--", "long"]);

console.log(`\nReady. Run the app with:\n  TASKBOX_SOCKET="${here.paths.socket}" app/build/Taskbox.app/Contents/MacOS/Taskbox\nCtrl-C to stop and delete the temp folders.`);
const end = () => {
  for (const s of stops.reverse()) s();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", end);
process.on("SIGTERM", end);
