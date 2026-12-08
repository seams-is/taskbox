// Warm runner VMs: they exist only while GitHub jobs are offered and GitHub is connected, never hold whole-Mac
// work, show as what they are, and a stored "connected" from before a restart is proved again first.
import { describe, expect, test } from "bun:test";
import { create, migrate, NEEDS, status, stored, view } from "../src/engine/index.ts";
import { ACCOUNT, ALL_OFFERS, Box, installed, MAC_B, paired } from "./engine-kit.ts";

const warm = (b: Box, vm: string, kind: "linux" | "macos" = "linux") => b.send({ type: "warm-wanted", vm, kind, memoryGB: kind === "linux" ? 4 : 8 });
const stops = (r: { effects: { do: string; vm?: string }[] }) => r.effects.filter((e) => e.do === "stop-vm").map((e) => e.vm);

describe("a stored GitHub connection is proved again before a warm VM starts", () => {
  test("after a restart, a need GitHub met before is checked again, and no warm VM starts until it is", () => {
    const b = installed();
    b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(b.m.settings.needs.github.state).toBe("doing");
    expect(warm(b, "tb-warm-a").refused?.why).toMatch(/GitHub jobs is waiting for setup/);
    expect(b.m.warm).toEqual({});
    b.ok({ type: "requirement", need: "github", state: "done", detail: "GitHub: acme-box on acme" });
    expect(warm(b, "tb-warm-a").refused).toBeUndefined();
  });

  test("an rc.2 Mac whose GitHub step was done comes out checking GitHub, not trusting it", () => {
    const m = installed().m;
    const s = stored(m) as unknown as Record<string, any>;
    delete s.settings.needs;
    s.install.setup = { ...s.install.setup, tools: { state: "done" }, github: { state: "done" } };
    const b = new Box(migrate(s as Parameters<typeof migrate>[0], create({ name: m.self.name, uid: ACCOUNT.uid }, "4.0.0-rc.3")));
    b.ok({ type: "facts", facts: { ramGB: 64 } });
    b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(warm(b, "tb-warm-a").refused).toBeDefined();
    expect(b.m.warm).toEqual({});
  });

  test("GitHub not offered: its need is left alone and no warm VM starts", () => {
    const b = installed({ ...ALL_OFFERS, github: false });
    b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(warm(b, "tb-warm-a").refused?.why).toMatch(/GitHub jobs aren't offered/);
  });
});

describe("warm VMs stop once GitHub isn't wanted or isn't connected", () => {
  const two = () => {
    const b = installed();
    b.ok({ type: "warm-wanted", vm: "tb-warm-l", kind: "linux", memoryGB: 4 });
    b.ok({ type: "warm-wanted", vm: "tb-warm-m", kind: "macos", memoryGB: 8 });
    return b;
  };

  test("GitHub turned off: each warm VM is asked to stop once, and goes when it has", () => {
    const b = two();
    const r = b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, github: false } });
    expect(stops(r).sort()).toEqual(["tb-warm-l", "tb-warm-m"]);
    expect(stops(b.tick(5000))).toEqual([]);
    b.ok({ type: "warm-gone", vm: "tb-warm-l" });
    b.ok({ type: "warm-gone", vm: "tb-warm-m" });
    expect(b.m.warm).toEqual({});
  });

  test("GitHub stops answering (the github check fails): warm VMs stop, once", () => {
    const b = two();
    const r = b.ok({ type: "facts", facts: { failing: ["github"] } });
    expect(stops(r).sort()).toEqual(["tb-warm-l", "tb-warm-m"]);
    expect(stops(b.ok({ type: "facts", facts: { failing: ["github"] } }))).toEqual([]);
  });

  test("GitHub no longer connected (its need isn't met): warm VMs stop", () => {
    const b = two();
    const r = b.ok({ type: "requirement", need: "github", state: "waiting-on-you", detail: "the App isn't installed yet" });
    expect(stops(r).sort()).toEqual(["tb-warm-l", "tb-warm-m"]);
  });
});

