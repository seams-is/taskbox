// Opt-in, on a Mac with the pinned Tart and the Cirrus Labs Ubuntu image cached: TASKBOX_REAL_TART=1 bun test
// test/work-real.test.ts. Runs the smallest Linux VM job end to end with real Tart, and a real host job, and
// cleans up. A Mac without taskbox's pkg has no setuid Softnet, so the VM uses Tart's own network here;
// nothing else may. TASKBOX_TART names Tart (default ~/.tart/bin/tart.app/Contents/MacOS/tart) and
// TASKBOX_REAL_IMAGE the image.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Fact, Item } from "../src/engine/index.ts";
import { realClock } from "../src/shell/clock.ts";
import type { ExecutorCtx } from "../src/shell/effects.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { sha256, SOURCE_FILE } from "../src/shell/work/order.ts";
import { realProcs, Tart, workExecutors, type WorkOrder } from "../src/shell/work/index.ts";
import { main } from "../src/shell/main.ts";
import { httpTransport } from "../src/shell/net.ts";
import { isTailscaleAddress } from "../src/shell/tailnet.ts";
import { startShell } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { ask, request } from "../src/shell/socket.ts";
import { pathsFor } from "../src/shell/store.ts";
import { FakeHost, fakeApp, personKey, testKey } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

const ON = process.env.TASKBOX_REAL_TART === "1";
const home = userInfo().homedir;
const BIN = process.env.TASKBOX_TART ?? join(home, ".tart/bin/tart.app/Contents/MacOS/tart");
const IMAGE = process.env.TASKBOX_REAL_IMAGE ?? "ghcr.io/cirruslabs/ubuntu:latest";

