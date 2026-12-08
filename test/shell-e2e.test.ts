// End to end: two Macs, each the real background process (startShell: the agent, the CLI's socket and the peer
// listener) on temp folders, with the real work executors over a fake Tart. They pair through the CLI, one
// places a Linux VM job on the other, it runs, and its result shows on the first; then the box goes quiet and
// the first shows "lost contact". Both Macs share this Mac's loopback in place of the tailnet.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { httpTransport } from "../src/shell/net.ts";
import { main } from "../src/shell/main.ts";
import { startShell } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { ask, request } from "../src/shell/socket.ts";
import { pathsFor } from "../src/shell/store.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { workExecutors } from "../src/shell/work/index.ts";
import { FakeHost, personKey, proof, testKey } from "./shell-kit.ts";
import { FakeMac, SOFTNET, TART, UID } from "./work-fake.ts";

const loopback = (ip: string) => ip === "127.0.0.1";
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

// One Mac: its own folder, key and log; the box also runs VM work through the real executors.
async function macAt(name: string, fm: FakeMac, work: boolean) {
  const dir = mkdtempSync(`/tmp/tb-e2e-${name}-`); // short: the socket's path has a length limit
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = pathsFor(dir, join(dir, "state"));
  mkdirSync(paths.dir, { recursive: true });
  const logs: string[] = [];
  const fake = new FakeHost();
  const host = Object.assign(fake, {
    name: async () => name,
    tailnetAddress: () => "127.0.0.1",
    macos: async () => 26,
    account: async () => ({ uid: process.getuid!(), guid: "11111111-2222-3333-4444-555555555555", name: "builder" }),
    accountGone: async () => false,
    checks: async () => ({ failed: [], shown: [] }),
    tailscale: async () => "up" as const,
    tools: async () => ({ state: "done" as const, detail: "Tart" }),
    github: async () => ({ state: "done" as const, detail: "GitHub" }),
  });
  const x = workExecutors({ procs: fm, tart: { bin: TART, home: dir, softnet: SOFTNET }, uid: UID, state: join(paths.dir, "work"), noSecrets: () => false });
  const person = personKey();
  const shell = await startShell({
    paths, clock: fm, uid: process.getuid!(), key: testKey(), person: () => person.key, host, executors: work ? [x.host, x.vm] : [], transport: httpTransport(fm, loopback),
    binding: fileBinding(join(dir, "binding.json"), join(dir, "none")), unregister: async () => {}, log: (l) => void logs.push(l), peerPort: 0, allow: loopback,
  });
  let stopped = false;
  const stop = () => {
    if (!stopped) shell.stop();
    stopped = true;
  };
  cleanup.push(stop);
  const out: string[] = [];
  const io = (prompt: () => Promise<string>) => ({
    call: (r: Record<string, unknown>) => ask(paths.socket, r),
    stream: (r: Record<string, unknown>, f: (v: Record<string, unknown>) => boolean | void) => request(paths.socket, r, f),
    out: (l: string) => void out.push(l),
    tty: true,
    prompt,
    sleep: async () => {},
  });
  const cli = (argv: string[], prompt = async () => "") => main(argv, io(prompt), () => fm.now());
  // What Taskbox.app sends when the person types the code the other Mac shows and says yes.
  const confirm = async (peer: string, code: string) =>
    ask(paths.socket, { op: "confirm", peer, code, proof: await proof(person, { mac: name, on: name, action: "confirm-code", id: peer, at: fm.now() }) });
  return { name, shell, agent: shell.agent, port: shell.peerPort()!, logs, out, cli, confirm, stop };
}

// Fake time moves a second at a time while real HTTP runs between the two.
async function until(fm: FakeMac, what: string, ok: () => boolean, seconds = 600) {
  for (let i = 0; i < seconds && !ok(); i++) {
    await fm.advance(1_000);
    await Bun.sleep(1);
  }
  if (!ok()) throw new Error(`waited ${seconds} s for ${what}`);
}

