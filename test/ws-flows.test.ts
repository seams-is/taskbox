// The workspace flows on the pure model (workspace/flows.ts): downsize to Light and its time-out,
// pause now, the stop at once for memory and its resume,
// accounts bound to claim keys, more pool accounts, and what the box reports for the hold lease.
import { describe, expect, test } from "bun:test";
import { boxHold, downsize, downsized, flowsTick, freeze, pauseNow, thaw } from "../src/workspace/flows.ts";
import { approve, assign, doFor, emptyState, end, find, held, onBoot, queued, ready, request, start, stateLine, tick, type WsState } from "../src/workspace/model.ts";
import { parseState, stateText } from "../src/workspace/store.ts";
import { approved, asked, BOOT1, BOOT2, MIN, ok, OWNER, POOL, readyIn, readyState, RULES, started, T } from "./ws-helpers.ts";

const POOL3 = ["taskbox-ws1", "taskbox-ws2", "taskbox-ws3"];
const roundTrip = (s: WsState) => {
  const r = parseState(stateText(s));
  if (r.kind !== "ok") throw new Error(r.kind === "missing" ? "missing" : r.why);
  return r.state;
};

describe("downsize: pause --to light", () => {
  test("a ready Heavy saves to Light: progress answers downsize, --downsized shrinks the hold, and it stays ready", () => {
    const s = ok(downsize(readyState("heavy"), { name: "nova-1" }, RULES, T + MIN));
    const w = find(s, "nova-1")!;
    expect(w).toMatchObject({ state: "saving", to: "light", pausedBy: "owner" });
    expect(doFor(w)).toBe("downsize");
    expect(stateLine(w)).toBe("saving: asked to drop to Light");
    const d = ok(downsized(s, { name: "nova-1", agent: "nova" }, RULES, T + 2 * MIN));
    expect(find(d, "nova-1")).toMatchObject({ state: "ready", size: "light", asked: "heavy", hold: { memoryMB: 8192, cpus: 2 }, to: null, saveAskedAt: null });
    expect(held(d)).toEqual({ memoryMB: 8192, cpus: 2, whole: false });
    roundTrip(d);
  });
  test("a Whole drops to Light, and the box isn't held whole any more", () => {
    const s = ok(downsize(readyState("whole"), { name: "nova-1" }, RULES, T));
    const d = ok(downsized(s, { name: "nova-1", agent: "nova" }, RULES, T + MIN));
    expect(held(d).whole).toBe(false);
    expect(boxHold(d).hold).toBeUndefined();
  });
  test("with no --downsized in saveMinutes it is held to Light anyway, never paused for it", () => {
    const s = ok(downsize(readyState("heavy"), { name: "nova-1" }, RULES, T));
    const later = T + RULES.saveMs + 1;
    const f = flowsTick(s, RULES, later);
    expect(find(f.state, "nova-1")).toMatchObject({ state: "ready", size: "light" });
    expect(f.steps[0]!.text).toContain("Light's caps hold it now");
    // The core's own rule then leaves it alone: it isn't saving any more.
    expect(find(tick(f.state, RULES, later).state, "nova-1")!.state).toBe("ready");
  });
  test("refused for a Light, for one that isn't ready, and --downsized with no downsize asked", () => {
    expect(downsize(readyState("light"), { name: "nova-1" }, RULES, T).ok).toBe(false);
    const a = approved(asked(emptyState(), "nova", "heavy"), "nova-1", "heavy");
    expect(downsize(a, { name: "nova-1" }, RULES, T).ok).toBe(false);
    expect(downsized(readyState("heavy"), { name: "nova-1", agent: "nova" }, RULES, T).ok).toBe(false);
    const s = ok(downsize(readyState("heavy"), { name: "nova-1" }, RULES, T));
    expect(downsized(s, { name: "nova-1", agent: "orion" }, RULES, T).ok).toBe(false);
  });
  test("the owner's end while it downsizes ends it", () => {
    const s = ok(downsize(readyState("heavy"), { name: "nova-1" }, RULES, T));
    expect(find(ok(end(s, { name: "nova-1", by: "owner" }, T)), "nova-1")!.state).toBe("ending");
  });
});