// A stand-in for the helper's client: runs as this account, in a home of its own, as the helper would as host work.
function standIn(root: string): { client: string; home: string } {
  const home = join(root, "host-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const client = join(root, "taskbox-host");
  writeFileSync(
    client,
    `#!/bin/sh\nH='${home}'\ncase "$1" in\nstatus) echo "here-host $(/usr/bin/id -u) $H 0"; exit 0 ;;\nrun) shift; printf '\\001taskbox-host pid %s\\n' $$ >&2; cd "$H" || exit 212; umask 077; exec /usr/bin/env -i HOME="$H" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=en_US.UTF-8 "$@" ;;\nesac\nexit 2\n`,
    { mode: 0o755 },
  );
  return { client, home };
}

function setup(items: Record<string, Item>, orders: Record<string, WorkOrder>) {
  const procs = realProcs(realClock);
  const root = tmp("work-real-");
  const hw = standIn(root);
  const tartConfig = { bin: BIN, home, softnet: null, tartHome: join(home, ".tart") };
  const events: Fact[] = [];
  const lines: string[] = [];
  const x = workExecutors({ procs, tart: tartConfig, uid: userInfo().uid, hostClient: hw.client, state: join(root, "state"), noSecrets: () => false, onLine: (_i, l) => lines.push(l) });
  const ctx: ExecutorCtx = {
    now: () => realClock.now(),
    item: (id) => items[id],
    service: () => undefined,
    me: () => "here",
    nameOf: (m) => m,
    payload: (id) => orders[id] as unknown as Record<string, unknown>,
    dir: (id) => {
      mkdirSync(join(root, id), { recursive: true });
      return join(root, id);
    },
    report: (e) => events.push(e),
    log: (l) => console.log(`taskbox: ${l}`),
  };
  const until = async (id: string, types: Fact["type"][], ms: number) => {
    for (let w = 0; w < ms && !events.some((e) => "id" in e && e.id === id && types.includes(e.type)); w += 250) await realClock.sleep(250);
  };
  return { procs, root, home: hw.home, events, lines, ctx, until, tart: new Tart(procs, tartConfig), ...x };
}

const it = (id: string, kind: Item["kind"], memoryGB: number, vm?: string): Item => ({ id, kind, shape: "job", memoryGB, state: "starting", from: "here", queuedAt: 0, since: 0, ran: false, ...(vm ? { vm } : {}) });

(ON ? test.serial : test.skip)(
  "a Linux VM job, for real: code in, command run, exit as the result, outputs out, VM deleted",
  async () => {
    const id = `real-${realClock.now().toString(36)}`;
    const vm = `tb-${id}`;
    const code = tmp("work-real-code-");
    writeFileSync(join(code, "job.sh"), '#!/bin/sh\necho "hello from $(uname -s)"\nmkdir -p out && echo made > out/result.txt\nexit 3\n', { mode: 0o755 });
    const archive = join(code, "code.tar");
    const orders: Record<string, WorkOrder> = {};
    const s = setup({ [id]: it(id, "linux", 2, vm) }, orders);
    expect((await s.procs.run({ argv: ["/usr/bin/tar", "-cf", archive, "-C", code, "job.sh"], env: { PATH: "/usr/bin:/bin" } })).ok).toBe(true);
    // As the submitting Mac sends it: the bytes in the item's own folder, with their size and hash.
    const bytes = readFileSync(archive);
    writeFileSync(join(s.ctx.dir(id), SOURCE_FILE), bytes);
    orders[id] = { image: IMAGE, source: { commit: "0000000", size: bytes.length, sha256: sha256(bytes) }, command: ["./job.sh"], outputs: ["out"] };
    try {
      const t0 = realClock.now();
      await s.vm.handle({ do: "start-item", id, vm }, s.ctx);
      await s.until(id, ["item-finished", "item-start-failed"], 180_000);
      expect(s.events.map((e) => e.type)).toEqual(["item-up", "item-beat", "item-finished"]);
      expect(s.events.at(-1)).toEqual({ type: "item-finished", id, result: "exit 3" });
      expect(s.lines).toContain("hello from Linux");
      expect(await s.vm.alive()).toEqual([id, vm]);
      expect((await s.vm.observe(s.ctx)).vms).toContainEqual({ name: vm, os: "linux", taskbox: true, memoryGB: 2 });
      await s.vm.handle({ do: "clean-up", id }, s.ctx);
      expect(s.events.at(-1)).toEqual({ type: "cleaned-up", id });
      const list = await s.procs.run({ argv: ["/usr/bin/tar", "-tf", folderIn(s.ctx.dir(id)).outputs], env: { PATH: "/usr/bin:/bin" } });
      expect(list.stdout).toContain("out/result.txt");
      expect(((await s.tart.list()) ?? []).some((v) => v.Name === vm)).toBe(false);
      expect(await s.vm.alive()).toEqual([]);
      console.log(`taskbox: real Linux VM job ran end to end in ${((realClock.now() - t0) / 1000).toFixed(1)} s; its log:\n${readFileSync(folderIn(s.ctx.dir(id)).log, "utf8")}`);
    } finally {
      await s.tart.stop(vm);
      await s.tart.delete(vm);
    }
  },
  10 * 60_000,
);

(ON ? test.serial : test.skip)("a host job, for real: the login shell, variables on stdin, exit as the result; a missing command fails to launch", async () => {
  const s = setup({ ok: it("ok", "host", 1), gone: it("gone", "host", 1) }, { ok: { command: ["/bin/sh", "-c", 'echo "got $GREETING in $PWD"; exit 4'], env: { GREETING: "it's here" } }, gone: { command: ["no-such-command-here"] } });
  for (const id of ["ok", "gone"]) {
    await s.host.handle({ do: "start-item", id }, s.ctx);
    await s.until(id, ["item-finished", "item-start-failed"], 20_000);
    await s.host.handle({ do: "clean-up", id }, s.ctx);
  }
  expect(s.events.filter((e) => e.type !== "item-beat").map((e) => `${e.type} ${"id" in e ? e.id : ""}`)).toEqual(["item-up ok", "item-finished ok", "cleaned-up ok", "item-start-failed gone", "cleaned-up gone"]);
  expect(s.events.find((e) => e.type === "item-finished")).toMatchObject({ result: "exit 4" });
  expect(s.lines).toContain(`got it's here in ${join(s.home, "jobs", "ok", "src")}`);
});

// The whole path for real: the CLI over the agent's socket places a Linux job, the background process
// (startShell, in a temp folder, with a test key and a fake Mac's facts) starts it, and the VM executor runs it in
// real Tart. Nothing of this Mac's own taskbox is touched.
(ON ? test.serial : test.skip)(
  "the full path, for real: CLI to agent to the VM executor, exit as the result, the VM deleted",
  async () => {
    const dir = mkdtempSync("/tmp/tb-real-");
    const paths = pathsFor(dir, join(dir, "state"));
    const logs: string[] = [];
    const x = workExecutors({ procs: realProcs(realClock), tart: { bin: BIN, home, softnet: null }, uid: userInfo().uid, hostClient: standIn(dir).client, state: join(paths.dir, "work"), noSecrets: () => false });
    const host = Object.assign(new FakeHost(), {
      name: async () => "real-box",
      macos: async () => 26,
      account: async () => ({ uid: userInfo().uid, guid: "11111111-2222-3333-4444-555555555555", name: userInfo().username }),
      accountGone: async () => false,
      accounts: async () => [{ uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" }],
      openUsers: async () => {},
      checks: async () => ({ failed: [], shown: [] }),
      tailscale: async () => "up" as const,
      tools: async () => ({ state: "done" as const, detail: BIN }),
      github: async () => ({ state: "done" as const, detail: "GitHub" }),
    });
    const person = personKey();
    const shell = await startShell({
      paths, clock: realClock, uid: userInfo().uid, caller: () => undefined, key: testKey(), person: () => person.key, host, executors: [x.host, x.vm], transport: httpTransport(realClock, isTailscaleAddress), networks: [{ allows: isTailscaleAddress, listen: () => [] }],
      binding: fileBinding(join(dir, "binding.json"), join(dir, "none")), unregister: async () => {}, log: (l) => void logs.push(l),
    });
    const app = fakeApp(paths.socket, person, await host.name(), () => realClock.now());
    const out: string[] = [];
    const io = { call: (r: Record<string, unknown>) => ask(paths.socket, r), stream: (r: Record<string, unknown>, f: (v: Record<string, unknown>) => boolean | void) => request(paths.socket, r, f), out: (l: string) => void out.push(l), tty: false, prompt: async () => "", sleep: (ms: number) => realClock.sleep(ms) };
    const cli = (argv: string[]) => main(argv, io, () => realClock.now());
    const id = `real-full-${realClock.now().toString(36)}`;
    try {
      const t0 = realClock.now();
      expect(await cli(["setup", "--offer", "vm", "--yes"])).toBe(0);
      expect(await cli(["run", "--kind", "linux", "--memory", "2", "--image", IMAGE, "--id", id, "--", "/bin/sh", "-c", 'echo "hello from $(uname -s)"; exit 3'])).toBe(0);
      const item = () => shell.agent.model.items[id];
      for (let w = 0; w < 300 && !["done", "failed", "cancelled"].includes(item()?.state ?? ""); w++) await realClock.sleep(1_000);
      expect([item()?.state, item()?.reason]).toEqual(["done", "exit 3"]);
      expect(readFileSync(folderIn(join(paths.items, id)).log, "utf8")).toContain("hello from Linux");
      expect(((await new Tart(realProcs(realClock), { bin: BIN, home, softnet: null }).list()) ?? []).some((v) => v.Name === `tb-${id}`)).toBe(false);
      expect(await cli(["job", "show", id])).toBe(0);
      console.log(`taskbox: CLI to agent to real Tart in ${((realClock.now() - t0) / 1000).toFixed(1)} s: ${out.at(-1)}`);
    } finally {
      app.stop();
      shell.stop();
      const t = new Tart(realProcs(realClock), { bin: BIN, home, softnet: null });
      await t.stop(`tb-${id}`);
      await t.delete(`tb-${id}`);
      if (logs.some((l) => l.startsWith("bug:"))) console.log(logs.join("\n"));
      rmSync(dir, { recursive: true, force: true });
    }
  },
  10 * 60_000,
);
