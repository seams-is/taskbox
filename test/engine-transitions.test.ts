// Every declared transition of the engine fires, and every guard refuses what it should, leaving the model
// as it was. The last check: each row of the table fired in at least one test.
import { afterAll, describe, expect, test } from "bun:test";
import {
  CAPACITY_TRANSITIONS, cmpVersion, computedTransition, create, HEALTH_TRANSITIONS, headline, REACH_TRANSITIONS, reach, ROWS, step, capacity, health,
  type Event, type Model, CONNECT_CHECK_MS, CONNECT_MS, RUN_LEASE_MS, SERVICE_START_MS, status, view, FILES_KEPT_MS, KEPT_MAX, KEPT_MS, migrate, peerOffers, PRIVATE_FILES_KEPT_MS, stored, waitingFor,
} from "../src/engine/index.ts";
import { ACCOUNT, ALL_OFFERS, answer, Box, BOX, FIRED, H, installed, KEY_B, KEY_C, M, MAC_B, MAC_C, MANY, paired, relay, S, T0 } from "./engine-kit.ts";
import { say } from "../src/copy/copy.ts";

afterAll(() => {
  const missing = [...new Set(ROWS.map((r) => r.id))].filter((id) => !FIRED.has(id));
  expect(missing).toEqual([]);
});

describe("Install", () => {
  test("I1: the pkg opens setup; macOS older than 26 is refused", () => {
    const b = new Box();
    b.no({ type: "pkg-installed", version: "4.0.0", macos: 25 }, /macOS 26/);
    const r = b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    expect(b.m.install.state).toBe("setting-up");
    expect(b.m.install.setup.installer.state).toBe("done");
    expect(r.effects).toContainEqual({ do: "open-setup" });
  });

  test("I2: setup ends by itself once every step is done or skipped, and the box starts Open", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    b.ok({ type: "account-read", account: ACCOUNT });
    b.ok({ type: "setup-step", step: "offers", state: "done" });
    expect(b.m.install.state).toBe("setting-up");
    b.no({ type: "setup-step", step: "offers", state: "doing" }, /can't go from done/);
    let r = b.ok({ type: "tick" });
    b.ok({ type: "setup-step", step: "account", state: "done" });
    // Nothing offers host jobs here, so the whole-Mac account isn't needed; with no account it can't be done.
    b.no({ type: "setup-step", step: "whole-mac", state: "done" }, /choose the account whole-Mac work runs in/);
    b.ok({ type: "setup-step", step: "whole-mac", state: "skipped" });
    for (const s of ["checks", "tailscale", "agent"] as const) r = b.ok({ type: "setup-step", step: s, state: "done" });
    expect(b.m.install.state).toBe("setting-up");
    r = b.ok({ type: "setup-step", step: "pair", state: "done" });
    expect(r.fired).toContain("I2");
    expect(b.m.install.state).toBe("installed");
    expect(b.m.admission.state).toBe("open");
    expect(r.effects).toContainEqual({ do: "announce", what: "installed" });
  });

  test("setup steps: waiting on you, failed and retried; the account step needs the account confirmed", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    b.no({ type: "setup-step", step: "account", state: "done" }, /confirm the account/);
    b.no({ type: "account-read", account: { ...ACCOUNT, uid: 502 } }, /the one at the screen/);
    // A step starts only after those before it (SETUP_AFTER).
    b.no({ type: "setup-step", step: "tailscale", state: "doing" }, /tried its tailscale step before checks/);
    b.ok({ type: "setup-step", step: "offers", state: "done" });
    b.ok({ type: "account-read", account: ACCOUNT });
    b.ok({ type: "setup-step", step: "account", state: "done" });
    b.ok({ type: "setup-step", step: "whole-mac", state: "skipped" });
    b.ok({ type: "setup-step", step: "checks", state: "doing" });
    b.ok({ type: "setup-step", step: "checks", state: "skipped" });
    b.ok({ type: "setup-step", step: "tailscale", state: "waiting-on-you", detail: "Tailscale sign-in" });
    b.ok({ type: "setup-step", step: "tailscale", state: "failed", detail: "VPN not approved" });
    b.ok({ type: "setup-step", step: "tailscale", state: "failed", detail: "Tailscale isn't installed" });
    expect(b.m.install.setup.tailscale).toEqual({ state: "failed", detail: "Tailscale isn't installed" });
    b.ok({ type: "setup-step", step: "tailscale", state: "doing" });
    expect(b.m.install.setup.tailscale).toEqual({ state: "doing", detail: undefined });
    b.ok({ type: "setup-step", step: "checks", state: "done" });
    b.no({ type: "setup-step", step: "checks", state: "done", detail: "again" }, /can't go from done to done/);
  });

  test("I3: cancel setup removes taskbox's own files", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    const r = b.ok({ type: "cancel-setup", by: b.me() });
    expect(b.m.install.state).toBe("not-installed");
    expect(r.effects).toEqual([{ do: "unregister-agent" }, { do: "delete-own-files" }]);
  });

  test("versions order as semver does: rc.10 after rc.9, a candidate before its release", () => {
    const sorted = ["4.0.0", "4.0.0-rc.10", "3.0.0-rc.10", "4.0.0-rc.9", "4.0.1", "4.0.0-rc.2", "4.10.0", "4.9.0"].sort(cmpVersion);
    expect(sorted).toEqual(["3.0.0-rc.10", "4.0.0-rc.2", "4.0.0-rc.9", "4.0.0-rc.10", "4.0.0", "4.0.1", "4.9.0", "4.10.0"]);
    expect(cmpVersion("v4.0.0-rc.4", "4.0.0-rc.4")).toBe(0);
  });

  test("REC: the app updated (Sparkle) or a pkg put in, the version that starts is the one installed", () => {
    const b = installed();
    b.submit({ id: "j1" });
    b.ok({ type: "agent-started", version: "4.1.0", alive: [] });
    expect(b.m.install).toMatchObject({ state: "installed", version: "4.1.0" });
  });

  test("I8 and I9: Remove refuses running work unless Remove now; waiting work is cancelled and its Mac told", () => {
    const b = paired(installed());
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    b.submit({ id: "wait", kind: "macos", memoryGB: 60 }, b.from(MAC_B));
    b.no({ type: "remove", by: b.me() }, /Remove now/);
    let r = b.ok({ type: "remove", by: b.me(), now: true });
    expect(b.m.install.state).toBe("removing");
    expect(b.item("run").state).toBe("ending");
    expect(b.item("wait")).toMatchObject({ state: "cancelled", reason: "taskbox removed by the-box" });
    expect(r.effects).toContainEqual({ do: "tell", mac: MAC_B, id: "wait", text: "taskbox removed by the-box" });
    b.no({ type: "removal-done" }, /still cleaning up/);
    b.ok({ type: "cleaned-up", id: "run" });
    r = b.ok({ type: "removal-done" });
    expect(b.m.install.state).toBe("not-installed");
    expect(r.effects.map((e) => e.do)).toEqual(["announce", "unregister-agent"]);
  });

  test("I8, I9.step and REC: Remove everything is kept through a restart, and each step is the headline's detail", () => {
    const b = installed();
    let r = b.ok({ type: "remove", by: b.me(), everything: true });
    expect(b.m.install.removal).toEqual({ everything: true });
    expect(r.effects).toContainEqual({ do: "run-removal", everything: true });
    b.ok({ type: "removal-step", text: "deleting taskbox's VMs and images: 1 of 2 (12 GB)" });
    expect(headline(status(b.m, b.now))).toEqual({ word: "Removing", detail: "deleting taskbox's VMs and images: 1 of 2 (12 GB)" });
    r = b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(r.effects).toContainEqual({ do: "run-removal", everything: true });
    b.ok({ type: "removal-done" });
    expect(b.m.install.removal).toBeUndefined();
    b.no({ type: "removal-step", text: "late" });
    // Keep my data: the same removal, with nothing of the person's deleted.
    const k = installed();
    expect(k.ok({ type: "remove", by: k.me() }).effects).toContainEqual({ do: "run-removal", everything: false });
  });

  test("a refused fact says what it was refused from, as a bug", () => {
    const b = installed();
    b.submit({ id: "j1" });
    const r = b.no({ type: "item-finished", id: "j1", result: "exit 0" });
    expect(r.refused).toMatchObject({ bug: true, from: "item j1 starting" });
    const t = b.no({ type: "removal-done" });
    expect(t.refused?.from).toBe("install installed");
  });

  test("I11: the bound account was removed; the user now at the Mac sets the box up again", () => {
    const old = installed(ALL_OFFERS, MANY);
    old.submit({ id: "j1" });
    old.serve({ id: "s1" });
    const b = new Box({ ...structuredClone(old.m), self: { name: BOX, uid: 502 } });
    b.now = old.now;
    b.no({ type: "pause", by: b.me() }, /runs as builder/);
    b.no({ type: "tick" }, /runs as builder/);
    b.no({ type: "set-up-again", by: b.me(false), account: { uid: 502, guid: "g2", name: "other" }, boundAccountGone: true }, /a person/);
    const r = b.ok({ type: "set-up-again", by: b.me(), account: { uid: 502, guid: "g2", name: "other" }, boundAccountGone: true });
    expect(b.m.install.state).toBe("setting-up");
    expect(b.m.install.account).toBeUndefined();
    expect(b.item("j1")).toMatchObject({ state: "failed", reason: "interrupted: the account taskbox runs as was removed" });
    expect(b.service("s1")).toMatchObject({ state: "failed", reason: "interrupted: the account taskbox runs as was removed" });
    expect(r.fired).toContain("SV15(s1)");
    expect(r.effects).toContainEqual({ do: "open-setup" });
    // The old user, still there, can't be set up over.
    const same = installed();
    same.no({ type: "set-up-again", by: same.me(), account: ACCOUNT, boundAccountGone: true }, /still on this Mac/);
    const live = new Box({ ...structuredClone(old.m), self: { name: BOX, uid: 502 } });
    live.no({ type: "set-up-again", by: live.me(), account: { uid: 502, guid: "g2", name: "other" }, boundAccountGone: false }, /still on this Mac/);
  });

  test("I.account: a rename changes only the name peers are told; another account is refused", () => {
    const b = installed();
    b.ok({ type: "account-read", account: { ...ACCOUNT, name: "renamed" } });
    expect(b.m.install.account?.name).toBe("renamed");
    b.no({ type: "account-read", account: { ...ACCOUNT, guid: "other" } }, /different account/);
  });

  test("REC: each agent start re-asks for the step under way, deletes stale runners and sweeps leaked VMs", () => {
    const b = installed();
    b.ok({ type: "facts", facts: { vms: [{ name: "tb-old", os: "linux", taskbox: true, memoryGB: 8 }, { name: "mine", os: "macos", taskbox: false, memoryGB: 8 }] } });
    const r = b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(r.fired).toEqual(["REC", "RQ2(github)"]);
    expect(r.effects).toEqual([{ do: "delete-stale-runners" }, { do: "stop-vm", vm: "tb-old", why: "leak: no item owns it" }]);
  });
});

