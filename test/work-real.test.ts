// Opt-in, on a Mac with the pinned Tart and the Cirrus Labs Ubuntu image cached: TASKBOX_REAL_TART=1 bun test
// test/work-real.test.ts. Runs the smallest Linux VM job end to end with real Tart, and a real host job, and
// cleans up. A Mac without taskbox's pkg has no setuid Softnet, so the VM uses Tart's own network here;
// nothing else may. TASKBOX_TART names Tart (default ~/.tart/bin/tart.app/Contents/MacOS/tart) and
// TASKBOX_REAL_IMAGE the image.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Fact, Item } from "../src/engine/index.ts";
import { realClock } from "../src/clock.ts";
import type { ExecutorCtx } from "../src/shell/effects.ts";
import { folderIn } from "../src/shell/work/folder.ts";
import { realProcs, Tart, workExecutors, type WorkOrder } from "../src/shell/work/index.ts";

const ON = process.env.TASKBOX_REAL_TART === "1";
const home = userInfo().homedir;
const BIN = process.env.TASKBOX_TART ?? join(home, ".tart/bin/tart.app/Contents/MacOS/tart");
const IMAGE = process.env.TASKBOX_REAL_IMAGE ?? "ghcr.io/cirruslabs/ubuntu:latest";

function setup(items: Record<string, Item>, orders: Record<string, WorkOrder>) {
  const procs = realProcs(realClock);
  const root = mkdtempSync(join(tmpdir(), "work-real-"));
  const tartConfig = { bin: BIN, home, softnet: null, tartHome: join(home, ".tart") };
  const events: Fact[] = [];
  const lines: string[] = [];
  const x = workExecutors({ procs, tart: tartConfig, uid: userInfo().uid, disk: root, state: join(root, "state"), noSecrets: () => false, onLine: (_i, l) => lines.push(l) });
  const ctx: ExecutorCtx = {
    now: () => realClock.now(),
    item: (id) => items[id],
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
  return { procs, root, events, lines, ctx, until, tart: new Tart(procs, tartConfig), ...x };
}

const it = (id: string, kind: Item["kind"], memoryGB: number, vm?: string): Item => ({ id, kind, shape: "job", memoryGB, state: "starting", holder: "here", from: "here", queuedAt: 0, since: 0, ran: false, ...(vm ? { vm } : {}) });

(ON ? test.serial : test.skip)(
  "a Linux VM job, for real: code in, command run, exit as the result, outputs out, VM deleted",
  async () => {
    const id = `real-${realClock.now().toString(36)}`;
    const vm = `tb-${id}`;
    const code = mkdtempSync(join(tmpdir(), "work-real-code-"));
    writeFileSync(join(code, "job.sh"), '#!/bin/sh\necho "hello from $(uname -s)"\nmkdir -p out && echo made > out/result.txt\nexit 3\n', { mode: 0o755 });
    const archive = join(code, "code.tar");
    const s = setup({ [id]: it(id, "linux", 2, vm) }, { [id]: { image: IMAGE, source: { archive, commit: "0000000" }, command: ["./job.sh"], outputs: ["out"] } });
    expect((await s.procs.run({ argv: ["/usr/bin/tar", "-cf", archive, "-C", code, "job.sh"], env: { PATH: "/usr/bin:/bin" } })).ok).toBe(true);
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
  expect(s.lines).toContain(`got it's here in ${join(s.root, "ok", "src")}`);
});
