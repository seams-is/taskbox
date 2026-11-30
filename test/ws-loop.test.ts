// The loop reads root's workspaces state. What each kind of read holds, failing closed; the cached read from disk; and the watchers'
// lines while a Whole holds the box.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { heldOf, holdReason, STALE_TEXT, type WorkspacesNow } from "../src/held.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { Slots, whyWait } from "../src/loop.ts";
import { BUG } from "../src/bug.ts";
import { computeState } from "../src/state.ts";
import { stateHold, workspacesNow } from "../src/workspace/hold.ts";
import { end, ended, FRESH_MS, type WsState } from "../src/workspace/model.ts";
import { day } from "../src/workspace/show.ts";
import { readState, stateText, type StateRead } from "../src/workspace/store.ts";
import { FakeSys } from "./fake.ts";
import { CFG, loopDeps, tempRoot } from "./helpers.ts";
import { approved, asked, emptyState, ok, readyState, started, T } from "./ws-helpers.ts";

const fresh = (s: WsState, beat = T): StateRead => ({ kind: "ok", state: { ...s, beat } });
const queued = () => approved(asked(emptyState()), "nova-1", "whole");
const waiting = () => started(queued());
const active = () => readyState();
const done = () => ended(ok(end(active(), { name: "nova-1", by: "owner" }, T)), "nova-1", T).state;
const LINE = `CI paused for nova-1 (Whole), approved ${day(T, T)}`;

describe("the state, as the loop holds it", () => {
  test("each kind of read: missing and newer hold nothing; bad holds every slot", () => {
    const rows: [string, StateRead, number, string | undefined][] = [
      ["missing", { kind: "missing" }, 0, undefined],
      ["no workspace", fresh({ ...waiting(), workspaces: [] }), 0, undefined],
      ["requested", fresh(asked(emptyState())), 0, undefined],
      ["approved, in the queue", fresh(queued()), 0, undefined],
      ["starting", fresh(waiting()), 2, "workspace"],
      ["active", fresh(active()), 2, "workspace"],
      ["done", fresh(done()), 0, undefined],
      ["bad", { kind: "bad", why: "the state doesn't parse", torn: true }, 2, "bad"],
      ["not root's", readState({ bytes: new TextEncoder().encode(stateText(waiting())), uid: 501, mode: 0o100644, nlink: 1, isFile: true }), 2, "bad"],
      // A newer state holds no slot (store.ts failMode): the guard stops the pool's processes for it.
      ["newer", { kind: "newer", v: 3, why: "" }, 0, "newer"],
    ];
    for (const [name, r, h, kind] of rows) {
      const w = workspacesNow(r, T);
      expect([name, heldOf(w, 2), holdReason(w)?.kind]).toEqual([name, h, kind]);
    }
    expect(holdReason(workspacesNow(fresh(active()), T))?.text).toContain("nova-1");
  });

  test("a stale state holds the larger of the last good read and itself, never frees a slot, and is the box's problem", () => {
    const late = T + FRESH_MS + 1;
    const heldBefore = workspacesNow(fresh(active()), T);
    const freeBefore = workspacesNow({ kind: "missing" }, T);
    expect(heldOf(workspacesNow(fresh(done()), late, heldBefore), 2)).toBe(2);
    expect(heldOf(workspacesNow(fresh(active()), late, freeBefore), 2)).toBe(2);
    expect(heldOf(workspacesNow(fresh(active()), late), 2)).toBe(2);
    expect(heldOf(workspacesNow(fresh(done()), late), 2)).toBe(0);
    for (const s of [active(), done()]) expect(holdReason(workspacesNow(fresh(s), late))?.kind).toBe("stale");
  });
});