describe("Admission", () => {
  test("A1: Pause stops starts and warm VMs; running work finishes; a second Pause says who paused", () => {
    const b = paired(installed());
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    const r = b.ok({ type: "pause", by: b.me() });
    expect(r.effects).toContainEqual({ do: "stop-vm", vm: "warm-1", why: "paused" });
    b.submit({ id: "next" });
    expect(b.item("next").state).toBe("waiting");
    expect(b.item("run").state).toBe("running");
    b.no({ type: "pause", by: b.from(MAC_B) }, /already paused by the-box/);
  });

  test("A2 and A3: Pause now cancels what runs, by whom; waiting work stays queued", () => {
    const b = paired(installed());
    b.submit({ id: "a" });
    b.submit({ id: "b" });
    b.ok({ type: "item-up", id: "a" });
    b.submit({ id: "c", kind: "macos", memoryGB: 60 });
    let r = b.ok({ type: "pause-now", by: b.from(MAC_B) });
    expect(r.fired).toEqual(["A2", "W10(a)", "W9(b)"]);
    expect(b.item("a").ending).toEqual({ to: "cancelled", reason: "by mac-b (pause now)" });
    expect(b.item("c").state).toBe("waiting");
    b.ok({ type: "cleaned-up", id: "a" });
    expect(b.item("a").state).toBe("cancelled");
    r = b.ok({ type: "pause-now", by: b.me() });
    expect(r.fired).toEqual(["A3"]);
  });

  test("A4: Resume carries the pause it saw; a pause since then wins", () => {
    const b = paired(installed());
    b.ok({ type: "pause", by: b.me() });
    const seen = b.m.admission.generation;
    b.ok({ type: "pause-now", by: b.from(MAC_B) });
    b.no({ type: "resume", by: b.me(), generation: seen }, /paused again by mac-b/);
    b.ok({ type: "resume", by: b.me(), generation: b.m.admission.generation });
    expect(b.m.admission.state).toBe("open");
    b.no({ type: "resume", by: b.me(), generation: b.m.admission.generation }, /not paused/);
  });

  test("B.quit: what runs ends, services close, warm VMs stop and nothing starts; only this Mac quits itself", () => {
    const b = paired(installed());
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    b.submit({ id: "a" });
    b.ok({ type: "item-up", id: "a" });
    b.no({ type: "quit", by: b.from(MAC_B) }, /another Mac can't ask for it/);
    const r = b.ok({ type: "quit", by: b.me() });
    expect(r.fired).toContain("B.quit");
    expect(b.item("a").ending).toEqual({ to: "cancelled", reason: "taskbox was quit on the-box" });
    expect(r.effects).toContainEqual({ do: "stop-vm", vm: "warm-1", why: "taskbox was quit on the-box" });
    b.no({ type: "warm-wanted", vm: "warm-2", kind: "linux", memoryGB: 8 }, /quitting/);
    b.submit({ id: "b" });
    b.tick(60 * S);
    expect(b.item("b").state).toBe("waiting");
  });

  test("A Mac that said it quit shows Stopped, not lost or asleep, until it answers again", () => {
    const b = paired(installed());
    answer(b, MAC_B, { stopped: true });
    const word = () => view(b.m, b.now).peers.find((p) => p.name === MAC_B)!.headline;
    expect(word()).toMatchObject({ word: "Stopped", detail: "taskbox was quit on mac-b: open Taskbox there to start it" });
    b.tick(10 * M);
    expect(word()?.word).toBe("Stopped");
    answer(b, MAC_B);
    expect(word()?.word).toBe("Ready");
  });
});

describe("Item", () => {
  // Here so this file's every-row check holds when it runs alone; what the checklist shows: test/progress.test.ts.
  test("W.progress: a running job's checklist is taken, and moves nothing", () => {
    const b = installed();
    b.submit({ id: "j1" });
    b.ok({ type: "item-up", id: "j1" });
    expect(b.ok({ type: "item-progress", id: "j1", progress: { steps: [{ name: "Build", state: "doing", at: 1 }] } }).fired).toEqual(["W.progress(j1)"]);
    expect(b.item("j1").state).toBe("running");
  });

  test("W2: pairing is the consent: host and whole-Mac work from a paired Mac start with no person, and the person here is told", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    b.submit({ id: "h", kind: "host", memoryGB: 1 }, b.from(MAC_B));
    expect(b.item("h").state).toBe("starting");
    b.ok({ type: "item-up", id: "h" });
    b.ok({ type: "item-finished", id: "h", result: "exit 0" });
    b.ok({ type: "cleaned-up", id: "h" });
    b.submit({ id: "whole", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 }, b.from(MAC_B));
    expect(b.item("whole").state).toBe("starting");
    expect(b.ok({ type: "item-up", id: "whole" }).effects).toContainEqual({ do: "notify", text: expect.stringMatching(/^mac-b is using this Mac \(whole-Mac, whole\)\..*Pause now in Taskbox.s menu.*taskbox job end whole/) });
    // Still refused: an unpaired Mac, host jobs not offered, and nothing starts while paused.
    b.no({ type: "submit", by: b.from(MAC_C, "key-c-1"), item: { id: "u", kind: "host", shape: "job", memoryGB: 1 } }, /isn't paired/);
    const off = paired(installed({ ...ALL_OFFERS, host: false }));
    off.no({ type: "submit", by: off.from(MAC_B), item: { id: "n", kind: "host", shape: "job", memoryGB: 1 } }, /doesn't offer host jobs/);
    const p = paired(installed());
    p.ok({ type: "pause", by: p.me() });
    p.submit({ id: "w", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 }, p.from(MAC_B));
    expect(p.item("w").state).toBe("waiting");
  });

  test("W1 and W3: with Ask first, host jobs from another Mac asks; only a person at this Mac approves, and the first answer wins", () => {
    const b = paired(installed({ ...ALL_OFFERS, ask: true }), [[MAC_B, KEY_B], [MAC_C, "key-c-1"]]);
    const r = b.submit({ id: "h1", kind: "host", memoryGB: 4 }, b.from(MAC_B));
    expect(b.item("h1")).toMatchObject({ state: "asking", from: MAC_B, lease: b.now + 24 * H });
    expect(r.effects).toEqual([{ do: "ask-approval", id: "h1" }]);
    // Not the Mac that sent it, not a third Mac, not a deny from either: the box's own person decides.
    for (const by of [b.from(MAC_B), b.from(MAC_C)]) {
      expect(b.no({ type: "approve", by, id: "h1" }, /another Mac can't ask for it/).refused?.code).toBe("here-only");
      b.no({ type: "deny", by, id: "h1" }, /another Mac can't ask for it/);
    }
    b.no({ type: "approve", by: b.me(false), id: "h1" }, /Touch ID/);
    const a = b.ok({ type: "approve", by: b.me(), id: "h1" });
    expect(a.fired).toEqual(["W3(h1)", "W6(h1)"]);
    b.no({ type: "approve", by: b.me(), id: "h1" }, /already approved by the-box/);
    // This Mac's own host jobs never asks: its person is here.
    b.submit({ id: "h2", kind: "host", memoryGB: 4 });
    expect(b.item("h2").state).toBe("waiting");
    b.submit({ id: "whole", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 }, b.from(MAC_B));
    expect(b.item("whole").state).toBe("asking");
    // Ask first turned off: what was asking waits for room like any other work.
    expect(b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS }).fired).toContain("W3(whole)");
    expect(b.item("whole")).toMatchObject({ state: "waiting" });
    expect(b.item("whole").lease).toBeUndefined();
  });

  test("W4: deny, or nobody answering in 24 h; W5: withdrawn", () => {
    const b = paired(installed({ ...ALL_OFFERS, ask: true }));
    for (const id of ["d", "t", "w"]) b.submit({ id, kind: "host", memoryGB: 1 }, b.from(MAC_B));
    b.no({ type: "deny", by: b.me(false), id: "d" }, /Touch ID/);
    b.ok({ type: "deny", by: b.me(), id: "d" });
    expect(b.item("d")).toMatchObject({ state: "denied", reason: "denied by the-box" });
    b.ok({ type: "cancel", by: b.from(MAC_B), id: "w" });
    expect(b.item("w")).toMatchObject({ state: "cancelled", reason: "withdrawn by mac-b" });
    b.tick(24 * H - S);
    expect(b.item("t").state).toBe("asking");
    const r = b.tick(2 * S);
    expect(b.item("t")).toMatchObject({ state: "denied", reason: "nobody answered in 24 h" });
    expect(r.effects).toContainEqual({ do: "tell", mac: MAC_B, id: "t", text: "nobody answered in 24 h" });
  });

  test("W2: an allowed item waits; the same id again is the same item; another Mac can't reuse it", () => {
    const b = paired(installed(), [[MAC_B, KEY_B], [MAC_C, "key-c-1"]]);
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "j1" }, b.from(MAC_B));
    const again = b.submit({ id: "j1", memoryGB: 99 }, b.from(MAC_B));
    expect(again.fired).toEqual(["W2.x(j1)"]);
    expect(b.item("j1").memoryGB).toBe(8);
    b.no({ type: "submit", by: b.from(MAC_C), item: { id: "j1", kind: "linux", shape: "job", memoryGB: 1 } }, /another Mac's item/);
  });

  test("W2 refuses work the box doesn't offer, bad ids, and secrets on a no-secrets box or item", () => {
    const b = installed({ ...ALL_OFFERS, host: false, noSecrets: true });
    const sub = (item: object) => ({ type: "submit" as const, by: b.me(), item: { id: "x", kind: "linux" as const, shape: "job" as const, memoryGB: 1, ...item } });
    b.no(sub({ kind: "host" }), /doesn't offer host jobs/);
    b.no(sub({ id: "../x" }), /item id/);
    b.no(sub({ secrets: true }), /secrets/);
    b.no(sub({ memoryGB: -1 }), /memory/);
    b.no(sub({ wholeMac: true }), /whole-Mac workspace/);
    const open = installed();
    open.no({ type: "submit", by: open.me(), item: { id: "y", kind: "linux", shape: "job", memoryGB: 1, secrets: true, noSecrets: true } }, /secrets/);
    new Box().no({ type: "submit", by: new Box().me(), item: { id: "z", kind: "linux", shape: "job", memoryGB: 1 } }, /isn't set up/);
  });

  test("W7: cancel or move a waiting item; the holder tells the Mac that placed it", () => {
    const b = paired(installed());
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "c" }, b.from(MAC_B));
    b.submit({ id: "m" }, b.from(MAC_B));
    b.ok({ type: "cancel", by: b.from(MAC_B), id: "c" });
    expect(b.item("c")).toMatchObject({ state: "cancelled", reason: "cancelled by mac-b" });
    b.no({ type: "move", by: b.from(MAC_B), id: "m", to: BOX }, /already here/);
    const r = b.ok({ type: "move", by: b.from(MAC_B), id: "m", to: MAC_C });
    expect(b.item("m")).toMatchObject({ state: "cancelled", reason: "moved to mac-c" });
    expect(r.effects).toEqual([{ do: "tell", mac: MAC_B, id: "m", text: "moved to mac-c" }]);
  });

  test("W6: best class first, then oldest, and smaller work backfills while the first waits for room", () => {
    const b = installed();
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "big", kind: "macos", memoryGB: 40, rank: 0 });
    b.at(S).submit({ id: "old", kind: "linux", memoryGB: 20, rank: 1 });
    b.at(S).submit({ id: "new", kind: "linux", memoryGB: 20, rank: 1 });
    b.ok({ type: "facts", facts: { vms: [{ name: "person-vm", os: "macos", taskbox: false, memoryGB: 8 }] } });
    const r = b.ok({ type: "resume", by: b.me(), generation: b.m.admission.generation });
    expect(r.fired).toEqual(["A4", "W6(big)"]);
    // 40 + 8 outside + 4 spare leaves 12 GB: neither Linux job fits until big ends.
    expect(b.item("old").state).toBe("waiting");
    b.ok({ type: "item-start-failed", id: "big", reason: "vm" });
    const after = b.ok({ type: "cleaned-up", id: "big" });
    expect(after.fired).toEqual(["W12(big)", "W6(old)", "W6(new)"]);
  });

  test("W6 waits for room, health, a logged-in user and Open; W15 hands the slot back when Apple refuses", () => {
    const b = installed();
    b.ok({ type: "facts", facts: { failing: ["softnet"] } });
    b.submit({ id: "vmjob", kind: "linux" });
    expect(b.item("vmjob").state).toBe("waiting");
    b.ok({ type: "facts", facts: { failing: [] } });
    expect(b.item("vmjob").state).toBe("starting");
    const r = b.ok({ type: "item-no-room", id: "vmjob" });
    expect(r.fired).toEqual(["W15(vmjob)"]); // held: not started again at once
    expect(b.item("vmjob")).toMatchObject({ state: "waiting", reason: "a VM outside taskbox is using a slot" });
  });

  test("W15: a job that never fits is held, tried again after 15 s, doubling to 2 min, logged once per reason; room freed by an ending lets it try at once", () => {
    const b = installed();
    const full = "VM budget full: 40 of 48 GB used by running VMs";
    b.submit({ id: "big" });
    b.submit({ id: "other", memoryGB: 2 });
    expect(b.item("big").state).toBe("starting");
    const first = b.ok({ type: "item-no-room", id: "big", why: full });
    expect(first.fired).toEqual(["W15(big)"]);
    expect(first.effects).toEqual([{ do: "log", text: say("item.no-room-yet", { id: "big", why: full }) }]);
    expect(waitingFor(b.m, b.item("big"), b.now)).toBe(say("item.wait-no-room", { why: full }));
    // Each turn (5 s) inside the hold starts nothing; the hold doubles with each try, up to 2 min.
    const gaps: number[] = [];
    let since = b.now;
    for (let t = 0; t < 9 * 60; t += 5) {
      const r = b.tick(5 * S);
      if (r.fired.includes("W6(big)")) {
        gaps.push(b.now - since);
        since = b.now;
        const again = b.ok({ type: "item-no-room", id: "big", why: full });
        expect(again.effects).toEqual([]); // the same reason isn't logged again
      }
    }
    expect(gaps).toEqual([15 * S, 30 * S, 60 * S, 120 * S, 120 * S, 120 * S]);
    // Another item ending frees room: the held job is tried at the next tick, not at its hold's end.
    b.ok({ type: "item-up", id: "other" });
    b.tick(5 * S);
    expect(b.item("big").state).toBe("waiting");
    b.ok({ type: "item-finished", id: "other", result: "exit 0" });
    const freed = b.ok({ type: "cleaned-up", id: "other" });
    expect(freed.fired).toContain("W6(big)");
    // Up at last: the hold is gone.
    b.ok({ type: "item-up", id: "big" });
    expect(b.item("big").noRoom).toBeUndefined();
  });

  test("W8: up and running (a workspace's Connect is its Running state); beats renew the lease", () => {
    const b = installed();
    b.submit({ id: "ws", shape: "workspace" });
    const r = b.ok({ type: "item-up", id: "ws" });
    expect(r.effects).toEqual([]);
    expect(b.item("ws")).toMatchObject({ state: "running", ran: true });
    b.ok({ type: "item-beat", id: "ws", until: b.now + 10 * M });
    b.no({ type: "item-beat", id: "ws", until: b.now - 1 }, /past now/);
    b.tick(9 * M);
    expect(b.item("ws").state).toBe("running");
  });

  test("W9: a start that fails, is cancelled, or passes its phase deadline ends through cleanup", () => {
    const b = installed();
    b.submit({ id: "f" });
    b.submit({ id: "c" });
    b.submit({ id: "t", kind: "macos" });
    b.ok({ type: "item-start-failed", id: "f", reason: "runner" });
    expect(b.item("f").ending).toEqual({ to: "failed", reason: "runner" });
    b.ok({ type: "cancel", by: b.me(), id: "c" });
    expect(b.item("c").ending).toEqual({ to: "cancelled", reason: "cancelled by the-box" });
    b.tick(46 * M);
    expect(b.item("t").ending).toEqual({ to: "failed", reason: "prestart" });
  });

  test("W10: finished, ended, cancelled, over its memory, lost, silent past its lease, or the newest at the disk floor", () => {
    const b = installed(ALL_OFFERS, MANY);
    for (const id of ["fin", "end", "can", "mem", "lost", "quiet", "old", "new"]) {
      b.at(S).submit({ id, memoryGB: 1 });
      b.ok({ type: "item-up", id });
      if (id !== "quiet") b.ok({ type: "item-beat", id, until: b.now + H });
    }
    b.ok({ type: "item-finished", id: "fin", result: "exit 1" });
    b.ok({ type: "end", by: b.me(), id: "end" });
    b.ok({ type: "cancel", by: b.me(), id: "can" });
    b.ok({ type: "item-over-limit", id: "mem", reason: "memory" });
    const lost = b.ok({ type: "item-lost", id: "lost", reason: "vm" });
    expect(lost.fired).toEqual(["W10(lost)"]);
    expect(lost.effects).toEqual([{ do: "clean-up", id: "lost" }]);
    b.tick(4 * M);
    expect(b.item("quiet").ending).toEqual({ to: "failed", reason: "timed-out" });
    b.ok({ type: "facts", facts: { failing: ["disk-hard"] } });
    expect(b.item("new").ending).toEqual({ to: "failed", reason: "disk" });
    expect(b.item("old").state).toBe("running"); // one at a time: the next newest goes once that cleanup ends
    b.ok({ type: "cleaned-up", id: "new" });
    expect(b.item("old").ending).toEqual({ to: "failed", reason: "disk" });
    expect(b.item("fin").ending).toEqual({ to: "done", reason: "exit 1" });
    expect(b.item("end").ending).toEqual({ to: "done", reason: "ended by the-box" });
    expect(b.item("can").ending?.to).toBe("cancelled");
    expect(b.item("mem").ending).toEqual({ to: "failed", reason: "memory" });
    expect(b.item("lost").ending).toEqual({ to: "failed", reason: "lost: vm" });
  });

  test("W11, W12, W13: cleanup leads where Ending said; past its 15 min the VM is force-stopped", () => {
    const b = installed(ALL_OFFERS, MANY);
    for (const id of ["d", "f", "c"]) {
      b.submit({ id, memoryGB: 1 });
      b.ok({ type: "item-up", id });
    }
    b.ok({ type: "item-finished", id: "d", result: "exit 0" });
    b.ok({ type: "item-over-limit", id: "f", reason: "memory" });
    b.ok({ type: "cancel", by: b.me(), id: "c" });
    b.ok({ type: "cleaned-up", id: "d" });
    b.ok({ type: "cleaned-up", id: "f" });
    expect([b.item("d").state, b.item("f").state]).toEqual(["done", "failed"]);
    expect(b.no({ type: "cleaned-up", id: "d" }).refused?.from).toBe("item d done");
    const r = b.tick(16 * M);
    expect(b.item("c")).toMatchObject({ state: "cancelled", reason: "cancelled by the-box" });
    expect(r.effects).toContainEqual({ do: "force-stop", vm: "tb-c" });
  });

  test("W14: at agent start, work whose VM or process is gone fails as interrupted, never rerun; one already ending keeps its outcome", () => {
    const b = installed(ALL_OFFERS, MANY);
    for (const id of ["s", "r", "e", "alive"]) b.submit({ id, memoryGB: 1 });
    b.ok({ type: "item-up", id: "r" });
    b.ok({ type: "item-up", id: "e" });
    b.ok({ type: "item-finished", id: "e", result: "exit 0" });
    b.ok({ type: "item-up", id: "alive" });
    const r = b.ok({ type: "agent-started", version: "4.0.0", alive: ["alive"] });
    expect(r.fired).toEqual(["REC", "RQ2(github)", "W14a(s)", "W14b(r)", "W14c(e)", "W14.x(alive)"]);
    for (const id of ["s", "r"]) expect(b.item(id)).toMatchObject({ state: "failed", reason: "interrupted" });
    expect(b.item("e")).toMatchObject({ state: "done", reason: "exit 0; taskbox restarted before its cleanup finished" });
    expect(b.item("alive").state).toBe("running");
  });

  test("W14.x: work still running through a long restart isn't timed out in the start's own step", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.submit({ id: "alive", memoryGB: 1 });
    b.ok({ type: "item-up", id: "alive" });
    const r = b.at(10 * M).ok({ type: "agent-started", version: "4.0.0", alive: ["alive"] });
    expect(r.fired).toContain("W14.x(alive)");
    expect(b.item("alive")).toMatchObject({ state: "running", lease: b.now + 3 * M });
    b.tick(4 * M);
    expect(b.item("alive").state).toBe("ending"); // no beat came: it times out as ever
  });

  test("a job runs at most 24 h of time awake, whatever its beats ask; a workspace has no ceiling", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.submit({ id: "j", memoryGB: 1 });
    b.submit({ id: "ws", kind: "host", shape: "workspace", memoryGB: 0 });
    b.ok({ type: "item-up", id: "j" });
    b.ok({ type: "item-up", id: "ws" });
    expect(b.item("j").deadline).toBe(b.now + 24 * H);
    expect(b.item("ws").deadline).toBeUndefined();
    b.ok({ type: "woke", slept: H }); // a sleep isn't counted
    expect(b.item("j").deadline).toBe(b.now + 25 * H);
    for (let t = 0; t < 25 * H - 2 * M; t += 2 * M) {
      b.at(2 * M);
      for (const id of ["j", "ws"]) b.ok({ type: "item-beat", id, until: b.now + 3 * M });
    }
    expect(b.item("j").lease).toBe(b.item("j").deadline);
    b.tick(3 * M);
    expect(b.item("j")).toMatchObject({ state: "ending", ending: { to: "failed", reason: "timed-out" } });
    expect(b.item("ws").state).toBe("running");
  });

  test("W16: GitHub gives a warm VM a job; a box that no longer admits stops the VM instead", () => {
    const b = installed();
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "macos", memoryGB: 16 });
    b.ok({ type: "warm-wanted", vm: "warm-2", kind: "macos", memoryGB: 16 });
    b.no({ type: "warm-wanted", vm: "warm-3", kind: "macos", memoryGB: 16 }, /macOS full/);
    b.ok({ type: "warm-took-job", vm: "warm-1", item: { id: "gh-1", kind: "macos", shape: "job", memoryGB: 0 } });
    expect(b.item("gh-1")).toMatchObject({ state: "running", ran: true, github: true, memoryGB: 16, vm: "warm-1", from: "github" });
    expect(b.m.warm["warm-1"]).toBeUndefined();
    b.no({ type: "warm-took-job", vm: "nope", item: { id: "gh-2", kind: "macos", shape: "job", memoryGB: 0 } }, /isn't a warm VM/);
    b.ok({ type: "pause", by: b.me() });
    const r = b.ok({ type: "warm-took-job", vm: "warm-2", item: { id: "gh-3", kind: "macos", shape: "job", memoryGB: 0 } });
    expect(r.fired).toEqual(["W16.x(gh-3)"]);
    expect(b.m.items["gh-3"]).toBeUndefined();
    expect(r.effects).toEqual([{ do: "stop-vm", vm: "warm-2", why: "this Mac isn't admitting work" }]);
    const ns = installed({ ...ALL_OFFERS, noSecrets: true });
    ns.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    expect(ns.ok({ type: "warm-took-job", vm: "warm-1", repoUsesSecrets: true, item: { id: "gh-4", kind: "linux", shape: "job", memoryGB: 0 } }).fired).toEqual(["W16.x(gh-4)"]);
  });

  test("W16.x: a job handed to a warm VM told to stop, or under an id already here, isn't taken", () => {
    // GitHub jobs turned off: the warm VM was asked to stop, and GitHub's job lands first.
    const off = installed();
    off.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    off.ok({ type: "set-offers", by: off.me(), offers: { ...ALL_OFFERS, github: false } });
    expect(off.m.warm["warm-1"]?.ending).toBeDefined();
    let r = off.ok({ type: "warm-took-job", vm: "warm-1", item: { id: "gh-1", kind: "linux", shape: "job", memoryGB: 0 } });
    expect(r.fired).toEqual(["W16.x(gh-1)"]);
    expect(off.m.items["gh-1"]).toBeUndefined();
    expect(r.effects).toContainEqual(expect.objectContaining({ do: "stop-vm", vm: "warm-1" }));
    // Quit: the same.
    const q = installed();
    q.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    q.ok({ type: "quit", by: q.me() });
    expect(q.ok({ type: "warm-took-job", vm: "warm-1", item: { id: "gh-1", kind: "linux", shape: "job", memoryGB: 0 } }).fired).toEqual(["W16.x(gh-1)"]);
    // An id already here: the item is left as it is, and the runner's VM stops.
    const b = installed();
    b.submit({ id: "x-dup" });
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    const before = structuredClone(b.item("x-dup"));
    r = b.ok({ type: "warm-took-job", vm: "warm-1", item: { id: "x-dup", kind: "linux", shape: "job", memoryGB: 0 } });
    expect(r.fired).toEqual(["W16.x(x-dup)"]);
    expect(b.item("x-dup")).toEqual(before);
    expect(b.m.warm["warm-1"]).toBeUndefined();
  });

  test("ids gh- and warm- are taskbox's own: no job or service from anyone takes one", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    for (const id of ["gh-warm-0011aabb", "warm-0011aabb", "GH-x", "Warm-1"]) {
      b.no({ type: "submit", by: b.from(MAC_B), item: { id, kind: "linux", shape: "job", memoryGB: 1 } }, /taskbox's own/);
      b.no({ type: "serve", by: b.me(), service: { id, port: 80, memoryGB: 1, forMs: H, exit: "cloudflare-quick" } }, /taskbox's own/);
    }
    b.submit({ id: "ghost-1" }, b.from(MAC_B));
  });

  test("WV1 and WV2: warm VMs only where GitHub jobs are offered, and gone when their VM is", () => {
    const b = installed({ ...ALL_OFFERS, github: false });
    b.no({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 }, /GitHub jobs aren't offered/);
    b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS });
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    b.ok({ type: "warm-gone", vm: "warm-1" });
    expect(b.m.warm).toEqual({});
    b.ok({ type: "warm-wanted", vm: "warm-2", kind: "linux", memoryGB: 8 });
    const r = b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, github: false } });
    expect(r.effects).toEqual([{ do: "stop-vm", vm: "warm-2", why: "GitHub jobs aren't offered" }]);
  });
});

