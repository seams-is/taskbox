// Two Macs end to end, each the real background process (startShell: the agent, the CLI's socket and the
// peer listener) on temp folders, with the real work executors over a fake Tart, sharing this Mac's loopback in
// place of the tailnet. shell-e2e.test.ts and diagnose.test.ts use it.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { httpTransport } from "../src/shell/net.ts";
import { makeIdentity } from "../src/shell/tls.ts";
import { main } from "../src/shell/main.ts";
import { startShell } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { ask, request } from "../src/shell/socket.ts";
import { pathsFor } from "../src/shell/store.ts";
import { workExecutors } from "../src/shell/work/index.ts";
import { FakeHost, fakeApp, id, keyFor, personKey, proof } from "./shell-kit.ts";
import { FakeMac, HOST_CLIENT, SOFTNET, TART, UID } from "./work-fake.ts";

const loopback = (ip: string) => ip === "127.0.0.1";
// What each test's Macs leave to undo, by the test's own FakeMac: tests run concurrently, so one test's end
// never stops another's Macs.
const cleanups = new WeakMap<FakeMac, (() => void)[]>();
const later = (fm: FakeMac, f: () => void) => void (cleanups.get(fm) ?? cleanups.set(fm, []).get(fm)!).push(f);

// A test with its own fake Mac: its Macs stop and their folders go when it ends, pass or fail.
// serial: never beside another test (bench.test.ts).
export const e2e = (name: string, f: (fm: FakeMac) => Promise<void>, ms = 60_000, o: { serial?: boolean } = {}) =>
  (o.serial ? test.serial : test)(name, async () => {
    const fm = new FakeMac();
    try {
      await f(fm);
    } finally {
      for (const g of (cleanups.get(fm) ?? []).reverse()) g();
    }
  }, ms);