test("two Macs pair over the CLI; a VM job placed on the box runs there and its result shows here; then lost contact", async () => {
  const fm = new FakeMac();
  const here = await macAt("mac-a", fm, false);
  const box = await macAt("box", fm, true);
  expect(box.logs).toContain(`answering other Macs on 127.0.0.1:${box.port}`);
  expect(await here.cli(["setup", "--offer", "none", "--yes"])).toBe(0);
  expect(await box.cli(["setup", "--offer", "vm", "--yes"])).toBe(0);

  // Pairing: this Mac asks, both show one code, and each side's person types the code the other shows, in the app.
  const boxShows = async () => ((await ask(box.agent.d.paths.socket, { op: "view" })).pairing as { peer: string; code: string }[]).find((p) => p.peer === "mac-a")!.code;
  expect(await here.cli(["pair", `127.0.0.1:${box.port}`])).toBe(0);
  const mine = /Code (\d{3}) (\d{3})/.exec(here.out.join("\n"))!.slice(1).join("");
  expect(await boxShows()).toBe(mine);
  expect(await here.cli(["pair", "confirm", "box", mine])).toBe(1); // the CLI can't: a person does, in the app
  expect((await here.confirm("box", await boxShows())).ok).toBe(true);
  expect((await box.confirm("mac-a", mine)).ok).toBe(true);
  // The box keeps the address mac-a spoke from. On one loopback the two differ by port; real Macs share one.
  box.agent.shell.addresses["mac-a"] = `127.0.0.1:${here.port}`;
  await until(fm, "each Mac to read the other", () => here.agent.view().peers[0]?.reach === "fresh" && box.agent.view().peers[0]?.reach === "fresh");

  // A Linux job placed from here runs on the box in a Tart VM behind Softnet, and its exit comes back.
  expect(await here.cli(["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "e2e-1", "--on", "box", "--", "make", "test"])).toBe(0);
  expect(here.out).toContain("e2e-1 placed on box.");
  expect(here.out.at(-1)).toBe("taskbox: e2e-1 done: exit 0"); // run followed its log over the wire to the end
  await until(fm, "the job to finish on the box", () => box.agent.model.items["e2e-1"]?.state === "done");
  expect(box.agent.model.items["e2e-1"]).toMatchObject({ state: "done", reason: "exit 0", from: "mac-a", vm: "tb-e2e-1" });
  expect(fm.argvs.some((a) => a[0] === TART && a[1] === "run" && a.includes("tb-e2e-1") && a.includes("--net-softnet"))).toBe(true);
  expect(fm.vms.size).toBe(0); // the clone is deleted
  await until(fm, "the result to show here", () => here.logs.some((l) => l.includes("box: e2e-1: exit 0")));
  await until(fm, "this Mac's read of the box", () => here.agent.model.peers.box?.read?.status.items.some((i) => i.id === "e2e-1" && i.state === "done") === true);
  expect(await here.cli(["job", "show", "e2e-1", "box"])).toBe(0);
  expect(here.out.at(-1)).toMatch(/^e2e-1 +done +linux +from mac-a: exit 0$/);

  // A long job runs; then the box stops answering. Here, after 3 min, its job shows lost contact, never Done.
  fm.commands.set("long", (_a, c) => c.line(STARTED));
  expect(await here.cli(["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "e2e-2", "--on", "box", "--detach", "--", "long"])).toBe(0);
  await until(fm, "the long job to run, seen from here", () => here.agent.model.peers.box?.read?.status.items.some((i) => i.id === "e2e-2" && i.state === "running") === true);
  box.stop();
  await until(fm, "lost contact", () => here.agent.view().alarms.some((a) => a.kind === "lost-contact" && a.id === "e2e-2"), 400);
  expect(here.agent.view().peers[0]?.reach).not.toBe("fresh");
}, 60_000);