describe("Pairing", () => {
  test("P1 to P2: a code on both screens, compared and approved by a person here, pins the key", () => {
    const b = installed();
    b.no({ type: "pair", by: b.from(MAC_B), peer: MAC_B, code: "1", key: KEY_B }, /another Mac can't ask for it/);
    let r = b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "482913", key: KEY_B });
    expect(r.effects).toEqual([{ do: "show-code", peer: MAC_B, code: "482913", asked: false }]);
    expect(b.m.peers[MAC_B]?.asked).toBeUndefined();
    b.no({ type: "confirm-code", by: b.me(false), peer: MAC_B, code: "482913" }, /approve the pairing in Taskbox on this Mac \(Touch ID/);
    r = b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "482913" });
    expect(b.m.peers[MAC_B]).toMatchObject({ pairing: "paired", key: KEY_B });
    expect(r.effects).toEqual([{ do: "pin-key", peer: MAC_B, key: KEY_B }]);
    // Asked from the other Mac: this one says so ("MAC wants to pair"), and its person approves just the same.
    const asked = installed();
    r = asked.ok({ type: "pair-asked", peer: MAC_C, code: "111111", key: KEY_C });
    expect(r.effects).toEqual([{ do: "show-code", peer: MAC_C, code: "111111", asked: true }]);
    expect(asked.m.peers[MAC_C]).toMatchObject({ pairing: "pairing", asked: true });
    asked.ok({ type: "confirm-code", by: asked.me(), peer: MAC_C, code: "111111" });
    expect(asked.m.peers[MAC_C]).toMatchObject({ pairing: "paired", key: KEY_C });
    expect(asked.m.peers[MAC_C]?.asked).toBeUndefined();
    new Box().no({ type: "pair", by: new Box().me(), peer: MAC_B, code: "1", key: KEY_B }, /set up taskbox first/);
  });

  test("P3: approving a code that isn't this pairing's, a deny or 5 minutes ends pairing with nothing kept", () => {
    const b = installed();
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "111111", key: KEY_B });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "222222" });
    expect(b.m.peers[MAC_B]).toMatchObject({ pairing: "not-paired" });
    expect(b.m.peers[MAC_B]?.key).toBeUndefined();
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "111111", key: KEY_B });
    b.ok({ type: "cancel-pairing", by: b.me(), peer: MAC_B });
    expect(b.m.peers[MAC_B]?.code).toBeUndefined();
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "111111", key: KEY_B });
    b.at(6 * M).no({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "111111" }, /expired/);
    b.tick();
    expect(b.m.peers[MAC_B]?.pairing).toBe("not-paired");
    // Denied on the Mac that was asked: nothing kept, not even who asked.
    b.ok({ type: "pair-asked", peer: MAC_C, code: "444444", key: KEY_C });
    b.ok({ type: "cancel-pairing", by: b.me(), peer: MAC_C });
    expect(b.m.peers[MAC_C]).toMatchObject({ pairing: "not-paired" });
    expect([b.m.peers[MAC_C]?.asked, b.m.peers[MAC_C]?.askedKey]).toEqual([undefined, undefined]);
  });

  test("P4: Unpair, or the peer's removed notice, forgets the key; its requests are then refused", () => {
    const b = paired(installed(), [[MAC_B, KEY_B], [MAC_C, "key-c-1"]]);
    b.ok({ type: "unpair", by: b.me(), peer: MAC_B });
    b.ok({ type: "peer-removed", peer: MAC_C });
    expect([b.m.peers[MAC_B]?.pairing, b.m.peers[MAC_C]?.pairing]).toEqual(["not-paired", "not-paired"]);
    b.no({ type: "pause", by: b.from(MAC_B) }, /isn't paired with the-box: pair again/);
  });

  test("P5 to P7: an answer under a new key trusts nothing until paired again or forgotten", () => {
    const b = paired(installed());
    const r = answer(b, MAC_B, {}, "key-b-2");
    expect(r.fired).toEqual(["P5(mac-b)"]);
    expect(b.m.peers[MAC_B]).toMatchObject({ pairing: "key-changed", newKey: "key-b-2" });
    b.no({ type: "pause", by: b.from(MAC_B, KEY_B) }, /doesn't trust/);
    b.no({ type: "pause", by: b.from(MAC_B, "key-b-2") }, /doesn't trust/);
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "333333", key: "key-b-2" });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "333333" });
    expect(b.m.peers[MAC_B]).toMatchObject({ pairing: "paired", key: "key-b-2" });
    answer(b, MAC_B, {}, "key-b-3");
    b.ok({ type: "forget", by: b.me(), peer: MAC_B });
    expect(b.m.peers[MAC_B]?.pairing).toBe("not-paired");
  });

  test("P8: a paired Mac hands its own person key over, from the one pinned, with the shell's check; nothing else moves it", () => {
    const b = installed();
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "123456", key: KEY_B, person: "person-b-1" });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "123456" });
    const over = (by: ReturnType<Box["from"]>, old: string, next: string) => ({ type: "hand-over" as const, by, peer: MAC_B, old, new: next, sig: "s" });
    const checked = b.from(MAC_B);
    b.no(over(b.from(MAC_B, KEY_B, false), "person-b-1", "person-b-2"), /without its old key's signature/);
    b.no(over(b.from(MAC_C), "person-b-1", "person-b-2"), /isn't paired/);
    b.no(over(checked, "person-b-0", "person-b-2"), /doesn't have for it/);
    expect(b.ok(over(checked, "person-b-1", "person-b-2")).fired).toEqual(["P8(mac-b)"]);
    expect(b.m.peers[MAC_B]?.personKey).toBe("person-b-2");
    // Sent again: taken, and nothing changes.
    b.ok(over(checked, "person-b-1", "person-b-2"));
    expect(b.m.peers[MAC_B]?.personKey).toBe("person-b-2");
  });

  test("P9: this Mac marks the paired Macs still pinning its old person key until each takes it; unpairing or pairing again clears it", () => {
    const b = paired(installed(), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
    expect(b.ok({ type: "handover-due", peer: MAC_B }).fired).toEqual(["P9(mac-b)"]);
    b.ok({ type: "handover-due", peer: MAC_C, lost: true });
    expect([b.m.peers[MAC_B]?.handover, b.m.peers[MAC_C]?.handover]).toEqual(["due", "lost"]);
    expect(view(b.m, b.now).needsYou.map((n) => n.mac)).toEqual([MAC_C]);
    b.ok({ type: "handover-taken", peer: MAC_B });
    expect(b.m.peers[MAC_B]?.handover).toBeUndefined();
    b.ok({ type: "unpair", by: b.me(), peer: MAC_C });
    expect(b.m.peers[MAC_C]?.handover).toBeUndefined();
    b.ok({ type: "handover-due", peer: MAC_B, lost: true });
    b.ok({ type: "peer-removed", peer: MAC_B });
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "123456", key: KEY_B });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "123456" });
    expect(b.m.peers[MAC_B]?.handover).toBeUndefined();
    b.no({ type: "handover-due", peer: "mac-z" }, /./);
  });

  test("P.read: a paired Mac's answer is kept as its latest read, and asks for nothing", () => {
    const b = paired(installed());
    const r = answer(b, MAC_B, { items: [{ id: "j9", state: "running", from: BOX, kind: "linux" }] });
    expect(r.fired).toEqual(["P.read(mac-b)"]);
    expect(r.effects).toEqual([]);
    expect(b.m.peers[MAC_B]?.read?.status.items).toEqual([{ id: "j9", state: "running", from: BOX, kind: "linux" }]);
  });

  test("P.heard: a paired Mac's signed message is noted once it has been read; before that it changes nothing", () => {
    const b = paired(installed());
    expect(b.ok({ type: "peer-heard", peer: MAC_B }).fired).toEqual(["P.heard(mac-b)"]);
    expect(b.m.peers[MAC_B]?.read).toBeUndefined();
    answer(b, MAC_B);
    b.at(20 * S).ok({ type: "peer-heard", peer: MAC_B });
    expect(b.m.peers[MAC_B]?.read?.heard).toBe(b.now);
  });

  test("P.told: a paired Mac's tell of a job's end is kept, once", () => {
    const b = paired(installed());
    const r = b.ok({ type: "peer-told", peer: MAC_B, id: "j9", text: "exit 0" });
    expect(r.fired).toEqual(["P.told(mac-b)"]);
    expect(b.m.peers[MAC_B]?.told).toEqual(["j9"]);
    expect(b.ok({ type: "peer-told", peer: MAC_B, id: "j9", text: "exit 0" }).effects).toEqual([]);
  });
});

