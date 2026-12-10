// Setup as an ordered machine (SETUP_AFTER, row SU, invariant 21), the whole-Mac account (row B.wholeMac, invariant
// 22), and the shell's read-only parts of it: the account list, the FileVault line, the guest's one-shot reads, and
// the agent that keeps running past an error nothing handled.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { say } from "../src/copy/copy.ts";
import { checkInvariants, create, type Event, migrate, type Model, SETUP_AFTER, SETUP_STEPS, stored } from "../src/engine/index.ts";
import { checkLines } from "../src/shell/diagnose.ts";
import { accountsOf } from "../src/shell/host.ts";
import { keepRunning } from "../src/shell/service.ts";
import { JOB_MESSAGE_READ, jobHasSecrets } from "../src/shell/work/vm.ts";
import { WORKER_GREP, WORKER_READ } from "../src/shell/work/worker-log.ts";
import { ACCOUNT, ALL_OFFERS, Box, installed, MAC_B, paired, WHOLE_MAC } from "./engine-kit.ts";

const broken = (prev: Model, next: Model, event: Event = { type: "tick" }) => checkInvariants(next, { prev, now: 0, event, effects: [] }).map((b) => b.n);

describe("setup goes in order", () => {
  test("every step comes after the one before it, the installer first", () => {
    expect(SETUP_STEPS[0]).toBe("installer");
    for (let i = 1; i < SETUP_STEPS.length; i++) expect(SETUP_AFTER[SETUP_STEPS[i]!]).toEqual([SETUP_STEPS[i - 1]!]);
  });

  test("a step can't start before those it comes after; invariant 21 catches a model where one did", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    b.no({ type: "setup-step", step: "checks", state: "doing" }, /tried its checks step before whole-mac/);
    const early = structuredClone(b.m);
    early.install.setup.tailscale = { state: "done" };
    expect(broken(b.m, early)).toContain(21);
  });
});

describe("the whole-Mac account", () => {
  test("only at this Mac; never the account taskbox runs as, nor one of macOS's own", () => {
    const b = paired(installed({ ...ALL_OFFERS, host: false }));
    b.no({ type: "set-whole-mac", by: b.from(MAC_B), account: WHOLE_MAC }, /on taskbox-1, use Taskbox's menu or taskbox on taskbox-1 itself/);
    b.no({ type: "set-whole-mac", by: b.me(), account: { ...ACCOUNT } }, /the account taskbox runs as/);
    b.no({ type: "set-whole-mac", by: b.me(), account: { ...WHOLE_MAC, uid: 88, name: "_www" } }, /isn't an account on this Mac/);
    b.ok({ type: "set-whole-mac", by: b.me(), account: WHOLE_MAC });
    expect(b.m.settings.wholeMac).toEqual(WHOLE_MAC);
  });

  test("whole-Mac work waits for one, and while it waits or runs the account can't change", () => {
    const b = installed({ ...ALL_OFFERS, host: false });
    b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS });
    const ws = { id: "ws", kind: "host" as const, shape: "workspace" as const, wholeMac: true, memoryGB: 0 };
    b.no({ type: "submit", by: b.me(), item: ws }, new RegExp(say("whole.none", { mac: b.m.self.name }).slice(0, 30)));
    b.ok({ type: "set-whole-mac", by: b.me(), account: WHOLE_MAC });
    b.submit(ws);
    b.no({ type: "set-whole-mac", by: b.me() }, /whole-Mac work is waiting or running here/);
  });

  test("invariant 22: never the account taskbox runs as; never whole-Mac work taken with no account", () => {
    const b = installed();
    const own = structuredClone(b.m);
    own.settings.wholeMac = { ...ACCOUNT };
    expect(broken(b.m, own)).toContain(22);
    const none = structuredClone(b.m);
    delete none.settings.wholeMac;
    none.items.ws = { id: "ws", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0, state: "waiting", holder: b.m.self.name, from: b.m.self.name, queuedAt: 0, since: 0, ran: false };
    expect(broken(b.m, none)).toContain(22);
  });

  test("Remove forgets it", () => {
    const b = installed();
    b.ok({ type: "remove", by: b.me() });
    b.ok({ type: "removal-done" });
    expect(b.m.settings.wholeMac).toBeUndefined();
  });

  test("an older Mac past setup gets the step skipped, never sent back to it; one before it gets it pending", () => {
    const b = installed();
    const s = stored(b.m) as unknown as { install: { setup: Record<string, unknown> } };
    delete s.install.setup["whole-mac"];
    const up = migrate(s as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid }));
    expect(up.install.setup["whole-mac"]).toEqual({ state: "skipped", detail: say("whole.choose") });
    const early = new Box();
    early.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    const e = stored(early.m) as unknown as { install: { setup: Record<string, unknown> } };
    delete e.install.setup["whole-mac"];
    expect(migrate(e as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid })).install.setup["whole-mac"]).toEqual({ state: "pending" });
  });
});

