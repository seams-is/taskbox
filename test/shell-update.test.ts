// Workshop.app updates itself with Sparkle; the background process only restarts on the new app once no work
// runs, and workshop update has Sparkle check now. A Mac saved mid-update by Workshop's own updater (up to
// v4.0.0-rc.5) reads as installed, and what that updater kept is removed.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "../src/engine/index.ts";
import type { Runner } from "../src/shell/run.ts";
import { realRun } from "../src/shell/run.ts";
import { freshShell, load, save } from "../src/shell/store.ts";
import { CHECK_NOW, checkNow, dropOldUpdater, NOTIFYUTIL, Restarter } from "../src/shell/update/restart.ts";
import { ACCOUNT, BOX, installed } from "./engine-kit.ts";
import { FakeClock, FakeExecutor, installed as shellInstalled, mac, settle } from "./shell-kit.ts";
import { waitingFor } from "../src/engine/index.ts";
import { say } from "../src/copy/copy.ts";
import { tmp } from "./tmpclean.ts";
import { cliFor } from "./cli-kit.ts";
import { aboutLines } from "../src/shell/about.ts";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";

// A Workshop.app holding version v, as far as plutil reads it.
const setVersion = (a: string, v: string) =>
  writeFileSync(join(a, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>
`);
const app = (v: string) => {
  const a = join(tmp("workshop-app-"), "Workshop.app");
  mkdirSync(join(a, "Contents"), { recursive: true });
  setVersion(a, v);
  return a;
};

function world(o: { version?: string; installed?: string } = {}) {
  const b = installed();
  const a = app(o.installed ?? "4.0.0");
  let restarts = 0;
  const log: string[] = [];
  const r = new Restarter({ run: realRun, app: a, version: o.version ?? "4.0.0", model: () => b.m, log: (l) => log.push(l), restart: () => void restarts++ });
  return { b, a, r, log, restarts: () => restarts };
}

describe("the restart onto an updated app", () => {
  test("Sparkle put in a new version: the agent restarts on it at the first turn no work runs", async () => {
    const w = world();
    await w.r.init();
    w.b.submit({ id: "j" });
    w.b.ok({ type: "item-up", id: "j" });
    setVersion(w.a, "4.1.0");
    await w.r.turn();
    expect(w.restarts()).toBe(0);
    expect(w.r.restartDue()).toBe("4.1.0");
    w.b.ok({ type: "item-finished", id: "j", result: "exit 0" });
    w.b.ok({ type: "cleaned-up", id: "j" });
    await w.r.turn();
    expect(w.restarts()).toBe(1);
    expect(w.log.join("\n")).toContain("the app here is v4.1.0 now, updated from v4.0.0");
  });

  test("nothing changed: no restart and nothing due", async () => {
    const w = world();
    await w.r.init();
    await w.r.turn();
    expect(w.restarts()).toBe(0);
    expect(w.r.restartDue()).toBeUndefined();
  });

  test("an agent that didn't start from the app here (a build run from elsewhere) never restarts for it", async () => {
    const w = world({ version: "4.0.0", installed: "3.9.0" });
    await w.r.init();
    setVersion(w.a, "4.1.0");
    await w.r.turn();
    expect(w.restarts()).toBe(0);
    expect(w.r.restartDue()).toBeUndefined();
  });

  test("partway through setup it waits for no step to be running", async () => {
    const w = world();
    await w.r.init();
    w.b.m.install.state = "setting-up";
    w.b.m.install.setup.tailscale = { state: "doing" };
    setVersion(w.a, "4.1.0");
    await w.r.turn();
    expect(w.restarts()).toBe(0);
    w.b.m.install.setup.tailscale = { state: "done" };
    await w.r.turn();
    expect(w.restarts()).toBe(1);
  });

  test("queued work that never gets room doesn't hold the restart: nothing new starts meanwhile, and it is still queued after", async () => {
    const clock = new FakeClock();
    // Its own room check says no each time, as a host job's does when memory runs short: the start goes back to
    // waiting, and the engine, which counts room its own way, starts it again at once. So it reads as starting.
    const exec = new FakeExecutor(false);
    const noRoom = () => {
      for (const e of exec.seen.splice(0)) if (e.do === "start-item") exec.ctx!.report({ type: "item-no-room", id: e.id });
    };
    let r: Restarter | undefined;
    let restarts = 0;
    const a = mac(BOX, { clock, exec, restartDue: () => r?.restartDue() });
    await a.agent.start({ loop: false });
    shellInstalled(a.agent);
    const ap = app("4.0.0");
    r = new Restarter({ run: realRun, app: ap, version: "4.0.0", model: () => a.agent.model, log: () => {}, restart: () => void restarts++ });
    await r.init();
    expect(a.agent.local({ type: "submit", item: { id: "q", kind: "host", shape: "job", memoryGB: 4 } }, undefined, { command: ["true"] }).ok).toBe(true);
    await settle();
    noRoom();
    await settle();
    // No room: held a moment (W15), then the engine starts it again; the app's check finds it starting, so not yet.
    expect(a.agent.model.items.q!.state).toBe("waiting");
    clock.t += 20_000;
    await a.agent.turn();
    await settle();
    expect(a.agent.model.items.q!.state).toBe("starting");
    expect(exec.seen.filter((e) => e.do === "start-item")).toHaveLength(1);
    setVersion(ap, "4.1.0");
    await r.turn();
    expect(r.restartDue()).toBe("4.1.0");
    expect(restarts).toBe(0);
    // From the next turn the due restart holds new starts: the job goes back to waiting and stays, past its
    // no-room hold too. The restart is what it waits for first, so that is the reason it shows.
    noRoom();
    await settle();
    await a.agent.turn();
    await settle();
    expect(a.agent.model.items.q!.state).toBe("waiting");
    expect(a.agent.model.items.q!.noRoom).toBeDefined();
    expect(waitingFor(a.agent.model, a.agent.model.items.q!, a.agent.now)).toBe(say("item.wait-restart"));
    clock.t += 3 * 60_000;
    await a.agent.turn();
    await settle();
    expect(a.agent.model.items.q!.state).toBe("waiting");
    expect(exec.seen).toEqual([]);
    expect(waitingFor(a.agent.model, a.agent.model.items.q!, a.agent.now)).toBe(say("item.wait-restart"));
    await r.turn();
    expect(restarts).toBe(1);
    a.agent.stop();
    // The agent on the new version finds the job still queued in state.json, and it starts once there is room.
    const b = mac(BOX, { clock, dir: a.dir, key: a.key, host: a.host, exec: new FakeExecutor() });
    await b.agent.start({ loop: false });
    await settle();
    expect(b.agent.model.items.q!.state).not.toBe("failed");
    clock.t += 3 * 60_000;
    await b.agent.turn();
    await settle();
    expect(b.agent.model.items.q!.state).toBe("running");
  });
});

describe("workshop update", () => {
  test("posts the Darwin notification Workshop's Sparkle listens for, by notifyutil's full path", async () => {
    const seen: string[][] = [];
    const run: Runner = async (argv) => (seen.push(argv), { code: 0, stdout: "", stderr: "", timedOut: false, tooBig: false });
    expect(await checkNow(run)).toEqual({ ok: true, checking: true });
    expect(seen).toEqual([[NOTIFYUTIL, "-p", CHECK_NOW]]);
    const failed: Runner = async () => ({ code: 1, stdout: "", stderr: "no", timedOut: false, tooBig: false });
    const r = await checkNow(failed);
    expect(r.ok ? "" : r.why).toContain("Open Workshop and try again");
  });

  test("the name matches the one Updates.swift registers", () => {
    const swift = readFileSync(join(import.meta.dir, "..", "app", "Sources", "Updates.swift"), "utf8");
    expect(swift).toContain(`static let checkNowName = "${CHECK_NOW}"`);
  });

  test("the scheduled check is jittered: 60 to 75 minutes, a new interval each start", () => {
    const swift = readFileSync(join(import.meta.dir, "..", "app", "Sources", "Updates.swift"), "utf8");
    expect(swift).toContain("updater.updateCheckInterval = Updates.interval(Double.random(in: 0..<1))");
    expect(swift).toContain("static func interval(_ r: Double) -> TimeInterval { 3600 + 900 * min(max(r, 0), 1) }");
  });
});

describe("how Workshop's update check went", () => {
  // Workshop tells the background process after each check (Updates.swift): a failure, which was silent, is logged
  // and shown in status and about; a later good check clears status; about says whether Workshop is even open.
  test("is logged, a failure is in status until a check goes well, and about says it, or that Workshop is closed", async () => {
    const m = mac("mac-a", { clock: new FakeClock() });
    await m.agent.start({ loop: false });
    shellInstalled(m.agent);
    const c = cliFor(m.agent);
    expect(await c.io.call({ op: "update-said", state: "failed", why: "An error occurred in retrieving update information." })).toMatchObject({ ok: true });
    expect(m.logs).toContainEqual(expect.stringMatching(/^update check: the check at \d\d:\d\d failed: An error occurred in retrieving update information\. Workshop tries again within the hour, and workshop update checks now$/));
    expect(await c.go("status")).toBe(0);
    expect(c.out).toContainEqual(expect.stringMatching(/^  Updates: the check at \d\d:\d\d failed: An error occurred/));
    const updates = (l: string[]) => l.find((x) => x.startsWith("  updates"));
    expect(updates(aboutLines(await m.agent.about()))).toBe("  updates    Workshop isn't open here, so nothing checks for updates: open Workshop");
    m.agent.appOpen = 1;
    expect(updates(aboutLines(await m.agent.about()))).toMatch(/^  updates {4}the check at .* failed: An error occurred/);
    expect(await c.io.call({ op: "update-said", state: "up-to-date" })).toMatchObject({ ok: true });
    c.out.length = 0;
    expect(await c.go("status")).toBe(0);
    expect(c.out.join("\n")).not.toContain("Updates:");
    expect(updates(aboutLines(await m.agent.about()))).toMatch(/^  updates {4}checked at .*: this is the newest version$/);
    expect(await c.io.call({ op: "update-said", state: "found", version: "4.0.0-rc.7" })).toMatchObject({ ok: true });
    expect(updates(aboutLines(await m.agent.about()))).toMatch(/v4\.0\.0-rc\.7 is installing/);
    expect(await c.io.call({ op: "update-said", state: "maybe" })).toMatchObject({ ok: false });
  });

  test("Updates.swift tells each check's outcome, and Workshop's watch says it is Workshop's", () => {
    const src = (f: string) => readFileSync(join(import.meta.dir, "..", "app", "Sources", f), "utf8");
    expect(src("Updates.swift")).toContain("didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?");
    expect(src("Updates.swift")).toContain('"op": "update-said"');
    expect(src("Feed.swift")).toContain('["op": "watch", "app": true]');
  });
});

describe("from Workshop's own updater (v4.0.0-rc.5 and earlier)", () => {
  test("a state saved mid-update reads as installed, without what the updater kept", () => {
    const path = join(tmp("workshop-state-"), "state.json");
    const b = installed();
    save(path, b.m, freshShell());
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.model.install = { ...saved.model.install, state: "updating", updating: { phase: "proving", to: "4.0.0", from: "3.9.0", since: 0, phaseSince: 0, rollback: false }, bad: ["3.8.0"], previous: "3.9.0", pending: { version: "4.1.0", at: 0 } };
    writeFileSync(path, JSON.stringify(saved));
    const got = load(path, { name: BOX, uid: ACCOUNT.uid }, "4.0.0", b.now)!;
    expect(got.model.install.state).toBe("installed");
    const install = got.model.install as Model["install"] & Record<string, unknown>;
    for (const k of ["updating", "bad", "previous", "pending"]) expect(install[k]).toBeUndefined();
  });

  test("its kept copies and marker are removed at start", () => {
    const dir = tmp("workshop-support-");
    const store = join(dir, "app");
    mkdirSync(join(store, "4.0.0-rc.4.contents"), { recursive: true });
    writeFileSync(join(dir, "updating.json"), "{}");
    dropOldUpdater(store, join(dir, "updating.json"));
    expect(existsSync(store)).toBe(false);
    expect(existsSync(join(dir, "updating.json"))).toBe(false);
    dropOldUpdater(store, join(dir, "updating.json")); // and again, with nothing there
  });
});

describe("setup's Tools step", () => {
  test.serial("Tart is downloaded once, checked by hash, kept by version, and run by its full path", async () => {
    const { ensureTart, tartPath } = await import("../src/shell/setup/tart.ts");
    const { createHash } = await import("node:crypto");
    const { chmodSync } = await import("node:fs");
    const src = tmp("workshop-tart-src-");
    mkdirSync(join(src, "tart.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(src, "tart.app", "Contents", "MacOS", "tart"), "#!/bin/sh\necho 9.9.9\n");
    chmodSync(join(src, "tart.app", "Contents", "MacOS", "tart"), 0o755);
    const tgz = join(src, "tart.tar.gz");
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync("/usr/bin/tar", ["-czf", tgz, "-C", src, "tart.app"]).status).toBe(0);
    const bytes = new Uint8Array(readFileSync(tgz));
    const pin = { version: "9.9.9", url: "https://example.invalid/tart.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex") };
    let fetched = 0;
    const fetch = async () => (fetched++, new Response(bytes, { status: 200 }));
    const support = tmp("workshop-support-");
    const r = await ensureTart({ run: realRun, fetch, support, pin });
    expect(r).toEqual({ ok: true, path: tartPath(support, pin), fetched: true });
    expect(await ensureTart({ run: realRun, fetch, support, pin })).toMatchObject({ ok: true, fetched: false });
    expect(fetched).toBe(1);
    const bad = await ensureTart({ run: realRun, fetch, support: tmp("workshop-support-"), pin: { ...pin, sha256: "0".repeat(64) } });
    expect(bad.ok ? "" : bad.why).toContain("isn't the one Workshop pins");
  }, 30_000);
});

describe("Install updates automatically, off", () => {
  // Updates.swift says waits when Sparkle found an update it won't install by itself: about and the log say it
  // waits for the person, and how to install it; a waits on any other state is ignored.
  test("a found update waits for the person, and about says what to do", async () => {
    const m = mac("mac-a", { clock: new FakeClock() });
    await m.agent.start({ loop: false });
    shellInstalled(m.agent);
    m.agent.appOpen = 1;
    const c = cliFor(m.agent);
    const updates = async () => aboutLines(await m.agent.about()).find((x) => x.startsWith("  updates"));
    expect(await c.io.call({ op: "update-said", state: "found", version: "4.0.0-rc.8", waits: true })).toMatchObject({ ok: true });
    expect(await updates()).toMatch(/v4\.0\.0-rc\.8 is ready, and waits for you because Install updates automatically is off in Workshop's settings: choose Install Update/);
    expect(m.logs).toContainEqual(expect.stringMatching(/^update check: checked at \d\d:\d\d: v4\.0\.0-rc\.8 is ready, and waits for you/));
    expect(await c.io.call({ op: "update-said", state: "found", version: "4.0.0-rc.8", waits: false })).toMatchObject({ ok: true });
    expect(await updates()).toMatch(/v4\.0\.0-rc\.8 is installing/);
    expect(await c.io.call({ op: "update-said", state: "up-to-date", waits: true })).toMatchObject({ ok: true });
    expect(m.agent.updateSaid).not.toHaveProperty("waits");
  });

  test("Updates.swift says waits from Sparkle's own switch, and hands Sparkle's updater to the menu", () => {
    const swift = readFileSync(join(import.meta.dir, "..", "app", "Sources", "Updates.swift"), "utf8");
    expect(swift).toContain('"waits": !updater.automaticallyDownloadsUpdates');
    expect(swift).toContain("UpdateChoice.shared.attach(SparkleControl(updater))");
    expect(swift).toContain("observe(\\.canCheckForUpdates, options: [.initial, .new])");
  });

  // The menu's Check for Updates… and the Settings switch (UpdateChoice.swift), against a stand-in for Sparkle's
  // SPUUpdater: nothing of Sparkle's, and no window, runs.
  test.skipIf(!SWIFTC)("the switch is Sparkle's own setting, and the menu item checks only while Sparkle can", async () => {
    const { bin } = await buildSwift({
      dir: tmp("update-choice-swift-"),
      name: "update-choice",
      sources: [source("UpdateChoice.swift")],
      main: `@MainActor final class Fake: UpdaterControl {
  var stored: Bool        // what Sparkle keeps in the app's user defaults
  var allows = true       // Info.plist's SUAllowsAutomaticUpdates
  var checks = 0
  init(_ on: Bool) { stored = on }
  var automaticallyDownloadsUpdates: Bool {
    get { allows && stored }
    set { if allows { stored = newValue } }
  }
  func checkForUpdates() { checks += 1 }
}
func say(_ s: Any) { print(s) }
let none = UpdateChoice()
none.canCheckChanged(true)
none.check()
none.setAutoInstall(false)
say("none \\(none.attached) \\(none.autoInstall)")
let fake = Fake(true)
let c = UpdateChoice()
c.attach(fake)
say("attached \\(c.attached) \\(c.autoInstall) \\(fake.stored)")
c.check()
say("before can \\(fake.checks)")
c.canCheckChanged(true)
c.check()
say("can \\(fake.checks)")
c.canCheckChanged(false)
c.check()
say("cannot \\(fake.checks)")
c.setAutoInstall(false)
say("off \\(c.autoInstall) \\(fake.stored)")
c.setAutoInstall(true)
say("on \\(c.autoInstall) \\(fake.stored)")
let kept = UpdateChoice()
kept.attach(Fake(false))
say("kept \\(kept.autoInstall)")
fake.allows = false
c.setAutoInstall(true)
say("disallowed \\(c.autoInstall)")
`,
    });
    const r = await run([bin]);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().split("\n")).toEqual([
      "none false false",
      "attached true true true", // on by default: what Sparkle holds, read, not set, at launch
      "before can 0", // dimmed until Sparkle says it can check
      "can 1",
      "cannot 1",
      "off false false", // the person's choice goes to Sparkle, which keeps it
      "on true true",
      "kept false", // a choice made before is read back as Sparkle kept it
      "disallowed false", // Sparkle's word wins when it won't take the switch
    ]);
  });
});
