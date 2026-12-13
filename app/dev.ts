// For working on the app without an install: two background processes (startShell) on temp folders, with a
// fake Tart and a fake Mac, paired over loopback, one job running and one approval waiting. Prints the
// WORKSHOP_SOCKET the app should use, and deletes its folders on Ctrl-C. Usage: bun app/dev.ts
// mac-a's approval key is the app's stand-in (PersonKey.swift StandInStore, a software key in the temp folder): its
// person confirms the pairing in the app's menu, and nothing asks for Touch ID or touches the keychain. The box's is a test key.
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
import { PERSON_ARG } from "../src/shell/keys.ts";
import { skKeyProblem } from "../src/shell/sshsig.ts";
import { FakeHost, personKey, proof, testKey } from "../test/shell-kit.ts";
import { FakeMac, SOFTNET, TART, UID } from "../test/work-fake.ts";

const loopback = (ip: string) => ip === "127.0.0.1";
const dirs: string[] = [];
const stops: (() => void)[] = [];

// mac-a's person key, as the dev app prints it for its temp folders: the stand-in's (PersonKey.swift StandInStore).
const devApp = join(import.meta.dir, "build.noindex", "Workshop.app", "Contents", "MacOS", "Workshop");
let appKey: string | undefined;
function readAppKey(socket: string): string | undefined {
  if (appKey) return appKey;
  const r = Bun.spawnSync([devApp, PERSON_ARG], { env: { ...process.env, WORKSHOP_SOCKET: socket } });
  const k = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  return skKeyProblem(k) ? undefined : (appKey = k);
}

async function macAt(name: string, offers: string, app: boolean) {
  const fm = new FakeMac();
  fm.t = Date.now();
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  const dir = mkdtempSync(`/tmp/wk-app-${name}-`); // short: the socket's path has a length limit
  dirs.push(dir);
  const paths = pathsFor(dir, join(dir, "state"));
  mkdirSync(paths.dir, { recursive: true });
  const host = Object.assign(new FakeHost(), {
    name: async () => name,
    tailnetAddress: () => "127.0.0.1",
    macos: async () => 26,
    account: async () => ({ uid: process.getuid!(), guid: "11111111-2222-3333-4444-555555555555", name: "builder" }),
    accountGone: async () => false,
    accounts: async () => [{ uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" }],
    openUsers: async () => {},
    checks: async () => ({ failed: [], shown: ["FileVault is On"] }),
    tailscale: async () => "up" as const,
    tools: async () => ({ state: "done" as const, detail: "Tart" }),
    github: async () => ({ state: "done" as const, detail: "GitHub" }),
  });
  const x = workExecutors({ procs: fm, tart: { bin: TART, home: dir, softnet: SOFTNET }, uid: UID, state: join(paths.dir, "work"), noSecrets: () => false });
  const person = personKey();
  const shell = await startShell({
    // The app here is a dev build's or a checkout's: every caller counts as it (the release checks: security.ts).
    paths, clock: fm, uid: process.getuid!(), caller: () => undefined, key: testKey(), person: app ? () => readAppKey(paths.socket) : () => person.key, host, executors: [x.host, x.vm], transport: httpTransport(fm, loopback),
    binding: fileBinding(join(dir, "binding.json"), join(dir, "none")), unregister: async () => {}, log: (l) => console.log(`${name}: ${l}`), peerPort: 0, allow: loopback,
  });
  stops.push(() => shell.stop());
  // Real time, a second at a time, on the fake Mac's clock.
  const tick = setInterval(() => void fm.advance(1_000), 1_000);
  stops.push(() => clearInterval(tick));
  const cli = (argv: string[], prompt = async () => "") =>
    main(argv, { call: (r) => ask(paths.socket, r), stream: (r, f) => request(paths.socket, r, f), out: (l) => console.log(`${name}$ ${l}`), tty: true, prompt, sleep: (ms) => Bun.sleep(ms) }, () => fm.now());
  await cli(["setup", "--offer", offers, "--yes"]);
  const confirm = async (peer: string, code: string) =>
    ask(paths.socket, { op: "confirm", peer, code, proof: await proof(person, { mac: name, on: name, action: "confirm-code", id: peer, at: fm.now() }) });
  return { name, paths, agent: shell.agent, port: shell.peerPort()!, cli, confirm };
}

const here = await macAt("mac-a", "none", true);
const box = await macAt("box", "vm,host,ask", false); // box asks first, so render-1 waits for a yes
console.log(`\nOpen the app now, so it makes mac-a's approval key:\n  WORKSHOP_SOCKET="${here.paths.socket}" app/build.noindex/Workshop.app/Contents/MacOS/Workshop\n`);
while (!readAppKey(here.paths.socket)) await Bun.sleep(500);
await here.cli(["pair", `127.0.0.1:${box.port}`]);
const mine = ((await ask(here.paths.socket, { op: "view" })).pairing as { peer: string; code: string }[]).find((p) => p.peer === "box")!.code;
await box.confirm("mac-a", mine);
box.agent.shell.addresses["mac-a"] = `127.0.0.1:${here.port}`; // one loopback: the two differ by port
console.log("Approve the pairing in the window the app opens: check its code matches box's, then approve (the stand-in key asks nothing).");
while (here.agent.view().peers[0]?.reach !== "fresh") await Bun.sleep(500);
await here.cli(["run", "--kind", "linux", "--memory", "4", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "build-1", "--on", "box", "--detach", "--", "long"]);
await here.cli(["run", "--kind", "host", "--memory", "16", "--whole-mac", "--id", "render-1", "--on", "box", "--", "long"]);

console.log("\nReady: one job runs on box and render-1 asks for approval. Ctrl-C to stop and delete the temp folders.");
const end = () => {
  for (const s of stops.reverse()) s();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", end);
process.on("SIGTERM", end);