describe("Session, settings and facts", () => {
  test("signed requests: unpaired, wrong key, skewed or with a wrong clock are refused", () => {
    const b = paired(installed());
    b.no({ type: "pause", by: b.from(MAC_C, "key-c-1") }, /isn't paired/);
    b.no({ type: "pause", by: { ...b.from(MAC_B), key: "forged" } }, /doesn't trust/);
    b.no({ type: "pause", by: { ...b.from(MAC_B), at: b.now - 6 * M } }, /5 min/);
    b.ok({ type: "facts", facts: { failing: ["clock"] } });
    b.no({ type: "pause", by: b.from(MAC_B) }, /clock is off/);
    b.ok({ type: "pause", by: b.me() });
  });

  test("an undeclared fact is refused and logged as a bug; a person's request that doesn't apply is not a bug", () => {
    const b = installed();
    const fact = b.no({ type: "item-up", id: "ghost" });
    expect(fact.refused?.bug).toBe(true);
    expect(fact.effects).toEqual([{ do: "log-bug", text: expect.stringContaining("refused:") }]);
    const ask = b.no({ type: "cancel", by: b.me(), id: "ghost" }, /no job ghost/);
    expect(ask.refused?.bug).toBe(false);
    expect(ask.effects[0]?.do).toBe("log");
  });
});

describe("the computed and observed dimensions", () => {
  const m0 = (): Model => installed().m;
  test("Capacity: Idle, Busy and Full, and each change is a declared transition", () => {
    const b = installed({ ...ALL_OFFERS, host: false });
    const seen: string[] = [];
    let last = capacity(b.m).state;
    const note = () => {
      const s = capacity(b.m).state;
      if (s !== last) seen.push(computedTransition("capacity", last, s)!);
      last = s;
    };
    b.submit({ id: "a", kind: "macos", memoryGB: 8 });
    note(); // C1
    b.submit({ id: "b", kind: "macos", memoryGB: 8 });
    b.submit({ id: "c", kind: "linux", memoryGB: 8 });
    b.submit({ id: "d", kind: "linux", memoryGB: 8 });
    note(); // C3: macOS and Linux both at their caps
    b.ok({ type: "item-start-failed", id: "d", reason: "vm" });
    b.ok({ type: "cleaned-up", id: "d" });
    note(); // C4
    for (const id of ["a", "b", "c"]) {
      b.ok({ type: "item-start-failed", id, reason: "vm" });
      b.ok({ type: "cleaned-up", id });
    }
    note(); // C2
    const h = installed({ ...ALL_OFFERS, vm: false, github: false });
    let hl = capacity(h.m).state;
    h.submit({ id: "w", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 32 });
    seen.push(computedTransition("capacity", hl, (hl = capacity(h.m).state))!); // C5
    h.ok({ type: "cancel", by: h.me(), id: "w" });
    h.ok({ type: "cleaned-up", id: "w" });
    seen.push(computedTransition("capacity", hl, capacity(h.m).state)!); // C6
    expect(seen).toEqual(["C1", "C3", "C4", "C2", "C5", "C6"]);
    expect(CAPACITY_TRANSITIONS.map((t): string => t.id)).toEqual(seen.slice().sort());
  });

  test("Health: OK, Needs you and Failing, every change declared; memory pressure is never Needs you", () => {
    const m = m0();
    const at = (failing: Model["facts"]["failing"], beatUntil?: number) => health({ ...m, facts: { ...m.facts, failing, ...(beatUntil !== undefined ? { beat: { until: beatUntil } } : {}) } }, 10 * H);
    const path = [at([]), at(["clock"]), at(["clock"], 0), at([], 0), at([]), at([], 0), at(["clock"], 0), at(["clock"]), at([])];
    const ids = path.slice(1).map((s, i) => computedTransition("health", path[i]!, s));
    expect(ids).toEqual(["H1", "H5", undefined, "H4", "H3", undefined, "H6", "H2"]);
    expect(at(["memory"])).toBe("ok");
    // A service's own check is said on its row, never as the Mac's health.
    for (const c of ["github", "softnet", "disk", "macos"] as const) expect(at([c])).toBe("ok");
    expect(at([], 10 * H - 4 * M)).toBe("ok");
    expect(HEALTH_TRANSITIONS).toHaveLength(6);
  });

  test("Reach: 15 s reads, Stale at 40 s, then Offline or Waiting for login at 3 min; never Offline while this Mac is", () => {
    const b = paired(installed());
    const p = () => b.m.peers[MAC_B]!;
    const seen: string[] = [];
    let last = reach(p(), b.m.facts, b.now)!;
    const note = () => {
      const r = reach(p(), b.m.facts, b.now)!;
      if (r !== last) seen.push(REACH_TRANSITIONS.find((t) => t.from === last && t.to === r)!.id);
      last = r;
    };
    const online = (up: boolean) => b.ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [MAC_B]: up } } } });
    answer(b), note(); // R2
    b.at(41 * S), note(); // R1
    b.at(3 * M), note(); // R3
    online(true), note(); // R7
    answer(b), note(); // R6
    b.at(41 * S), note(); // R1
    b.at(3 * M), note(); // R4
    online(false), note(); // R8
    answer(b), note(); // R5
    answer(b, MAC_B, {}, KEY_B, 3), note(); // R9
    answer(b), note(); // R10
    answer(b, MAC_B, {}, KEY_B, 3), note(); // R9
    b.at(41 * S), note(); // R11
    answer(b), note(); // R2
    b.at(41 * S), note(); // R1
    b.at(3 * M).ok({ type: "facts", facts: { network: { selfOnline: false, peers: {} } } });
    expect(reach(p(), b.m.facts, b.now)).toBe("stale");
    expect(seen).toEqual(["R2", "R1", "R3", "R7", "R6", "R1", "R4", "R8", "R5", "R9", "R10", "R9", "R11", "R2", "R1"]);
    expect(new Set(seen)).toEqual(new Set(REACH_TRANSITIONS.map((t) => t.id)));
  });


  test("each event type is taken by one dimension, so a step names exactly one instance (a start and a wake act on every one)", () => {
    const dims = new Map<string, Set<string>>();
    for (const r of ROWS) for (const t of r.on) if (t !== "tick" && t !== "cascade" && t !== "agent-started" && t !== "woke") dims.set(t, new Set([...(dims.get(t) ?? []), r.dim]));
    expect([...dims].filter(([, d]) => d.size > 1)).toEqual([]);
    expect(step(create({ name: BOX, uid: 1 }), { type: "tick" }, 0).refused).toBeUndefined();
  });
});