describe("pause --now", () => {
  test("a ready workspace pauses at once, unsaved, and holds nothing", () => {
    const s = ok(pauseNow(readyState("heavy"), { name: "nova-1" }, T + MIN));
    expect(find(s, "nova-1")).toMatchObject({ state: "paused", pausedBy: "owner", saved: false, hold: null });
    expect(held(s)).toEqual({ memoryMB: 0, cpus: 0, whole: false });
  });
  test("one asked to save pauses now too; a request can't be paused", () => {
    const sv = ok(downsize(readyState("heavy"), { name: "nova-1" }, RULES, T));
    expect(find(ok(pauseNow(sv, { name: "nova-1" }, T)), "nova-1")).toMatchObject({ state: "paused", to: null });
    expect(pauseNow(asked(emptyState()), { name: "nova-1" }, T).ok).toBe(false);
  });
});

// Three Heavies approved in turn wait for the one Heavy slot.
function threeHeavies(): WsState {
  let s = readyState("heavy");
  for (const a of ["orion", "vega", "lyra"]) s = asked(s, a, "heavy");
  s = approved(s, "orion-2", "heavy", T, POOL3);
  s = approved(s, "vega-3", "heavy", T, POOL3);
  return s;
}

describe("the stop at once for memory", () => {
  test("freeze pauses it, keeps its hold and its boot, and resume in this boot continues it", () => {
    const f = freeze(readyState("light"), { name: "nova-1", text: "memory 12.1 GB of Light's 8.0" }, T + MIN);
    const w = find(f.state, "nova-1")!;
    expect(w).toMatchObject({ state: "paused", pausedBy: "memory", frozen: { at: T + MIN, text: "memory 12.1 GB of Light's 8.0" }, hold: { memoryMB: 8192, cpus: 2 }, boot: BOOT1 });
    expect(stateLine(w)).toBe("paused: stopped at once, memory 12.1 GB of Light's 8.0");
    expect(held(f.state).memoryMB).toBe(8192);
    roundTrip(f.state);
    const t = ok(thaw(f.state, { name: "nova-1", by: OWNER }, BOOT1, T + 2 * MIN));
    expect(find(t, "nova-1")).toMatchObject({ state: "ready", frozen: null, pausedBy: null });
  });
  test("after a restart it holds nothing, and resumes from the queue", () => {
    const f = freeze(readyState("light"), { name: "nova-1", text: "x" }, T).state;
    const b = onBoot(f, BOOT2, T + MIN).state;
    expect(find(b, "nova-1")).toMatchObject({ state: "paused", pausedBy: "restart", frozen: null, hold: null });
    expect(thaw(f, { name: "nova-1", by: OWNER }, BOOT2, T).ok).toBe(false);
  });
});

describe("accounts bound to claim keys", () => {
  const KEY_A = "A".repeat(43);
  const KEY_B = "B".repeat(43);
  const withClaim = (s: WsState, name: string, key: string): WsState => ({ ...s, workspaces: s.workspaces.map((w) => (w.name === name ? { ...w, claim: { key, n: 0 } } : w)) });
  test("an agent gets its own last account back only under the same key; another key gets it cleared", () => {
    let s = withClaim(asked(emptyState(), "nova", "light"), "nova-1", KEY_A);
    s = readyIn(started(approved(s, "nova-1", "light")), "nova-1");
    expect(s.accounts["taskbox-ws1"]).toMatchObject({ agent: "nova", key: KEY_A });
    s = ok(end(s, { name: "nova-1", by: "agent", agent: "nova" }, T));
    s = { ...s, workspaces: s.workspaces.map((w) => (w.name === "nova-1" ? { ...w, state: "ended" as const } : w)) };
    // Same name, same key: its files are there.
    const same = withClaim(asked(s, "nova", "light"), "nova-2", KEY_A);
    expect(find(approved(same, "nova-2", "light", T, ["taskbox-ws1"]), "nova-2")).toMatchObject({ user: "taskbox-ws1", clear: false });
    // Same name, another key: the account is cleared first.
    const other = withClaim(asked(s, "nova", "light"), "nova-2", KEY_B);
    const r = approve(other, { name: "nova-2", size: "light", by: OWNER, pool: ["taskbox-ws1"] }, RULES, T);
    expect(r.ok && find(r.state, "nova-2")).toMatchObject({ user: "taskbox-ws1", clear: true });
    expect(r.ok && r.said).toContain("clears nova's files in taskbox-ws1");
    roundTrip(r.ok ? r.state : s);
  });
});

