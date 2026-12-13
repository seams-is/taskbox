// The services a Mac offers never hold its setup or each other: setup ends with GitHub and Tart still waiting,
// pairing follows, each service shows its own state, and an rc.2 Mac stuck on them comes out set up.
import { describe, expect, test } from "bun:test";
import { create, migrate, type Model, NEEDS, offerRows, SETUP_STEPS, stored, view } from "../src/engine/index.ts";
import { ACCOUNT, ALL_OFFERS, Box, installed, MAC_B, paired, WHOLE_MAC } from "./engine-kit.ts";

// Setup walked through the Mac's own steps only: Tart is downloading and GitHub isn't connected.
function setUpWaiting(): Box {
  const b = new Box();
  b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
  b.ok({ type: "set-offers", by: b.me(), offers: ALL_OFFERS });
  b.ok({ type: "account-read", account: ACCOUNT });
  b.ok({ type: "set-whole-mac", by: b.me(), account: WHOLE_MAC });
  b.ok({ type: "requirement", need: "tools", state: "doing" });
  b.ok({ type: "requirement", need: "github", state: "waiting-on-you", detail: "GitHub isn't connected yet" });
  for (const s of SETUP_STEPS.slice(1)) b.ok({ type: "setup-step", step: s, state: s === "pair" ? "skipped" : "done" });
  b.ok({ type: "facts", facts: { ramGB: 64 } });
  return b;
}
const rows = (m: Model) => Object.fromEntries(offerRows(m).map((r) => [r.type, r.state]));

describe("services never hold the Mac's setup", () => {
  test("setup is done with GitHub and Tart waiting, and pairing is allowed then", () => {
    const b = setUpWaiting();
    expect(b.m.install.state).toBe("installed");
    expect(b.m.admission.state).toBe("open");
    expect(rows(b.m)).toEqual({ vm: "waiting-for-setup", host: "active", github: "waiting-for-setup" });
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "123456", key: "key-b-1" });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "123456" });
    expect(b.m.peers[MAC_B]!.pairing).toBe("paired");
  });

  test("each service has its own state: host jobs runs while VM jobs waits for Tart and GitHub for its connection", () => {
    const b = setUpWaiting();
    b.submit({ id: "h1", kind: "host", memoryGB: 1 });
    b.submit({ id: "v1", kind: "linux", memoryGB: 4 });
    b.tick();
    expect(b.item("h1").state).toBe("starting");
    expect(b.item("v1").state).toBe("waiting");
    b.no({ type: "serve", by: b.me(), service: { id: "s1", port: 8000, memoryGB: 2, forMs: 3_600_000, exit: "cloudflare-quick" } }, /VM jobs is waiting for setup/);
    b.no({ type: "warm-wanted", vm: "w1", kind: "linux", memoryGB: 4 }, /waiting for setup/);

    b.ok({ type: "requirement", need: "tools", state: "done", detail: "Tart ready" });
    expect(b.item("v1").state).toBe("starting");
    expect(rows(b.m)).toEqual({ vm: "active", host: "active", github: "waiting-for-setup" });
    b.no({ type: "warm-wanted", vm: "w1", kind: "linux", memoryGB: 4 }, /GitHub jobs is waiting for setup: GitHub isn't connected yet/);

    b.ok({ type: "requirement", need: "github", state: "done" });
    b.ok({ type: "warm-wanted", vm: "w1", kind: "linux", memoryGB: 4 });
    expect(rows(b.m)).toEqual({ vm: "active", host: "active", github: "active" });
  });

  test("error and paused: a failed need or a check that blocks one service leaves the others as they are", () => {
    const b = installed();
    b.ok({ type: "requirement", need: "tools", state: "failed", detail: "Tart couldn't be downloaded" });
    expect(rows(b.m)).toEqual({ vm: "error", host: "active", github: "waiting-for-setup" });
    b.ok({ type: "requirement", need: "tools", state: "done" });
    b.ok({ type: "facts", facts: { failing: ["github"] } });
    expect(rows(b.m)).toEqual({ vm: "active", host: "active", github: "error" });
    b.ok({ type: "facts", facts: { failing: ["softnet"] } });
    expect(rows(b.m)).toEqual({ vm: "waiting-for-setup", host: "active", github: "waiting-for-setup" });
    b.ok({ type: "facts", facts: { failing: [] } });
    b.ok({ type: "pause", by: b.me() });
    expect(rows(b.m)).toEqual({ vm: "paused", host: "paused", github: "paused" });
  });

  test("Needs you names what's needed plainly, with one action and no placeholder", () => {
    const b = setUpWaiting();
    const v = view(b.m, b.now);
    expect(v.self.word).toBe("Ready");
    expect(v.needsYou).toEqual([{ mac: b.m.self.name, text: "GitHub jobs: GitHub isn't connected yet", action: "Connect GitHub" }]);
    expect(v.offered.map((r) => `${r.name}: ${r.word}`)).toEqual(["VM jobs: Waiting for setup", "Host jobs: Active", "GitHub jobs: Waiting for setup"]);
    expect(JSON.stringify(v)).not.toMatch(/\bORG\b|\bHOST\b/);
  });
});