describe("Service", () => {
  const URL = "https://quiet-river-1234.trycloudflare.com";
  const live = (b: Box, id = "web") => {
    b.serve({ id });
    return b.ok({ type: "service-live", id, url: URL });
  };
  // Time passes with an outside check passing each minute.
  const checked = (b: Box, ms: number, id = "web") => {
    for (let t = 0; t < ms; t += M) b.at(M).ok({ type: "service-check", id, ok: true });
  };

  test("SV1: serve starts a Linux VM at once, or says why not; there is no waiting", () => {
    const b = installed(ALL_OFFERS, MANY);
    const r = b.serve({ id: "web" });
    expect(r.fired).toEqual(["SV1(web)"]);
    expect(b.service("web")).toMatchObject({ state: "starting", vm: "tb-web", until: b.now + 60 * M, from: BOX, holder: BOX });
    expect(r.effects).toContainEqual({ do: "start-service", id: "web", vm: "tb-web" });
    const base = { port: 8000, memoryGB: 2, forMs: 60 * M, exit: "cloudflare-quick" as const };
    const no = (s: object, why: RegExp) => b.no({ type: "serve", by: b.me(), service: { ...base, id: "x", ...s } }, why);
    no({ port: 0 }, /port/);
    no({ forMs: 25 * H }, /1 minute to 24 hours/);
    no({ forMs: 0 }, /1 minute to 24 hours/);
    no({ exit: "elsewhere" }, /the way out is one of cloudflare-quick, cloudflare-named/);
    no({ exit: "cloudflare-named", domain: "app.example.com" }, /hostname and the token/);
    no({ exit: "cloudflare-named", domain: "not a host", token: true }, /hostname and the token/);
    no({ token: true }, /quick tunnel takes no domain or token/);
    no({ exit: "cloudflare-named", domain: "app.example.com", token: true, noSecrets: true }, /secret/);
    no({ id: "web" }, /web is starting/);
    b.submit({ id: "job-1" });
    no({ id: "job-1" }, /item's id/);
    no({ memoryGB: 100 }, /VM budget full/);
    b.ok({ type: "pause", by: b.me() });
    no({}, /can't start a service now: paused/);
    const n = installed({ ...ALL_OFFERS, noSecrets: true }, MANY);
    n.no({ type: "serve", by: n.me(), service: { ...base, id: "x", exit: "cloudflare-named", domain: "app.example.com", token: true } }, /tunnel token is a secret/);
    n.serve({ id: "quick" });
  });

  test("SV2, SV3, SV8: live only after an outside check; each pass renews; 2 min with none fails it", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.serve({ id: "web" });
    b.no({ type: "service-live", id: "web", url: "http://plain.example.com" }, /https/);
    const r = b.at(9 * S).ok({ type: "service-live", id: "web", url: URL });
    expect(r.fired).toEqual(["SV2(web)"]);
    expect(b.service("web")).toMatchObject({ state: "live", url: URL, checkedAt: b.now });
    b.at(30 * S).ok({ type: "service-check", id: "web", ok: true });
    expect(b.service("web").checkedAt).toBe(b.now);
    const passed = b.now;
    b.at(30 * S).ok({ type: "service-check", id: "web", ok: false });
    expect(b.service("web").checkedAt).toBe(passed);
    b.tick(60 * S);
    expect(b.service("web").state).toBe("live");
    const t = b.tick(31 * S);
    expect(t.fired).toContain("SV8(web)");
    expect(b.service("web")).toMatchObject({ state: "closing", ending: { to: "failed", reason: "its URL stopped answering from outside for 2 min" } });
    expect(t.effects).toContainEqual({ do: "close-service", id: "web" });
    b.ok({ type: "service-check", id: "web", ok: true });
    expect(b.service("web").state).toBe("closing");
    b.ok({ type: "service-closed", id: "web" });
    expect(b.service("web")).toMatchObject({ state: "failed", reason: "its URL stopped answering from outside for 2 min" });
    expect(b.service("web").lease).toBeUndefined();
  });

  test("SV3: a check that couldn't leave this Mac (no internet here) isn't counted; once checks run again, 2 min of misses fails it", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.serve({ id: "web" });
    b.at(9 * S).ok({ type: "service-live", id: "web", url: URL });
    const passed = b.now;
    // Ten minutes with this Mac off the internet: still live, its last pass kept as the last pass.
    for (let i = 0; i < 20; i++) b.at(30 * S).ok({ type: "service-check", id: "web", ok: false, offline: true });
    b.tick(S);
    expect(b.service("web")).toMatchObject({ state: "live", checkedAt: passed });
    // Back online, and the URL still doesn't answer: that is a real problem, and fails it after 2 min.
    for (let i = 0; i < 3; i++) b.at(30 * S).ok({ type: "service-check", id: "web", ok: false });
    expect(b.service("web").state).toBe("live");
    const t = b.tick(30 * S);
    expect(t.fired).toContain("SV8(web)");
    expect(b.service("web")).toMatchObject({ state: "closing", ending: { to: "failed", reason: "its URL stopped answering from outside for 2 min" } });
  });

  test("SV4: extend from the Mac that asked for it, never past 24 h from now", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    b.serve({ id: "web" }, b.from());
    b.ok({ type: "service-live", id: "web", url: URL });
    const until = b.service("web").until;
    b.ok({ type: "extend", by: b.from(), id: "web", forMs: 30 * M });
    expect(b.service("web").until).toBe(until + 30 * M);
    b.no({ type: "extend", by: b.from(), id: "web", forMs: 23 * H }, /within 24 hours/);
    b.no({ type: "extend", by: b.from(), id: "web", forMs: -1 }, /some minutes/);
    b.no({ type: "extend", by: b.from(MAC_C, "key-c-1"), id: "web", forMs: M }, /isn't paired/);
  });

  test("SV4, SV5: only the Mac that asked for a service, or the box, extends or closes it", () => {
    const b = paired(installed(ALL_OFFERS, MANY), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
    b.serve({ id: "web" }, b.from());
    b.ok({ type: "service-live", id: "web", url: URL });
    b.no({ type: "extend", by: b.from(MAC_C), id: "web", forMs: M }, "web was started by mac-b: only mac-b or the-box can extend it, so extend it there");
    b.no({ type: "close", by: b.from(MAC_C), id: "web" }, "web was started by mac-b: only mac-b or the-box can close it, so close it there");
    b.ok({ type: "extend", by: b.me(), id: "web", forMs: M });
    b.ok({ type: "close", by: b.me(), id: "web" });
    live(b, "own");
    b.no({ type: "close", by: b.from(), id: "own" }, "own was started by the-box: only the-box can close it, so close it there");
  });

  test("SV5, SV11: closed from another Mac; the VM goes, and that Mac is told", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    b.serve({ id: "web" }, b.from());
    expect(b.service("web").from).toBe(MAC_B);
    b.ok({ type: "service-live", id: "web", url: URL });
    const r = b.ok({ type: "close", by: b.from(), id: "web" });
    expect(r.fired).toEqual(["SV5(web)"]);
    expect(r.effects).toContainEqual({ do: "close-service", id: "web" });
    b.no({ type: "close", by: b.from(), id: "web" }, /web is closing/);
    const c = b.ok({ type: "service-closed", id: "web" });
    expect(c.fired).toEqual(["SV11(web)"]);
    expect(b.service("web")).toMatchObject({ state: "closed", reason: "closed by mac-b" });
    expect(c.effects).toContainEqual({ do: "tell", mac: MAC_B, id: "web", text: "closed by mac-b" });
    b.no({ type: "close", by: b.me(), id: "nope" }, /no service nope/);
  });

  test("SV6: a live service closes by itself when its time runs out", () => {
    const b = installed(ALL_OFFERS, MANY);
    live(b);
    checked(b, 59 * M);
    expect(b.service("web").state).toBe("live");
    const r = b.tick(M);
    expect(r.fired).toContain("SV6(web)");
    expect(b.service("web").ending).toEqual({ to: "closed", reason: "its time ran out" });
    b.ok({ type: "service-closed", id: "web" });
    expect(b.service("web").state).toBe("closed");
  });

  test("SV.wait: a service's time counts from when it goes live; Starting (a slow download) never eats it", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.serve({ id: "short", forMs: M });
    for (let i = 0; i < 40; i++) {
      b.at(M).ok({ type: "service-beat", id: "short", until: b.now + 45 * M, doing: "Downloading the Linux image" });
      b.tick();
    }
    expect(b.service("short").state).toBe("starting");
    expect(b.service("short").until).toBe(b.now + M);
    b.ok({ type: "extend", by: b.me(), id: "short", forMs: 30 * M });
    b.tick(10 * M);
    expect(b.service("short").until).toBe(b.now + 31 * M);
    b.at(2 * M).ok({ type: "service-live", id: "short", url: "https://short.example.com" });
    expect(b.service("short").until).toBe(b.now + 31 * M);
    checked(b, 30 * M, "short");
    b.tick();
    expect(b.service("short").state).toBe("live");
    expect(b.tick(M).fired).toContain("SV6(short)");
    expect(b.service("short").ending?.reason).toBe("its time ran out");
  });

  test("SV7, SV9, SV10, SV12: not live in 5 min, a failed start or a lost VM fail it; closing has its own deadline", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.serve({ id: "slow" });
    b.tick(5 * M);
    expect(b.service("slow").state).toBe("starting");
    expect(b.tick(S).fired).toContain("SV7(slow)");
    expect(b.service("slow").ending?.to).toBe("failed");
    b.serve({ id: "bad" });
    b.ok({ type: "service-start-failed", id: "bad", reason: "the code couldn't be sent in" });
    expect(b.service("bad").ending).toEqual({ to: "failed", reason: "the code couldn't be sent in" });
    live(b, "gone");
    b.ok({ type: "service-lost", id: "gone", reason: "vm" });
    expect(b.service("gone").ending).toEqual({ to: "failed", reason: "lost: vm" });
    const r = b.tick(5 * M + S);
    expect(r.fired).toEqual(expect.arrayContaining(["SV12(slow)", "SV12(bad)", "SV12(gone)"]));
    expect(r.effects).toContainEqual({ do: "force-stop", vm: "tb-gone" });
    expect(b.service("gone")).toMatchObject({ state: "failed", reason: "lost: vm" });
    b.no({ type: "service-closed", id: "gone" });
  });

  test("SV13: Pause now and Remove close services; no-secrets turned on closes only tokened ones", () => {
    const b = installed(ALL_OFFERS, MANY);
    live(b, "a");
    b.serve({ id: "named", exit: "cloudflare-named", domain: "app.example.com", token: true });
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, noSecrets: true } });
    expect(b.service("named").ending).toEqual({ to: "closed", reason: "this Mac now takes no secrets" });
    expect(b.service("a").state).toBe("live");
    b.ok({ type: "pause-now", by: b.me() });
    expect(b.service("a").ending).toEqual({ to: "closed", reason: "by the-box (pause now)" });
    const c = installed(ALL_OFFERS, MANY);
    live(c, "x");
    c.no({ type: "remove", by: c.me() }, /1 running/);
    c.ok({ type: "remove", by: c.me(), now: true });
    expect(c.service("x").state).toBe("closing");
    c.no({ type: "removal-done" }, /still cleaning up/);
    c.ok({ type: "service-closed", id: "x" });
    c.ok({ type: "removal-done" });
    expect(c.m.install.state).toBe("not-installed");
  });

  test("SV14: after a restart, a service whose VM is gone failed as interrupted; one still running stays", () => {
    const b = installed(ALL_OFFERS, MANY);
    live(b, "a");
    live(b, "b");
    b.ok({ type: "close", by: b.me(), id: "b" });
    b.serve({ id: "c" });
    const r = b.ok({ type: "agent-started", version: "4.0.0", alive: ["c"] });
    expect(r.fired).toEqual(expect.arrayContaining(["SV14(a)", "SV14(b)"]));
    expect(b.service("a")).toMatchObject({ state: "failed", reason: "interrupted" });
    expect(b.service("b")).toMatchObject({ state: "closed", reason: "closed by the-box" });
    expect(b.service("c").state).toBe("starting");
  });

  test("a service is a Linux VM to the one memory guard, and shows on every Mac with its URL", () => {
    const b = paired(installed(ALL_OFFERS, { macos: 2, linux: 1, host: 8 }));
    live(b);
    expect(capacity(b.m).full).toContain("linux");
    b.submit({ id: "j" });
    b.tick();
    expect(b.item("j").state).toBe("waiting");
    const peer = paired(installed(ALL_OFFERS, MANY, MAC_B), [[BOX, "key-box"]]);
    relay(b, peer, "key-box");
    const read = peer.m.peers[BOX]!.read!.status;
    expect(read.services).toEqual([{ id: "web", state: "live", from: BOX, until: b.service("web").until, url: URL }]);
    expect(headline(read)).toMatchObject({ word: "Running", detail: "1 service; Linux full" });
  });
});