describe("whole-Mac work and warm VMs", () => {
  const waitingWhole = () => {
    const b = paired(installed());
    b.ok({ type: "warm-wanted", vm: "tb-warm-l", kind: "linux", memoryGB: 4 });
    b.ok({ type: "warm-wanted", vm: "tb-warm-m", kind: "macos", memoryGB: 8 });
    const r = b.submit({ id: "whole", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 }, b.from(MAC_B));
    return { b, r };
  };

  test("a whole-Mac workspace stops the warm VMs, starts once they're gone, and none starts meanwhile", () => {
    const { b, r } = waitingWhole();
    expect(b.item("whole").state).toBe("waiting");
    expect(stops(r).sort()).toEqual(["tb-warm-l", "tb-warm-m"]);
    expect(warm(b, "tb-warm-x").refused?.why).toMatch(/whole-Mac/);
    b.ok({ type: "warm-gone", vm: "tb-warm-l" });
    expect(b.item("whole").state).toBe("waiting");
    b.ok({ type: "warm-gone", vm: "tb-warm-m" });
    expect(b.item("whole").state).toBe("starting");
  });

  test("a waiting item says what it waits for, in the status a paired Mac reads", () => {
    const { b } = waitingWhole();
    const row = status(b.m, b.now).items.find((i) => i.id === "whole")!;
    expect(row.reason).toBe("whole-Mac work runs alone: stopping 2 VMs that stood by for GitHub jobs");
  });
});

describe("the headline names what runs", () => {
  test("Running with only warm VMs says so, and says when they're stopping", () => {
    const b = installed();
    b.ok({ type: "warm-wanted", vm: "tb-warm-l", kind: "linux", memoryGB: 4 });
    expect(view(b.m, b.now).self).toMatchObject({ word: "Running", detail: "1 VM standing by for GitHub jobs" });
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, github: false } });
    expect(view(b.m, b.now).self).toMatchObject({ word: "Running", detail: "stopping 1 VM that stood by for GitHub jobs" });
  });
});

describe("the version a Mac reports", () => {
  test("a pkg installed over a running taskbox: the version that starts is the one reported", () => {
    const b = installed();
    b.ok({ type: "agent-started", version: "4.0.1", alive: [] });
    expect(status(b.m, b.now).version).toBe("4.0.1");
  });

  // Installer replaced the app, so no copy of what ran before is kept: nothing to go back to, until the next
  // update keeps the version that ran just before it.
  test("a pkg installed over an updated Mac: going back never names a version older than the one that ran before", () => {
    const b = installed();
    b.ok({ type: "update-now", by: b.me(), version: "4.1.0", verified: true });
    b.ok({ type: "swapped", version: "4.1.0" });
    b.ok({ type: "proof-passed" });
    expect(b.m.install).toMatchObject({ version: "4.1.0", previous: "4.0.0" });
    b.ok({ type: "agent-started", version: "4.2.0", alive: [] });
    expect(b.m.install.version).toBe("4.2.0");
    expect(b.m.install.previous).toBeUndefined();
    const r = b.ok({ type: "update-now", by: b.me(), version: "4.3.0", verified: true });
    expect(r.effects.find((e) => e.do === "write-marker")).toMatchObject({ to: "4.3.0", from: "4.2.0" });
    b.ok({ type: "swapped", version: "4.3.0" });
    expect(b.ok({ type: "proof-passed" }).effects).toContainEqual({ do: "prune-copies", keep: "4.2.0" });
    expect(b.m.install).toMatchObject({ version: "4.3.0", previous: "4.2.0" });
  });

  test("a plain restart keeps the version kept for going back", () => {
    const b = installed();
    b.ok({ type: "update-now", by: b.me(), version: "4.1.0", verified: true });
    b.ok({ type: "swapped", version: "4.1.0" });
    b.ok({ type: "proof-passed" });
    b.ok({ type: "agent-started", version: "4.1.0", alive: [] });
    expect(b.m.install.previous).toBe("4.0.0");
  });
});

test("every need is declared", () => expect([...NEEDS]).toEqual(["tools", "github"]));