// One Mac: its own folder, key and log; the box also runs VM jobs through the real executors.
// update: its installed Sparkle check, as startShell gets it from an installed app (none: it runs outside one).
// tls: loopback is the direct path, so the two speak TLS with pinned certificates (tls.ts), not plain HTTP.
export async function macAt(name: string, fm: FakeMac, work: boolean, update?: () => Promise<Record<string, unknown>>, o: { tls?: boolean } = {}) {
  const dir = mkdtempSync(`/tmp/tb-e2e-${name}-`); // short: the socket's path has a length limit
  later(fm, () => rmSync(dir, { recursive: true, force: true }));
  const paths = pathsFor(dir, join(dir, "state"));
  mkdirSync(paths.dir, { recursive: true });
  const logs: string[] = [];
  const fake = new FakeHost();
  const host = Object.assign(fake, {
    name: async () => name,
    macos: async () => 26,
    account: async () => ({ uid: process.getuid!(), guid: "11111111-2222-3333-4444-555555555555", name: "builder" }),
    accountGone: async () => false,
    accounts: async () => [{ uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" }],
    openUsers: async () => {},
    checks: async () => ({ failed: [], shown: [] }),
    tailscale: async () => "up" as const,
    tools: async () => ({ state: "done" as const, detail: "Tart" }),
    github: async () => ({ state: "done" as const, detail: "GitHub" }),
  });
  const x = workExecutors({ procs: fm, tart: { bin: TART, home: dir, softnet: SOFTNET }, uid: UID, hostClient: HOST_CLIENT, state: join(paths.dir, "work"), noSecrets: () => false });
  const person = personKey();
  const restarts: number[] = []; // each time taskbox restart ended the process, by the fake clock
  const shell = await startShell({
    // Every process here counts as Taskbox.app: the fake app below answers asks (the real check: security.ts).
    paths, clock: fm, uid: process.getuid!(), caller: () => undefined, key: keyFor(name), person: () => person.key, host, executors: work ? [x.host, x.vm] : [], transport: httpTransport(fm, loopback, o.tls ? loopback : undefined), ...(o.tls ? { tls: makeIdentity(Date.now()) } : {}),
    binding: fileBinding(join(dir, "binding.json"), join(dir, "none")), unregister: async () => {}, log: (l) => void logs.push(l), peerPort: 0, networks: [{ allows: loopback, listen: () => ["127.0.0.1"], tls: o.tls === true }],
    restart: () => void restarts.push(fm.now()),
    ...(update ? { update } : {}),
  });
  let stopped = false;
  const stop = () => {
    if (!stopped) shell.stop();
    stopped = true;
  };
  later(fm, stop);
  // Taskbox.app here: it answers each ask with the person's yes, as Touch ID does.
  const app = fakeApp(paths.socket, person, name, () => fm.now());
  later(fm, app.stop);
  const out: string[] = [];
  const err: string[] = [];
  const io = (prompt: () => Promise<string>) => ({
    call: (r: Record<string, unknown>) => ask(paths.socket, r),
    stream: (r: Record<string, unknown>, f: (v: Record<string, unknown>) => boolean | void) => request(paths.socket, r, f),
    out: (l: string) => void out.push(l),
    err: (l: string) => void err.push(l),
    tty: true,
    prompt,
    sleep: async () => {},
  });
  const cli = (argv: string[], prompt = async () => "") => main(argv, io(prompt), () => fm.now());
  // What Taskbox.app sends when the person types the code the other Mac shows and says yes.
  const confirm = async (peer: string, code: string) =>
    ask(paths.socket, { op: "confirm", peer: id(peer), code, proof: await proof(person, { machine: id(name), on: id(name), action: "confirm-code", id: id(peer), at: fm.now() }) });
  // Its port as it is now: on the direct path the listener runs only while that path is in use (service.ts).
  return { name, shell, agent: shell.agent, get port() { return shell.peerPort()!; }, logs, out, err, restarts, cli, confirm, stop };
}

// Fake time moves a second at a time while real HTTP runs between the two.
export async function until(fm: FakeMac, what: string, ok: () => boolean, seconds = 600) {
  for (let i = 0; i < seconds && !ok(); i++) {
    await fm.advance(1_000);
    await Bun.sleep(1);
  }
  if (!ok()) throw new Error(`waited ${seconds} s for ${what}`);
}

type Mac = Awaited<ReturnType<typeof macAt>>;

// Pairs two Macs through the CLI, each side's person typing the code the other shows, then waits for each
// to read the other.
export async function pairUp(fm: FakeMac, here: Mac, box: Mac): Promise<void> {
  // The box's person opens Add a Mac (or taskbox pair) there: on the direct path, only then does it take an ask.
  await ask(box.agent.d.paths.socket, { op: "macs" });
  const boxShows = async () => ((await ask(box.agent.d.paths.socket, { op: "view" })).pairing as { name: string; code: string }[]).find((p) => p.name === here.name)!.code;
  if ((await here.cli(["pair", `127.0.0.1:${box.port}`])) !== 0) throw new Error(`pairing didn't start: ${here.out.join("\n")}`);
  const mine = /Code (\d{3}) (\d{3})/.exec(here.out.join("\n"))!.slice(1).join("");
  if (!(await here.confirm(box.name, await boxShows())).ok || !(await box.confirm(here.name, mine)).ok) throw new Error("pairing didn't confirm");
  // The box keeps the address the other spoke from. On one loopback the two differ by port; real Macs share one.
  box.agent.shell.addresses[id(here.name)] = `127.0.0.1:${here.port}`;
  await until(fm, "each Mac to read the other", () => here.agent.view().peers[0]?.reach === "fresh" && box.agent.view().peers[0]?.reach === "fresh");
}

// A Mac and a box it's paired with, set up: the box offers offer.
export async function twoMacs(fm: FakeMac, offer = "vm,host", boxUpdate?: () => Promise<Record<string, unknown>>, o: { tls?: boolean } = {}) {
  const here = await macAt("mac-a", fm, false, undefined, o);
  const box = await macAt("box", fm, true, boxUpdate, o);
  expect(await here.cli(["setup", "--offer", "none", "--yes"])).toBe(0);
  expect(await box.cli(["setup", "--offer", offer, "--yes", ...(offer.split(",").includes("host") ? ["--whole-mac-account", "studio"] : [])])).toBe(0);
  await pairUp(fm, here, box);
  here.out.length = 0;
  return { here, box };
}

// Every CLI call runs on the real socket while fake time moves on, so a follow that sleeps still ends.
export async function cli(fm: FakeMac, m: Mac, argv: string[]): Promise<number> {
  let code: number | undefined;
  const p = m.cli(argv).then((c) => void (code = c));
  await until(fm, `taskbox ${argv.join(" ")}`, () => code !== undefined, 3_000);
  await p;
  return code!;
}