describe("security review fixes", () => {
  test("C1: confirming pins the key the code was computed over; a second ask can't replace it", () => {
    const b = installed();
    b.ok({ type: "pair-asked", peer: MAC_B, code: "482913", key: KEY_B, person: "person-b" });
    // Another Mac asking under the same name while this pairing is open is refused: the first ask stands.
    b.no({ type: "pair-asked", peer: MAC_B, code: "482913", key: "key-evil" });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "482913" });
    expect(b.m.peers[MAC_B]).toMatchObject({ pairing: "paired", key: KEY_B, personKey: "person-b" });
    expect(b.m.peers[MAC_B]?.askedKey).toBeUndefined();
    // A paired Mac's name can't be asked for again from the tailnet.
    b.no({ type: "pair-asked", peer: MAC_B, code: "000000", key: "key-evil" });
  });

  test("M2: offers and removal are set at the Mac itself, never by a paired Mac", () => {
    const b = paired(installed());
    b.no({ type: "set-offers", by: b.from(MAC_B), offers: { ...ALL_OFFERS, noSecrets: false } }, /another Mac can't ask for it/);
    b.no({ type: "remove", by: b.from(MAC_B), now: true }, /another Mac can't ask for it/);
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, noSecrets: true } });
  });

  test("B.offers: lowering a safety setting needs the person here; raising one needs no one", () => {
    const b = installed({ vm: true, host: false, github: false, noSecrets: true, ask: true, private: true });
    const was = b.m.settings;
    // Each way of lowering one, alone, without a person: refused, coded, and saying what it would lower.
    const low = [
      [{ ...was.offers, host: true }, undefined, /Turning on host jobs needs a person at the-box/],
      [{ ...was.offers, github: true }, undefined, /Turning on GitHub jobs/],
      [{ ...was.offers, noSecrets: false }, undefined, /Turning off No secrets/],
      [{ ...was.offers, ask: false }, undefined, /Turning off Ask first/],
      [{ ...was.offers, private: false }, undefined, /Turning off Private/],
      [was.offers, { ...was.caps, host: 2 }, /Raising host jobs at once to 2/],
      [was.offers, { ...was.caps, linux: 3 }, /Raising Linux VMs at once to 3/],
    ] as const;
    for (const [offers, caps, why] of low) {
      const r = b.no({ type: "set-offers", by: b.me(false), offers, ...(caps ? { caps } : {}) }, why);
      expect(r.refused?.code).toBe("needs-person");
    }
    // Two at once say both.
    b.no({ type: "set-offers", by: b.me(false), offers: { ...was.offers, host: true }, caps: { ...was.caps, host: 3 } }, /Turning on host jobs and raising host jobs at once to 3/);
    // Raising safety needs no one: VM jobs off, a cap lowered, the same settings again.
    b.ok({ type: "set-offers", by: b.me(false), offers: was.offers });
    b.ok({ type: "set-offers", by: b.me(false), offers: { ...was.offers, vm: false }, caps: { ...was.caps, linux: 1 } });
    expect(b.m.settings.offers.vm).toBe(false);
    expect(b.m.settings.caps.linux).toBe(1);
    // With the person: each of them goes through.
    b.ok({ type: "set-offers", by: b.me(), offers: { vm: true, host: true, github: true, noSecrets: false, ask: false }, caps: { macos: 2, linux: 4, host: 3 } });
    expect(b.m.settings).toMatchObject({ offers: { vm: true, host: true, github: true, noSecrets: false, ask: false }, caps: { macos: 2, linux: 4, host: 3 } });
    // A cap is whole, at least what runs now, at most 64.
    b.no({ type: "set-offers", by: b.me(), offers: b.m.settings.offers, caps: { macos: 2, linux: 4, host: 65 } }, /up to 64/);
    b.no({ type: "set-offers", by: b.me(), offers: b.m.settings.offers, caps: { macos: 2, linux: 4, host: 1.5 } }, /whole number/);
  });

  test("B.export: sending health and log off the Mac needs the person here; turning it off, no one", () => {
    const b = installed();
    const url = "http://127.0.0.1:4318";
    expect(b.m.settings.export).toBeUndefined(); // off by default
    // On, without the person: refused, coded, saying what and where.
    const r = b.no({ type: "set-export", by: b.me(false), endpoint: url }, /Sending the-box's health and log to http:\/\/127\.0\.0\.1:4318 needs a person at the-box/);
    expect(r.refused?.code).toBe("needs-person");
    b.ok({ type: "set-export", by: b.me(), endpoint: url });
    expect(b.m.settings.export).toEqual({ endpoint: url });
    // The same again needs no one; another collector does.
    b.ok({ type: "set-export", by: b.me(false), endpoint: url });
    b.no({ type: "set-export", by: b.me(false), endpoint: "https://otel.example.net" }, /needs a person/);
    // Only from this Mac, even with a person on the other.
    b.no({ type: "set-export", by: b.from(MAC_B), endpoint: url }, /another Mac can't ask for it/);
    b.no({ type: "set-export", by: b.from(MAC_B) }, /another Mac can't ask for it/);
    // Off: anything here, no person.
    b.ok({ type: "set-export", by: b.me(false) });
    expect(b.m.settings.export).toBeUndefined();
    // Only an http(s) base URL, with no secret in it: said with what to do, even with the person.
    for (const [bad, why] of [
      ["ftp://127.0.0.1:4318", /isn't a collector taskbox can send to: give its base http or https URL/],
      ["127.0.0.1:4318", /isn't a collector/],
      ["not a url", /isn't a collector/],
      ["https://user:pass@example.net", /no name or password/],
      ["https://token@example.net", /no name or password/],
      ["https://otel.example.net/?api_key=abc", /no \?query or #fragment/],
      ["https://otel.example.net/#k", /no \?query or #fragment/],
      [`https://otel.example.net/${"a".repeat(2100)}`, /isn't a collector/],
    ] as const)
      b.no({ type: "set-export", by: b.me(), endpoint: bad }, why);
    b.no({ type: "set-export", by: b.me(), endpoint: 42 as unknown as string }, /isn't a collector/);
  });

  test("B.offers: Share health and logs on needs the person here; off needs no one; a Mac that left it out shares nothing", () => {
    const b = paired(installed({ vm: true, host: false, github: false, noSecrets: false, ask: false }));
    expect(b.m.settings.offers.diagnostics).toBeUndefined();
    expect(status(b.m, b.now).diagnostics).toBeUndefined();
    const on = { ...b.m.settings.offers, diagnostics: true };
    const r = b.no({ type: "set-offers", by: b.me(false), offers: on }, /^Turning on Share health and logs needs a person at the-box/);
    expect(r.refused?.code).toBe("needs-person");
    // Never from a paired Mac.
    b.no({ type: "set-offers", by: b.from(MAC_B), offers: on }, /another Mac can't ask for it/);
    b.ok({ type: "set-offers", by: b.me(), offers: on });
    expect(b.m.settings.offers.diagnostics).toBe(true);
    // Its paired Macs read it in its status, and say it beside what it offers.
    expect(status(b.m, b.now).diagnostics).toBe(true);
    expect(peerOffers(status(b.m, b.now))).toBe("Offers: VM jobs; Shares health and logs");
    // Kept by a newer version; off again needs no one, and an older app's set-offers, which leaves it out, is off.
    expect(migrate(stored(b.m) as Parameters<typeof migrate>[0], create(b.m.self, "4.0.0")).settings.offers.diagnostics).toBe(true);
    b.ok({ type: "set-offers", by: b.me(false), offers: { ...on, diagnostics: false } });
    expect(status(b.m, b.now).diagnostics).toBeUndefined();
    b.ok({ type: "set-offers", by: b.me(), offers: on });
    b.ok({ type: "set-offers", by: b.me(false), offers: { vm: true, host: false, github: false, noSecrets: false, ask: false } });
    expect(b.m.settings.offers.diagnostics).toBeUndefined();
    expect(migrate(stored(b.m) as Parameters<typeof migrate>[0], create(b.m.self, "4.0.0")).settings.offers).toEqual({ vm: true, host: false, github: false, noSecrets: false, ask: false });
  });

  test("host jobs at once: 1 by default, so a second waits; raised to 2 by the person, two run", () => {
    const b = installed({ vm: false, host: true, github: false, noSecrets: false, ask: false });
    for (const id of ["h1", "h2"]) b.submit({ id, kind: "host", memoryGB: 1 });
    expect([b.item("h1").state, b.item("h2").state]).toEqual(["starting", "waiting"]);
    expect(waitingFor(b.m, b.item("h2"), b.now)).toMatch(/host full/);
    b.ok({ type: "set-offers", by: b.me(), offers: b.m.settings.offers, caps: { ...b.m.settings.caps, host: 2 } });
    expect(b.item("h2").state).toBe("starting");
    // Lowered below what runs: refused; to what runs: taken, by anyone here.
    b.no({ type: "set-offers", by: b.me(false), offers: b.m.settings.offers, caps: { ...b.m.settings.caps, host: 1 } }, /from what runs now/);
  });

  test("new installs offer nothing, host jobs included, until the person chooses", () => {
    const m = create({ name: BOX, uid: ACCOUNT.uid }, "4.0.0");
    expect(m.settings.offers).toEqual({ vm: false, host: false, github: false, noSecrets: false, ask: false });
    expect(m.settings.caps.host).toBe(1);
    // A Mac set up before keeps what it offered, host jobs and its caps included: nothing asks its person again.
    const old = installed({ vm: true, host: true, github: false, noSecrets: false, ask: false }, { macos: 2, linux: 2, host: 3 });
    const kept = migrate(stored(old.m) as Parameters<typeof migrate>[0], create({ name: BOX, uid: ACCOUNT.uid }, "4.0.0"));
    expect(kept.settings.offers).toEqual({ vm: true, host: true, github: false, noSecrets: false, ask: false });
    expect(kept.settings.caps).toEqual({ macos: 2, linux: 2, host: 3 });
  });

  test("H1: removing taskbox needs a person's proof, even at the Mac", () => {
    const b = installed();
    b.no({ type: "remove", by: b.me(false) }, /Touch ID/);
    b.ok({ type: "remove", by: b.me() });
  });

  test("M2: an item is cancelled only by the Mac that placed it, or by the box", () => {
    const b = paired(installed(), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
    b.submit({ id: "j1" }, b.from(MAC_B));
    b.no({ type: "cancel", by: b.from(MAC_C), id: "j1" }, /only mac-b/);
    b.ok({ type: "cancel", by: b.from(MAC_B), id: "j1" });
    b.submit({ id: "j2" }, b.from(MAC_B));
    b.ok({ type: "cancel", by: b.me(), id: "j2" });
  });

  test("M2: a running item is ended only by the Mac that placed it, or by the box", () => {
    const b = paired(installed(ALL_OFFERS, MANY), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
    for (const id of ["e1", "e2"]) {
      b.submit({ id, memoryGB: 1 }, b.from(MAC_B));
      b.ok({ type: "item-up", id });
    }
    b.no({ type: "end", by: b.from(MAC_C), id: "e1" }, /only mac-b, which placed e1, or the-box can end it/);
    expect(b.item("e1").state).toBe("running");
    b.ok({ type: "end", by: b.from(MAC_B), id: "e1" });
    b.ok({ type: "end", by: b.me(), id: "e2" });
    expect([b.item("e1").state, b.item("e2").state]).toEqual(["ending", "ending"]);
  });

  test("M2: a waiting item is moved only by the Mac that placed it, or by the box", () => {
    const b = paired(installed(), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "m1" }, b.from(MAC_B));
    b.submit({ id: "m2" }, b.from(MAC_B));
    b.no({ type: "move", by: b.from(MAC_C), id: "m1", to: MAC_C }, /only mac-b, which placed m1, or the-box can move it/);
    expect(b.item("m1").state).toBe("waiting");
    b.ok({ type: "move", by: b.from(MAC_B), id: "m1", to: MAC_C });
    b.ok({ type: "move", by: b.me(), id: "m2", to: MAC_C });
    expect([b.item("m1").state, b.item("m2").state]).toEqual(["cancelled", "cancelled"]);
  });

  test("M2: a paired Mac unpairs only itself; cancelling a pairing is done at the Mac", () => {
    const b = paired(installed(), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
    b.no({ type: "unpair", by: b.from(MAC_C), peer: MAC_B }, /only the-box or mac-b itself can unpair mac-b/);
    expect(b.m.peers[MAC_B]?.pairing).toBe("paired");
    b.ok({ type: "unpair", by: b.from(MAC_C), peer: MAC_C });
    b.ok({ type: "unpair", by: b.me(), peer: MAC_B });
    expect([b.m.peers[MAC_B]?.pairing, b.m.peers[MAC_C]?.pairing]).toEqual(["not-paired", "not-paired"]);
    const d = paired(installed());
    d.ok({ type: "pair", by: d.me(), peer: MAC_C, code: "111111", key: KEY_C });
    d.no({ type: "cancel-pairing", by: d.from(MAC_B), peer: MAC_C }, /another Mac can't ask for it/);
    expect(d.m.peers[MAC_C]?.pairing).toBe("pairing");
    d.ok({ type: "cancel-pairing", by: d.me(), peer: MAC_C });
    expect(d.m.peers[MAC_C]?.pairing).toBe("not-paired");
  });
});

describe("SV.beat: a service downloading its image", () => {
  test("the engine keeps a downloading service starting past 5 min, shows what it does, then gives it 5 min from its VM's start", () => {
    const b = installed();
    b.ok({ type: "serve", by: b.me(), service: { id: "web", port: 8000, memoryGB: 2, forMs: 3 * H, exit: "cloudflare-quick" } });
    for (let i = 1; i <= 8; i++) {
      b.at(M).ok({ type: "service-beat", id: "web", until: b.now + 45 * M, doing: `Downloading the Linux image: ${i * 10}% of 3.1 GB` });
      b.tick();
    }
    expect(b.service("web").state).toBe("starting");
    expect(status(b.m, b.now).services![0]!.reason).toBe("Downloading the Linux image: 80% of 3.1 GB");
    b.ok({ type: "service-beat", id: "web", until: b.now + SERVICE_START_MS, doing: "starting its VM" });
    b.tick(SERVICE_START_MS - 1_000);
    expect(b.service("web").state).toBe("starting");
    b.tick(2_000);
    expect(b.service("web").state).toBe("closing");
    expect(b.service("web").doing).toBeUndefined();
    expect(b.service("web").ending!.reason).toMatch(/not live within 5 min/);
  });
});

describe("Sleep and wake: W.woke, SV.woke, B.woke", () => {
  const URL = "https://quiet-river-1234.trycloudflare.com";
  // The Mac sleeps for ms: the clock moves on and nothing runs, then the shell says so before anything else.
  const sleep = (b: Box, ms: number) => b.at(ms).ok({ type: "woke", slept: ms });

  test("W.woke: every lease of an asking, starting, running or ending item moves on by the sleep, so none times out for it", () => {
    const b = installed({ ...ALL_OFFERS, ask: true }, MANY);
    paired(b);
    b.submit({ id: "ask", kind: "host" }, b.from(MAC_B, KEY_B, false));
    b.submit({ id: "start" });
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    b.submit({ id: "end" });
    b.ok({ type: "item-up", id: "end" });
    b.ok({ type: "item-finished", id: "end", result: "exit 0" });
    expect(["ask", "start", "run", "end"].map((id) => b.item(id).state)).toEqual(["asking", "starting", "running", "ending"]);
    const leases = ["ask", "start", "run", "end"].map((id) => b.item(id).lease!);
    const r = sleep(b, 30 * H);
    expect(r.fired).toEqual(expect.arrayContaining(["W.woke(ask)", "W.woke(start)", "W.woke(run)", "W.woke(end)", "B.woke"]));
    expect(["ask", "start", "run", "end"].map((id) => b.item(id).lease)).toEqual(leases.map((l) => l + 30 * H));
    expect(["ask", "start", "run", "end"].map((id) => b.item(id).state)).toEqual(["asking", "starting", "running", "ending"]);
    // Its lease still runs on time awake: a job that stops beating times out 3 min after the wake, not before.
    b.tick(RUN_LEASE_MS - S);
    expect(b.item("run").state).toBe("running");
    b.tick(2 * S);
    expect(b.item("run")).toMatchObject({ state: "ending", ending: { to: "failed", reason: "timed-out" } });
  });

  test("without the wake, the same sleep would time the work out: the row is what saves it", () => {
    const b = installed();
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    b.tick(2 * H);
    expect(b.item("run").ending).toEqual({ to: "failed", reason: "timed-out" });
  });

  test("a job that really ended while the Mac slept fails with its true reason, not as timed out", () => {
    const b = installed();
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    sleep(b, 2 * H);
    b.tick();
    b.ok({ type: "item-lost", id: "run", reason: "vm" });
    b.ok({ type: "cleaned-up", id: "run" });
    expect(b.item("run")).toMatchObject({ state: "failed", reason: "lost: vm" });
  });

  test("W.woke, SV.woke, B.woke: a sleep that is no time moves nothing", () => {
    const b = installed();
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    const before = structuredClone(b.m);
    for (const slept of [0, -M, Number.NaN]) {
      const r = b.ok({ type: "woke", slept });
      expect(r.fired).toEqual([]);
      expect(b.m).toEqual(before);
    }
  });

  test("SV.woke: a service's checks and deadlines move on by the sleep; its lifetime doesn't, so one whose time passed closes", () => {
    const b = installed(ALL_OFFERS, MANY);
    b.serve({ id: "web", forMs: 3 * H });
    b.ok({ type: "service-live", id: "web", url: URL });
    b.serve({ id: "short", forMs: H });
    b.ok({ type: "service-live", id: "short", url: URL });
    b.serve({ id: "boot" });
    b.serve({ id: "bye" });
    b.ok({ type: "close", by: b.me(), id: "bye" });
    const leases = ["web", "boot", "bye"].map((id) => b.service(id).lease!);
    const until = b.service("web").until;
    const r = sleep(b, 2 * H);
    expect(r.fired).toEqual(expect.arrayContaining(["SV.woke(web)", "SV.woke(boot)", "SV.woke(bye)", "SV6(short)"]));
    expect(b.service("web")).toMatchObject({ state: "live", lease: leases[0]! + 2 * H, until });
    expect(b.service("boot")).toMatchObject({ state: "starting", lease: leases[1]! + 2 * H });
    expect(b.service("bye")).toMatchObject({ state: "closing", lease: leases[2]! + 2 * H });
    expect(b.service("short")).toMatchObject({ state: "closing", ending: { to: "closed", reason: "its time ran out" } });
  });

  test("B.woke: the heartbeat's deadline moves on, so a sleep never reads as taskbox stalling; the sleeps that can still matter are kept", () => {
    const b = installed();
    b.ok({ type: "facts", facts: { beat: { until: b.now + M } } });
    sleep(b, 2 * H);
    expect(b.m.facts.beat!.until).toBe(b.now + M);
    expect(view(b.m, b.now).self.word).toBe("Ready");
    // A minute awake between hour-long sleeps: a sleep with 3 min awake after it can't change a paired Mac's reach.
    for (let i = 0; i < 10; i++) sleep(b.at(M), H);
    expect(b.m.facts.slept).toEqual([0, 1, 2].map((n) => ({ at: b.now - n * (M + H), ms: H })).reverse());
  });

  test("many short wakes between long sleeps (Power Nap): none of the sleep is counted as awake, so a paired Mac stays Stale", () => {
    const b = paired(installed());
    answer(b, MAC_B);
    for (let i = 0; i < 12; i++) sleep(b.at(10 * S), H);
    expect(reach(b.m.peers[MAC_B]!, b.m.facts, b.now)).toBe("stale");
    b.tick(3 * M);
    expect(reach(b.m.peers[MAC_B]!, b.m.facts, b.now)).toBe("offline");
  });

  test("a paired Mac read before the sleep shows Stale with its age, not Offline or lost contact, until this Mac has been awake 3 min", () => {
    const b = paired(installed());
    answer(b, MAC_B, { items: [{ id: "theirs", state: "running", from: BOX, kind: "linux" }] });
    const read = b.now;
    sleep(b, 2 * H);
    expect(reach(b.m.peers[MAC_B]!, b.m.facts, b.now)).toBe("stale");
    expect(view(b.m, b.now).peers[0]!.headline).toMatchObject({ grey: true, asOf: read });
    expect(view(b.m, b.now).alarms.filter((a) => a.kind === "lost-contact")).toEqual([]);
    b.tick(3 * M + S);
    expect(reach(b.m.peers[MAC_B]!, b.m.facts, b.now)).toBe("offline");
    expect(view(b.m, b.now).alarms.map((a) => a.kind)).toContain("lost-contact");
    // A read after the wake is judged by the clock again: the sleep before it isn't counted.
    answer(b, MAC_B);
    b.tick(3 * M + S);
    expect(reach(b.m.peers[MAC_B]!, b.m.facts, b.now)).toBe("offline");
  });

  test("a pairing code stays wall-clock time: 5 min, sleep or no sleep", () => {
    const b = installed();
    b.ok({ type: "pair", by: b.me(), peer: MAC_C, code: "111111", key: KEY_C });
    sleep(b, 10 * M);
    expect(b.m.peers[MAC_C]!.pairing).toBe("not-paired");
  });
});

describe("Retention: W.files, B.prune", () => {
  const D = 24 * H;
  const finished = (b: Box, id: string, extra = {}) => {
    b.submit({ id, ...extra });
    b.ok({ type: "item-up", id });
    b.ok({ type: "item-finished", id, result: "exit 0" });
    b.ok({ type: "cleaned-up", id });
  };

  test("W.files: a finished job's folder goes 7 days after it ended, a private one's after 24 h, each once; its record stays", () => {
    const b = installed();
    finished(b, "j");
    finished(b, "p", { private: true });
    b.submit({ id: "open", kind: "macos", memoryGB: 100 }); // waits: too big to start
    expect(b.tick(PRIVATE_FILES_KEPT_MS).effects).toEqual([]);
    let r = b.tick(1);
    expect(r.fired).toEqual(["W.files(p)"]);
    expect(r.effects).toEqual([{ do: "remove-folder", id: "p" }]);
    expect(b.item("p")).toMatchObject({ state: "done", reason: "exit 0", filesGone: true });
    b.at(FILES_KEPT_MS - PRIVATE_FILES_KEPT_MS - 1);
    expect(b.tick().effects).toEqual([]);
    r = b.tick(1);
    expect(r.effects).toEqual([{ do: "remove-folder", id: "j" }]);
    expect(b.tick(D).effects).toEqual([]);
    expect(b.item("j")).toMatchObject({ state: "done", filesGone: true });
    expect(b.item("open").filesGone).toBeUndefined();
  });

  test("B.prune: a finished job's record and a closed service's go 30 days after they ended; open work never goes", () => {
    const b = installed();
    finished(b, "j");
    b.serve({ id: "web" });
    b.ok({ type: "service-start-failed", id: "web", reason: "no" });
    b.ok({ type: "service-closed", id: "web" });
    b.submit({ id: "w", kind: "macos", memoryGB: 100 }); // waits: too big to start
    b.tick(KEPT_MS);
    expect(Object.keys(b.m.items).sort()).toEqual(["j", "w"]);
    const r = b.tick(1);
    expect(r.fired).toContain("B.prune");
    expect(Object.keys(b.m.items)).toEqual(["w"]);
    expect(b.m.services).toEqual({});
    // The job's folder went at 7 days (W.files): only the service's is left to delete.
    expect(r.effects).toEqual([{ do: "remove-folder", id: "web" }]);
    // Its id is free again: the same id is a new job, not a retry of the old one.
    expect(b.submit({ id: "j" }).fired).toContain("W2(j)");
  });

  test("B.prune: at most 5,000 finished jobs are kept; the oldest go first, with their folders", () => {
    const b = installed();
    finished(b, "seed");
    const seed = b.item("seed");
    delete b.m.items.seed;
    for (let i = 0; i < KEPT_MAX + 2; i++) {
      const id = `job-${String(i).padStart(5, "0")}`;
      b.m.items[id] = { ...structuredClone(seed), id, since: b.now - (KEPT_MAX + 2 - i) * S };
    }
    const r = b.tick();
    expect(r.fired).toEqual(["B.prune"]);
    expect(r.effects).toEqual([{ do: "remove-folder", id: "job-00000" }, { do: "remove-folder", id: "job-00001" }]);
    expect(Object.keys(b.m.items)).toHaveLength(KEPT_MAX);
    expect(b.m.items["job-00002"]).toBeDefined();
  });

  test("migrate: a paired Mac's held cancels are dropped, and finished work older than taskbox keeps goes at the first tick", () => {
    const b = paired(installed());
    finished(b, "old");
    const saved = JSON.parse(JSON.stringify(b.m));
    saved.peers[MAC_B].pendingCancels = ["x"];
    const m = migrate(saved, create(b.m.self, "4.0.0"));
    expect(m.peers[MAC_B]).not.toHaveProperty("pendingCancels");
    const r = step(m, { type: "tick" }, b.now + KEPT_MS + 1);
    expect(r.refused).toBeUndefined();
    expect(r.model.items).toEqual({});
    expect(r.effects).toEqual([{ do: "remove-folder", id: "old" }]);
  });
});

describe("Connect GitHub: GH1-GH6, GH.woke, RQ3, RQ4", () => {
  const ORG = "an-org";
  const APP = "an-org-runners-1f2e";
  const gh = (b: Box) => b.m.settings.needs.github;
  const connect = (b: Box) => b.ok({ type: "connect-github", by: b.me(), org: ORG });

  test("GH1: a person here opens GitHub's page to make the App; asked again, it starts over", () => {
    const b = installed();
    const r = connect(b);
    expect(gh(b)).toMatchObject({ state: "waiting-for-browser", org: ORG, attempt: b.now, until: b.now + CONNECT_MS, detail: say("connect.browser", { org: ORG }) });
    expect(r.effects).toEqual([{ do: "connect-github", org: ORG, attempt: b.now }]);
    // The menu says what the person does in the browser, with no button: they are already at it.
    expect(view(b.m, b.now).needsYou).toContainEqual({ mac: BOX, text: `GitHub jobs: ${say("connect.browser", { org: ORG })}`, action: "" });
    b.at(S);
    connect(b);
    expect(gh(b).attempt).toBe(b.now);
    b.no({ type: "connect-github", by: b.me(), org: "not/an-org" }, /isn't a GitHub org name/);
    const off = installed({ ...ALL_OFFERS, github: false });
    off.no({ type: "connect-github", by: off.me(), org: ORG }, /doesn't offer GitHub jobs/);
    new Box().no({ type: "connect-github", by: new Box().me(), org: ORG }, /isn't set up/);
  });

  test("GH2, GH3: GitHub sends the App back, taskbox checks and keeps it, and GitHub is judged as ever (RQ)", () => {
    const b = installed();
    connect(b);
    const attempt = b.now;
    b.no({ type: "connect-back", attempt: attempt - 1 }, /earlier-connect/);
    b.at(M).ok({ type: "connect-back", attempt });
    expect(gh(b)).toMatchObject({ state: "created", until: b.now + CONNECT_CHECK_MS, detail: say("connect.checking") });
    b.ok({ type: "connect-made", attempt, slug: APP });
    expect(gh(b)).toEqual({ state: "doing", org: ORG, at: T0, last: attempt, detail: say("connect.made", { app: APP }) });
    b.ok({ type: "requirement", need: "github", state: "waiting-on-you", detail: `${APP}: it isn't installed on ${ORG}` });
    b.ok({ type: "requirement", need: "github", state: "done", detail: `${APP} on ${ORG}, 2 repositories` });
    expect(gh(b)).toMatchObject({ state: "done", org: ORG });
    // The org's App was there already, and GitHub takes it: kept, straight from the browser's wait.
    connect(b);
    b.ok({ type: "connect-made", attempt: b.now, slug: APP });
    expect(gh(b).state).toBe("doing");
  });

  test("GH4: a connect that fails says what happened and what to do; RQ3: a read meanwhile changes nothing", () => {
    const cases = [
      [{ reason: "timeout" }, say("connect.timeout", { org: ORG })],
      [{ reason: "unreachable", app: APP, why: "GitHub answered 502" }, say("connect.unreachable", { app: APP, why: "GitHub answered 502", org: ORG })],
      [{ reason: "refused", app: APP, why: "the App has a webhook" }, say("connect.refused", { app: APP, why: "the App has a webhook", org: ORG })],
      [{ reason: "wrong-account", app: APP, owner: "someone" }, say("connect.wrong-account", { app: APP, owner: "someone", org: ORG })],
    ] as const;
    for (const [why, words] of cases) {
      const b = installed();
      connect(b);
      const r = b.ok({ type: "requirement", need: "github", state: "waiting-on-you", detail: "GitHub isn't connected yet" });
      expect(r.fired).toEqual(["RQ3(github)"]);
      expect(gh(b).state).toBe("waiting-for-browser");
      b.ok({ type: "connect-back", attempt: b.now });
      b.ok({ type: "connect-failed", attempt: b.now, ...why } as Event);
      expect(gh(b)).toEqual({ state: "failed", org: ORG, at: T0, last: b.now, detail: words, connectFailed: true });
      expect(words).toMatch(/taskbox connect github an-org again/);
    }
    // Only the connect gives its own states.
    installed().no({ type: "requirement", need: "tools", state: "created" }, /connect-only/);
  });

  test("GH4, RQ4: a failed connect shows its words with Connect GitHub to try again, through reads, until GitHub is connected", () => {
    const b = installed();
    connect(b);
    b.ok({ type: "connect-failed", attempt: b.now, reason: "timeout" });
    const words = say("connect.timeout", { org: ORG });
    const row = () => view(b.m, b.now).offered.find((o) => o.type === "github")!;
    // Error, the failure's words, its retry, and no old read's time beside them.
    expect(row()).toMatchObject({ state: "error", detail: words, action: "Connect GitHub", needsYou: true });
    expect(row().checked).toBeUndefined();
    expect(view(b.m, b.now).needsYou).toContainEqual({ mac: BOX, text: `GitHub jobs: ${words}`, action: "Connect GitHub" });
    // The menu reads GitHub again each time it opens: that read keeps the failure (RQ4) rather than hiding it.
    const r = b.at(M).ok({ type: "requirement", need: "github", state: "waiting-on-you", detail: "GitHub isn't connected yet" });
    expect(r.fired).toEqual(["RQ4(github)"]);
    expect(gh(b)).toMatchObject({ state: "failed", detail: words, connectFailed: true });
    // Trying again starts over with the failure gone; a read that finds GitHub connected also ends it.
    connect(b);
    expect(gh(b).connectFailed).toBeUndefined();
    b.ok({ type: "connect-failed", attempt: b.now, reason: "timeout" });
    b.ok({ type: "requirement", need: "github", state: "done", detail: `${APP} on ${ORG}, 2 repositories` });
    expect(gh(b)).toEqual({ state: "done", org: ORG, at: b.now, last: b.now, detail: `${APP} on ${ORG}, 2 repositories` });
    // A read that fails by itself is retried by taskbox, with no button.
    b.ok({ type: "requirement", need: "github", state: "failed", detail: "GitHub couldn't be reached" });
    expect(row()).toMatchObject({ state: "error", action: "", needsYou: false });
  });

  test("the GitHub jobs row shows the connect while Tart still downloads", () => {
    const b = installed();
    b.ok({ type: "requirement", need: "tools", state: "doing" });
    b.ok({ type: "requirement", need: "github", state: "waiting-on-you", detail: "GitHub isn't connected yet" });
    connect(b);
    const row = () => view(b.m, b.now).offered.find((o) => o.type === "github")!;
    expect(row()).toMatchObject({ state: "waiting-for-setup", detail: say("connect.browser", { org: ORG }), action: "" });
    expect(row().checked).toBeUndefined();
    b.ok({ type: "connect-back", attempt: b.now });
    expect(row()).toMatchObject({ state: "waiting-for-setup", detail: say("connect.checking"), action: "" });
  });

  test("GH3: the App made just after the connect timed out still counts; a late answer of an earlier connect is ignored, never a bug", () => {
    const b = installed();
    connect(b);
    const attempt = b.now;
    b.ok({ type: "connect-back", attempt });
    b.tick(CONNECT_CHECK_MS + 1);
    expect(gh(b)).toMatchObject({ state: "failed", connectFailed: true, last: attempt });
    b.ok({ type: "connect-made", attempt, slug: APP });
    expect(gh(b)).toMatchObject({ state: "doing", detail: say("connect.made", { app: APP }) });
    expect(gh(b).connectFailed).toBeUndefined();
    // An older connect's answers, or a second one of this, after it ended: late, said plainly.
    for (const e of [{ type: "connect-made", attempt: attempt - 1, slug: APP }, { type: "connect-failed", attempt, reason: "timeout" }, { type: "connect-back", attempt }] as Event[])
      expect(b.no(e).refused).toMatchObject({ bug: false, late: true });
  });

  test("GH5: the connect's lease runs out: 11 minutes in the browser, 2 to check what came back", () => {
    const b = installed();
    connect(b);
    b.tick(CONNECT_MS - S);
    expect(gh(b).state).toBe("waiting-for-browser");
    b.tick(S);
    expect(gh(b)).toMatchObject({ state: "failed", detail: say("connect.timeout", { org: ORG }) });
    expect(gh(b).until).toBeUndefined();
    connect(b);
    b.ok({ type: "connect-back", attempt: b.now });
    b.tick(CONNECT_CHECK_MS);
    expect(gh(b)).toMatchObject({ state: "failed", detail: say("connect.slow", { org: ORG }) });
  });

  test("GH6: taskbox restarting ends the connect; GH.woke: a sleep moves its time on", () => {
    const b = installed();
    connect(b);
    const until = gh(b).until!;
    b.at(10 * M).ok({ type: "woke", slept: 10 * M });
    expect(gh(b).until).toBe(until + 10 * M);
    b.tick(2 * M);
    expect(gh(b).state).toBe("waiting-for-browser");
    const r = b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(r.fired).toContain("GH6(github)");
    expect(gh(b)).toMatchObject({ state: "failed", detail: say("connect.restarted", { org: ORG }) });
  });
});

// One id names one thing across the engine and the generated spec: a row id is reused only by the same row
// declared for another trigger or state (one dimension), and the computed and observed transitions have ids of
// their own. Session's rows are its observed transitions, taken as rows, so they share their ids.
test("every row and transition id names one thing", () => {
  const dims = new Map<string, Set<string>>();
  for (const r of ROWS) dims.set(r.id, (dims.get(r.id) ?? new Set()).add(r.dim));
  expect([...dims].filter(([, d]) => d.size > 1).map(([id]) => id)).toEqual([]);
  const computed = [...CAPACITY_TRANSITIONS, ...HEALTH_TRANSITIONS, ...REACH_TRANSITIONS].map((t) => t.id);
  expect(computed.filter((id, i) => computed.indexOf(id) !== i)).toEqual([]);
  const clash = computed.filter((id) => dims.has(id));
  expect(clash).toEqual([]);
});

describe("each offer holds its own work; setup and late facts", () => {
  test("an offer turned off holds its queued work: host jobs, a plain VM job beside GitHub jobs, and a service", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "h", kind: "host", memoryGB: 1 }, b.from(MAC_B));
    b.submit({ id: "v", memoryGB: 1 }, b.from(MAC_B));
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, host: false, vm: false } });
    b.ok({ type: "resume", by: b.me(), generation: b.m.admission.generation });
    for (const id of ["h", "v"]) expect(b.item(id)).toMatchObject({ state: "waiting" });
    expect(waitingFor(b.m, b.item("h"), b.now)).toBe(say("item.wait-not-offered"));
    b.no({ type: "serve", by: b.me(), service: { id: "s", port: 80, memoryGB: 1, forMs: H, exit: "cloudflare-quick" } }, /no longer offered/);
    b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS });
    for (const id of ["h", "v"]) expect(b.item(id).state).toBe("starting");
  });

  test("No secrets turned on cancels queued work that carries secrets, with words; the rest waits on", () => {
    const b = paired(installed({ ...ALL_OFFERS, ask: true }, MANY));
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "s1", secrets: true }, b.from(MAC_B));
    b.submit({ id: "s2", kind: "host", memoryGB: 1, secrets: true }, b.from(MAC_B));
    b.submit({ id: "plain" }, b.from(MAC_B));
    expect(b.item("s2").state).toBe("asking");
    const r = b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, ask: true, noSecrets: true } });
    for (const id of ["s1", "s2"]) expect(b.item(id)).toMatchObject({ state: "cancelled", reason: say("box.no-secrets-now") });
    expect(r.effects).toContainEqual({ do: "tell", mac: MAC_B, id: "s1", text: say("box.no-secrets-now") });
    expect(b.item("plain").state).toBe("waiting");
  });

  test("a skipped whole-Mac step is asked again once Host jobs is on, while setup waits", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, host: false } });
    b.ok({ type: "account-read", account: ACCOUNT });
    for (const step of ["offers", "account"] as const) b.ok({ type: "setup-step", step, state: "done" });
    b.ok({ type: "setup-step", step: "whole-mac", state: "skipped" });
    b.ok({ type: "setup-step", step: "checks", state: "waiting-on-you", detail: "free some space" });
    b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS });
    b.ok({ type: "setup-step", step: "whole-mac", state: "waiting-on-you", detail: "choose the account" });
    expect(b.m.install.setup["whole-mac"].state).toBe("waiting-on-you");
  });

  test("an rc.5 Mac mid-setup with Host jobs on is asked for the whole-Mac account; with it off, the step is skipped", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS });
    b.ok({ type: "account-read", account: ACCOUNT });
    b.ok({ type: "set-whole-mac", by: b.me(), account: { uid: 502, guid: "g2", name: "studio" } });
    for (const step of ["offers", "account", "whole-mac"] as const) b.ok({ type: "setup-step", step, state: "done" });
    b.ok({ type: "setup-step", step: "checks", state: "waiting-on-you", detail: "free some space" });
    const rc5 = (host: boolean) => {
      const s = structuredClone(stored(b.m)) as unknown as Parameters<typeof migrate>[0];
      delete (s.install.setup as Record<string, unknown>)["whole-mac"];
      s.settings!.offers!.host = host;
      return migrate(s, create(b.m.self)).install.setup["whole-mac"].state;
    };
    expect(rc5(true)).toBe("doing");
    expect(rc5(false)).toBe("skipped");
  });

  test("a fact that comes after what it reports on moved on is late, not a bug; one with nothing to name is still a bug", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    b.ok({ type: "cancel", by: b.me(), id: "j" });
    expect(b.no({ type: "item-beat", id: "j", until: b.now + M }).refused).toMatchObject({ bug: false, late: true, from: "item j ending" });
    b.ok({ type: "cleaned-up", id: "j" });
    expect(b.no({ type: "item-finished", id: "j", result: "exit 0" }).refused).toMatchObject({ bug: false, late: true });
    b.ok({ type: "unpair", by: b.me(), peer: MAC_B });
    expect(b.no({ type: "handover-taken", peer: MAC_B }).refused).toMatchObject({ bug: false, late: true });
    expect(b.no({ type: "warm-gone", vm: "gone-1" }).refused).toMatchObject({ bug: false, late: true });
    expect(b.no({ type: "item-up", id: "never" }).refused).toMatchObject({ bug: true });
  });
});