describe("the cached read from disk", () => {
  function setup() {
    const root = tempRoot();
    const file = join(root, "opt/taskbox-state/workspaces.json");
    mkdirSync(dirname(file), { recursive: true });
    let now = T;
    const write = (s: WsState, beat = now) => writeFileSync(file, stateText({ ...s, beat }), { mode: 0o644 });
    const read = stateHold(file, process.getuid!(), () => now, { everyMs: 5_000 });
    return { file, write, read, tick: (ms: number) => (now += ms) };
  }

  test("reads root's file the safe way, at most every few seconds, and again once it changed", () => {
    const t = setup();
    expect(heldOf(t.read(), 2)).toBe(0);
    t.write(active());
    // Within the cache's few seconds, the last read stands.
    t.tick(1_000);
    expect(heldOf(t.read(), 2)).toBe(0);
    t.tick(5_000);
    expect(holdReason(t.read())?.kind).toBe("workspace");
    t.write(done());
    utimesSync(t.file, new Date(T + 60_000), new Date(T + 60_000));
    t.tick(5_000);
    expect(heldOf(t.read(), 2)).toBe(0);
  });

  test("a state that isn't root's, can be written by others, or is a link holds every slot", () => {
    const t = setup();
    t.write(done());
    chmodSync(t.file, 0o666);
    expect(holdReason(t.read())?.kind).toBe("bad");
    const other = setup();
    const real = join(dirname(other.file), "real.json");
    writeFileSync(real, stateText({ ...done(), beat: T }), { mode: 0o644 });
    symlinkSync(real, other.file);
    expect(heldOf(other.read(), 3)).toBe(3);
    // Not root's: the test reads as root uid 0, and the file is the test's user's.
    const t2 = setup();
    t2.write(done());
    expect(holdReason(stateHold(t2.file, 0, () => T)())?.kind).toBe("bad");
  });

  test("with workspaces off, a stale state is no problem of the box's, and what it holds still counts", () => {
    const root = tempRoot();
    const file = join(root, "ws.json");
    writeFileSync(file, stateText({ ...active(), beat: T }), { mode: 0o644 });
    const late = T + FRESH_MS + 1;
    const off = stateHold(file, process.getuid!(), () => late, { on: false })();
    expect([heldOf(off, 2), holdReason(off)?.kind]).toEqual([2, "workspace"]);
    expect(holdReason(stateHold(file, process.getuid!(), () => late)())?.kind).toBe("stale");
  });

});

describe("the loop's wait", () => {
  function deps(w: WorkspacesNow, drain = false) {
    const d = loopDeps(new FakeSys(), tempRoot());
    d.cfg = { ...CFG, vmsAtOnce: 2 };
    d.box = new Slots(2);
    d.slot = 1;
    d.workspaces = () => w;
    if (drain) {
      d.checks = { ...d.checks, rootUid: process.getuid!() };
      const f = rootStateOf(d.paths).control;
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify({ v: 1, availability: "drained", gen: 2, since: T, actor: "service" }), { mode: 0o644 });
    }
    return d;
  }

  test("a held slot waits for the workspace; a state that can't be trusted waits too", async () => {
    expect((await whyWait(deps(workspacesNow(fresh(active()), T))))?.key).toBe("workspace");
    expect(await whyWait(deps(workspacesNow({ kind: "bad", why: "the state isn't root's" }, T)))).toBeDefined();
    // A newer state starts VMs as before: only the watchers say taskbox update.
    expect(await whyWait(deps(workspacesNow({ kind: "newer", v: 3, why: "" }, T)))).toBeUndefined();
    expect(await whyWait(deps(workspacesNow({ kind: "missing" }, T)))).toBeUndefined();
  });

  test("a drain and a Whole together: the wait is the box's availability first", async () => {
    expect((await whyWait(deps(workspacesNow(fresh(active()), T), true)))?.key).toBe("paused");
  });
});

describe("the watchers' lines", () => {
  const loop = (o: Record<string, unknown>) => ({ slotCount: 2, ...o });
  const held = { heldKind: "workspace", heldFor: LINE };
  const at = (o: Record<string, unknown>) => {
    const st = computeState({ now: T, loopRunning: true, loop: loop(o) });
    return [st.word, st.notify];
  };
  test("a Whole is CI paused as expected; newer keeps the word; bad or stale is Failing, and notifies", () => {
    expect(at({ ...held, slot: "waiting", waitingFor: LINE })).toEqual(["Waiting", false]);
    expect(at({ ...held, slot: "idle" })).toEqual(["Waiting", false]);
    expect(at({ ...held, slot: "running a job", job: "check", slotAt: T - 60_000 })).toEqual(["Running", false]);
    expect(at({ heldKind: "newer", heldFor: "newer", slot: "running a job", job: "check" })).toEqual(["Running", false]);
    expect(at({ heldKind: "newer", heldFor: "newer", slot: "idle" })).toEqual(["Ready", false]);
    expect(at({ heldKind: "bad", heldFor: "bad", slot: "waiting" })).toEqual(["Failing", true]);
    expect(at({ heldKind: "stale", heldFor: STALE_TEXT, slot: "waiting", waitingFor: STALE_TEXT })).toEqual(["Failing", true]);
    expect(computeState({ now: T, loopRunning: true, loop: loop({ heldKind: "bad", heldFor: "bad", slot: "waiting" }) }).next).toBe(BUG);
  });
});