describe("more pool accounts", () => {
  test("three agents and three accounts: two Lights run in the budget, the third waits for room", () => {
    let s = emptyState();
    for (const a of ["nova", "orion", "vega"]) s = asked(s, a, "light");
    for (const n of ["nova-1", "orion-2", "vega-3"]) s = approved(s, n, "light", T, POOL3);
    expect(s.workspaces.map((w) => w.user)).toEqual(POOL3);
    const st = start(s, RULES, T).state;
    expect(st.workspaces.map((w) => w.state)).toEqual(["starting", "starting", "approved"]);
  });
  test("a fourth agent with every account kept waits with the reason; the least used free one is taken, and cleared", () => {
    let s = emptyState();
    for (const a of ["nova", "orion"]) s = asked(s, a, "light", T);
    s = approved(s, "nova-1", "light", T);
    s = approved(s, "orion-2", "light", T + MIN);
    s = asked(s, "vega", "light", T + 2 * MIN);
    s = approved(s, "vega-3", "light", T + 2 * MIN);
    expect(find(s, "vega-3")!.user).toBeNull();
    s = ok(end(s, { name: "nova-1", by: "owner" }, T + 3 * MIN));
    const a = assign(s, POOL, T + 4 * MIN);
    expect(find(a.state, "vega-3")).toMatchObject({ user: "taskbox-ws1", clear: true });
    expect(a.steps[0]!.text).toContain("clears nova's files in taskbox-ws1");
  });
});

describe("the hold lease's view", () => {
  test("a Whole holding room is reported from its approval; a waiting request is said", () => {
    expect(boxHold(undefined)).toEqual({ requestWaiting: false });
    const s = readyState("whole");
    expect(boxHold(s)).toEqual({ hold: { since: T, why: "workspace nova-1 (Whole)" }, requestWaiting: false });
    expect(boxHold(asked(s, "orion", "light")).requestWaiting).toBe(true);
    expect(boxHold(readyState("light")).hold).toBeUndefined();
    // A Whole approved but not started holds nothing yet.
    expect(boxHold(approved(asked(emptyState()), "nova-1", "whole")).hold).toBeUndefined();
  });
});

describe("the state keeps the flows' fields", () => {
  test("each new field reads back, and one of the wrong shape is refused", () => {
    const s = readyState("heavy");
    const w = find(s, "nova-1")!;
    const full: WsState = { ...s, workspaces: [{ ...w, to: null, frozen: null, claim: { key: "C".repeat(43), n: 5 }, usage: { memoryMB: 4000, cpu: 1.5, at: T } }] };
    roundTrip(full);
    for (const bad of [{ to: "heavy" }, { claim: { key: "short", n: 1 } }, { usage: { memoryMB: -1, cpu: 0, at: T } }, { frozen: { at: T, text: "\u0007" } }]) {
      expect(() => stateText({ ...s, workspaces: [{ ...w, ...bad } as never] })).toThrow();
    }
    expect(() => stateText({ ...s, clearing: ["Nova"] })).toThrow();
    expect(() => stateText({ ...s, accounts: { "taskbox-ws1": { agent: "nova", usedAt: T, key: "x" } } })).toThrow();
  });
  test("a state from before, with standing rules and a rush, still reads; those fields are passed over", () => {
    const s = readyState("heavy");
    const w = find(s, "nova-1")!;
    const old = { ...s, rules: [{ id: "r_001", agent: "nova", key: `SHA256:${"C".repeat(43)}`, size: "light", window: { from: 1320, to: 420 }, expiresAt: T + 86_400_000, signedAt: T, by: "owner", uses: 2 }], ruleSeq: 1, workspaces: [{ ...w, rush: { force: true, at: T }, rushFor: "vega-2", rule: "r_001" }] };
    const r = parseState(JSON.stringify(old));
    expect(r.kind).toBe("ok");
    // Nothing reads them: the workspace saves for an approver, and the loop holds its room as before.
    expect(flowsTick((r as { state: WsState }).state, RULES, T).steps).toEqual([]);
  });
  test("a request and a start still go as before for a record with none of them", () => {
    const r = request(emptyState(), { agent: "nova", size: "light", why: "x" }, RULES, T);
    expect(r.ok).toBe(true);
    expect(ready(started(approved(ok(r), "nova-1", "light")), "nova-1", BOOT1, T).ok).toBe(true);
  });
});