describe("L9: a clock set back never freezes the engine", () => {
  test("a connect under way: steps go on while the clock is behind, and a sleep then moves the lease no further than the browser's time", () => {
    const b = installed();
    b.ok({ type: "connect-github", by: b.me(), org: "an-org" });
    const until = b.m.settings.needs.github.until!;
    b.at(-2 * H).tick();
    b.ok({ type: "facts", facts: { beat: { until: b.now + M } } });
    expect(b.m.settings.needs.github).toMatchObject({ state: "waiting-for-browser", until });
    b.at(10 * M).ok({ type: "woke", slept: 10 * M });
    expect(b.m.settings.needs.github.until).toBe(Math.min(until + 10 * M, b.now + CONNECT_MS));
    // The clock catches up: the lease runs out as ever.
    b.tick(3 * H);
    expect(b.m.settings.needs.github.state).toBe("failed");
  });

  test("a service at its full 24 h: steps go on while the clock is behind, and its time is still never past 24 h from now when it's set", () => {
    const b = installed();
    b.serve({ id: "s1", forMs: 24 * H });
    const until = b.service("s1").until;
    b.at(-3 * H).tick();
    b.tick(M);
    expect(b.service("s1")).toMatchObject({ state: "starting", until });
    // Extending past 24 h from now is refused as ever, plainly.
    b.no({ type: "extend", by: b.me(), id: "s1", forMs: H }, /24 h|less/);
  });
});