describe("an rc.2 Mac stuck on GitHub or Tart", () => {
  // As rc.2 saved it: setup's nine steps, stopped at the first service step that waited.
  const rc2 = (setup: Record<string, { state: string; detail?: string }>) => {
    const m = create({ name: "box", uid: ACCOUNT.uid }, "4.0.0-rc.2");
    const s = stored(m) as unknown as Record<string, any>;
    s.install = { ...s.install, state: "setting-up", account: ACCOUNT, setup };
    s.settings = { offers: ALL_OFFERS, caps: s.settings.caps, hostPolicy: {} };
    return s;
  };
  const done = { state: "done" };
  const head = { installer: done, offers: done, account: done, checks: done, tailscale: done };

  test("waiting for GitHub: the update brings it out set up, with nothing asked", () => {
    const s = rc2({ ...head, tools: done, agent: done, github: { state: "waiting-on-you", detail: "Connect GitHub: workshop connect github ORG" }, pair: { state: "pending" } });
    const b = new Box(migrate(s as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid }, "4.0.0-rc.3")));
    expect(Object.keys(b.m.install.setup)).toEqual([...SETUP_STEPS]);
    expect(b.m.settings.needs).toEqual({ tools: { state: "done" }, github: { state: "waiting-on-you" } });
    b.tick();
    expect(b.m.install.state).toBe("installed");
    expect(rows(b.m)).toEqual({ vm: "active", host: "active", github: "waiting-for-setup" });
    expect(JSON.stringify(view(b.m, b.now))).not.toMatch(/\bORG\b/);
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, code: "123456", key: "key-b-1" });
  });

  test("Tart failed: the agent step it held back is done, so setup finishes too", () => {
    const s = rc2({ ...head, tools: { state: "failed", detail: "download failed" }, agent: { state: "pending" }, github: { state: "pending" }, pair: { state: "pending" } });
    const b = new Box(migrate(s as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid }, "4.0.0-rc.3")));
    b.tick();
    expect(b.m.install.state).toBe("installed");
    expect(b.m.settings.needs.tools.state).toBe("failed");
    expect(b.m.settings.needs.github.state).toBe("pending");
  });

  test("stuck on a Mac step (checks failed), it stays in setup: only the service steps are lifted", () => {
    const s = rc2({ ...head, checks: { state: "failed", detail: "disk low" }, tools: { state: "pending" }, agent: { state: "pending" }, github: { state: "pending" }, pair: { state: "pending" } });
    const b = new Box(migrate(s as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid }, "4.0.0-rc.3")));
    b.tick();
    expect(b.m.install.state).toBe("setting-up");
    expect(b.m.install.setup.agent.state).toBe("pending");
  });

  test("a state saved by this version is kept as it is", () => {
    const b = installed();
    const again = migrate(stored(b.m) as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid }));
    expect(stored(again)).toEqual(stored(b.m));
    expect(NEEDS.every((n) => again.settings.needs[n].state === "done")).toBe(true);
  });
});

describe("an rc.3 Mac, where every Mac asked a person first", () => {
  test("the update drops hostPolicy, asks no more, and what was asking starts", () => {
    const old = paired(installed({ ...ALL_OFFERS, ask: true }));
    old.submit({ id: "ws", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 }, old.from(MAC_B));
    expect(old.item("ws").state).toBe("asking");
    // As rc.3 saved it: no Ask first setting, and a hostPolicy that asked.
    const s = stored(old.m) as unknown as Record<string, any>;
    delete s.settings.offers.ask;
    s.settings.hostPolicy = { [MAC_B]: "ask" };
    const b = new Box(migrate(s as Parameters<typeof migrate>[0], create({ name: "box", uid: ACCOUNT.uid }, "4.0.0-rc.4")));
    b.now = old.now;
    expect(b.m.settings.offers.ask).toBe(false);
    expect("hostPolicy" in b.m.settings).toBe(false);
    // The agent's first turn after the update: this Mac's facts, then its rows.
    expect(b.ok({ type: "facts", facts: old.m.facts }).fired).toEqual(expect.arrayContaining(["W3(ws)", "W6(ws)"]));
    expect(b.item("ws").state).toBe("starting");
  });
});