describe("this Mac's accounts, read only", () => {
  test("its people's accounts by UID and GeneratedUID; macOS's own, and odd names, left out", () => {
    const ids = ["_mbsetupuser   248", "daemon         1", "nobody         -2", "root           0", "builder        501", "studio         502", "odd;name       503", "noguid         504"].join("\n");
    const guids = ["_mbsetupuser 1111", `builder ${ACCOUNT.guid.toLowerCase()}`, `studio ${WHOLE_MAC.guid}`, "odd;name 66666666-7777-8888-9999-AAAAAAAAAAAB"].join("\n");
    expect(accountsOf(ids, guids)).toEqual([ACCOUNT, WHOLE_MAC]);
  });
});

describe("FileVault, the person's choice", () => {
  test("taskbox check says what it means, once, last, and never as something to fix", () => {
    expect(checkLines("box", [], [], true)).toEqual(["box: every check passes.", `box: ${say("check.filevault")}`]);
    expect(checkLines("box", [], [], false)).toEqual(["box: every check passes."]);
    expect(checkLines("box", ["clock"], [], true).at(-1)).toBe(`box: ${say("check.filevault")}`);
    expect(say("check.filevault")).not.toMatch(/Fix|turn (it )?off/i);
  });
});

describe("the guest reads each worker log once", () => {
  const sh = (script: string, ...args: string[]) => Bun.spawnSync(["/bin/sh", "-c", script, "sh", ...args]);

  test("the job message: from its line on, capped, and nothing when the log holds none (after its tries)", () => {
    const dir = mkdtempSync(join(tmpdir(), "diag-"));
    writeFileSync(join(dir, "Worker_20261204-100000-utc.log"), `[a INFO Worker] starting\n[b INFO Worker] Job message:\n {"variables": {"KEY": {"value": "***", "isSecret": true}}}\n[c INFO Worker] next\n`);
    const r = sh(JOB_MESSAGE_READ, dir, "1000000");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().startsWith("[b INFO Worker] Job message:")).toBe(true);
    expect(jobHasSecrets(r.stdout.toString())).toBe(true);
    expect(sh(JOB_MESSAGE_READ, dir, "20").stdout.length).toBe(20);
  });

  test("steps: from the byte past those read, with tail, not the whole log", () => {
    const dir = mkdtempSync(join(tmpdir(), "diag-"));
    const line = "[2026-12-09 11:20:48Z INFO StepsRunner] Processing step: DisplayName='Build'\n";
    writeFileSync(join(dir, "Worker_1.log"), `${"x".repeat(50)}\n${line}`);
    const r = sh(WORKER_READ, dir, WORKER_GREP, "52", "1000000", "");
    expect(r.stdout.toString()).toBe(`${Buffer.byteLength(line)}\n${line}`);
    // No log yet: nothing read, nothing failed.
    expect(sh(WORKER_READ, mkdtempSync(join(tmpdir(), "diag-")), WORKER_GREP, "1", "1000000", "").stdout.toString()).toBe("0\n");
  });
});

describe("the agent keeps running", () => {
  test("a promise that failed with nothing waiting is logged plainly, with where to report it", () => {
    const logs: string[] = [];
    let handler: ((r: unknown) => void) | undefined;
    keepRunning((_e, f) => void (handler = f), (l) => logs.push(l));
    handler!(new Error("disk said no"));
    handler!("a plain reason");
    expect(logs).toEqual([say("agent.unhandled", { why: "disk said no" }), say("agent.unhandled", { why: "a plain reason" })]);
  });
});
