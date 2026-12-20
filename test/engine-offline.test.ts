// This Mac offline, and back: its own outage is said as its own, lost contact is one quiet alarm for its own
// work, and a job that ended while it was away is told once it's back.
import { describe, expect, test } from "bun:test";
import { reach } from "../src/engine/observed.ts";
import type { StatusAnswer } from "../src/engine/types.ts";
import { view } from "../src/engine/view.ts";
import { BOX, Box, KEY_B, M, MAC_B, MAC_C, NAME_B, NAME_C, S, answer, installed, paired } from "./engine-kit.ts";

type Row = StatusAnswer["items"][number];
const job = (id: string, from: string, state: Row["state"] = "running", reason?: string): Row => ({ id, state, from, kind: "linux", ...(reason ? { reason } : {}) });

// A laptop (mac-c) paired with mac-b, which runs its work. Tailscale here is up and says mac-b is online.
function laptop(): Box {
  const lap = paired(installed(undefined, undefined, NAME_C), [[NAME_B, KEY_B]]);
  lap.ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [MAC_B]: true } } } });
  return lap;
}
// One of the shell's turns: what Tailscale says, then a tick. linked false: up, with no working network under it.
const turn = (b: Box, dt: number, linked = true) => {
  b.at(dt).ok({ type: "facts", facts: { network: { selfOnline: true, ...(linked ? {} : { linked: false }), peers: { [MAC_B]: true } } } });
  return b.tick();
};
const lost = (b: Box) => view(b.m, b.now).alarms.filter((a) => a.kind === "lost-contact");

describe("this Mac offline", () => {
  test("a Wi-Fi drop or captive portal here is this Mac's own outage: never 'log in there' on the other Mac, and no lost contact", () => {
    const lap = laptop();
    answer(lap, MAC_B, { items: [job("j", MAC_C)] });
    // Tailscale still says Running, and mac-b's online flag is frozen: only its health says it has no network.
    turn(lap, 5 * S, false);
    expect(view(lap.m, lap.now).banner).toBeUndefined(); // mac-b answered 5 s ago: not cut off yet
    turn(lap, 40 * S, false);
    expect(view(lap.m, lap.now).banner).toMatch(/^This Mac is offline: check its Wi-Fi or network/);
    for (let i = 0; i < 60; i++) turn(lap, 15 * S, false); // 15 min
    const v = view(lap.m, lap.now);
    expect(v.peers[0]!.reach).toBe("stale");
    expect(v.peers[0]!.headline).toMatchObject({ grey: true });
    expect(v.peers[0]!.headline!.word).not.toBe("Waiting for login");
    expect(lost(lap)).toEqual([]);
    expect(v.alarms.map((a) => a.kind)).toEqual(["this-mac-offline"]);
    // Back: the time it was cut off isn't held against mac-b, which gets its chance to answer first.
    turn(lap, 5 * S);
    expect(view(lap.m, lap.now).banner).toBeUndefined();
    expect(reach(lap.m.machines[MAC_B]!, lap.m.facts, lap.now)).toBe("stale");
    turn(lap, 15 * S);
    expect(lost(lap)).toEqual([]);
    answer(lap, MAC_B, { items: [job("j", MAC_C)] });
    expect(view(lap.m, lap.now).peers[0]!.reach).toBe("fresh");
  });

  test("Tailscale without internet, on a network where mac-b still answers, isn't offline", () => {
    const lap = laptop();
    for (let i = 0; i < 20; i++) {
      turn(lap, 15 * S, false);
      answer(lap, MAC_B);
    }
    expect(view(lap.m, lap.now).banner).toBeUndefined();
    expect(lap.m.facts.cut).toBeUndefined();
  });

  test("a peer that really stays silent while this Mac is online still shows lost, after 3 min", () => {
    const lap = laptop();
    answer(lap, MAC_B, { items: [job("j", MAC_C)] });
    for (let i = 0; i < 13; i++) turn(lap, 15 * S);
    expect(view(lap.m, lap.now).banner).toBeUndefined();
    expect(view(lap.m, lap.now).peers[0]!.headline!.word).toBe("Waiting for login");
    expect(lost(lap)).toHaveLength(1);
  });
});

describe("lost contact", () => {
  test("one alarm per paired Mac, for this Mac's own work only, and none while this Mac is itself offline", () => {
    const lap = laptop();
    answer(lap, MAC_B, { items: [job("a", MAC_C), job("b", MAC_C), job("c", MAC_C), job("theirs", BOX), job("gh", MAC_B), job("old", MAC_C, "done")] });
    for (let i = 0; i < 13; i++) turn(lap, 15 * S);
    expect(lost(lap)).toEqual([expect.objectContaining({ peer: NAME_B, text: expect.stringMatching(/^Lost contact with mac-b, which was running 3 of this Mac's jobs: /) })]);
    expect(view(lap.m, lap.now).peers[0]!.lostContact).toEqual(["a", "b", "c"]);
    // Then this Mac loses its own network: the alarm goes, and the banner says whose outage it is.
    turn(lap, 15 * S, false);
    expect(lost(lap)).toEqual([]);
    expect(view(lap.m, lap.now).peers[0]!.lostContact).toEqual([]);
    expect(view(lap.m, lap.now).banner).toMatch(/^This Mac is offline/);
    // Only others' work there: nothing to alarm about.
    const other = laptop();
    answer(other, MAC_B, { items: [job("theirs", BOX), job("gh", MAC_B)] });
    for (let i = 0; i < 13; i++) turn(other, 15 * S);
    expect(lost(other)).toEqual([]);
  });

  test("signed out of Tailscale here: no lost contact either", () => {
    const lap = laptop();
    answer(lap, MAC_B, { items: [job("j", MAC_C)] });
    for (let i = 0; i < 13; i++) lap.at(15 * S).ok({ type: "facts", facts: { network: { selfOnline: false, peers: {} } } });
    expect(lost(lap)).toEqual([]);
    expect(view(lap.m, lap.now).banner).toBe("This Mac is offline: sign in to Tailscale");
  });
});

describe("a job's end, told to the Mac that sent it", () => {
  const notices = (r: { effects: { do: string; text?: string }[] }) => r.effects.filter((e) => e.do === "notify").map((e) => e.text);

  test("a Mac offline as its job ended there hears of it from the first read once it's back, once", () => {
    const lap = laptop();
    // The first read since pairing: what had already ended is old news.
    expect(notices(answer(lap, MAC_B, { items: [job("old", MAC_C, "done", "exit 0"), job("j", MAC_C)] }))).toEqual([]);
    // The laptop is offline for an hour; j ends on mac-b meanwhile, and its tell never arrives.
    for (let i = 0; i < 240; i++) turn(lap, 15 * S, false);
    const back = answer(lap, MAC_B, { items: [job("old", MAC_C, "done", "exit 0"), job("j", MAC_C, "failed", "interrupted"), job("theirs", BOX, "done", "exit 0")] });
    expect(notices(back)).toEqual([expect.stringMatching(/^mac-b: j failed: taskbox on mac-b restarted while it ran .*: run it again$/)]);
    expect(notices(answer(lap, MAC_B, { items: [job("old", MAC_C, "done", "exit 0"), job("j", MAC_C, "failed", "interrupted")] }))).toEqual([]);
    // Kept with the pairing (stored), so a restart doesn't tell it again.
    expect(lap.m.machines[MAC_B]!.told).toEqual(["old", "j"]);
  });

  test("the box's tell says it at once, and only once: neither a second tell nor a later read repeats it", () => {
    const lap = laptop();
    answer(lap, MAC_B, { items: [job("j", MAC_C)] });
    expect(notices(lap.ok({ type: "peer-told", peer: MAC_B, id: "j", text: "exit 0" }))).toEqual(["mac-b: j: exit 0"]);
    expect(notices(lap.ok({ type: "peer-told", peer: MAC_B, id: "j", text: "exit 0" }))).toEqual([]);
    // A read from before it ended, then one after: nothing more.
    expect(notices(answer(lap, MAC_B, { items: [job("j", MAC_C)] }))).toEqual([]);
    expect(notices(answer(lap, MAC_B, { items: [job("j", MAC_C, "done", "exit 0")] }))).toEqual([]);
  });

  test("a job that ran and ended between two reads is still told", () => {
    const lap = laptop();
    answer(lap, MAC_B);
    expect(notices(answer(lap, MAC_B, { items: [job("quick", MAC_C, "done", "exit 0")] }))).toEqual(["mac-b: quick done: exit 0"]);
    expect(notices(answer(lap, MAC_B, { items: [job("bare", MAC_C, "cancelled")] }))).toEqual(["mac-b: bare cancelled"]);
  });
});

test("this Mac's minutes cut off are kept like sleeps: only those that can still matter", () => {
  const lap = laptop();
  for (let i = 0; i < 12; i++) {
    turn(lap, M, false);
    turn(lap, 5 * S);
    answer(lap, MAC_B);
  }
  expect(lap.m.facts.cutOff!.length).toBeLessThanOrEqual(8);
  expect(lap.m.facts.cutOff!.every((c) => c.ms >= 0)).toBe(true);
});

describe("a Mac that is talking to this one is there", () => {
  test("its signed messages keep it Ready, never Offline or Waiting for login, though this Mac's reads of it go unanswered", () => {
    const lap = laptop();
    answer(lap, MAC_B, {});
    // Four minutes of reads unanswered, but mac-b sends this Mac a message every 30 s.
    for (let i = 0; i < 8; i++) {
      turn(lap, 30 * S);
      lap.ok({ type: "peer-heard", peer: MAC_B });
      expect(reach(lap.m.machines[MAC_B]!, lap.m.facts, lap.now)).toBe("fresh");
    }
    expect(view(lap.m, lap.now).peers[0]!.headline!.word).not.toMatch(/Offline|Waiting for login/);
  });
  test("once it stops talking, it goes quiet as before: Offline after 3 min", () => {
    const lap = laptop();
    answer(lap, MAC_B, {});
    lap.at(30 * S).ok({ type: "peer-heard", peer: MAC_B });
    for (let i = 0; i < 20; i++) {
      lap.at(15 * S).ok({ type: "facts", facts: { network: { selfOnline: true, peers: {} } } });
      lap.tick();
    }
    expect(reach(lap.m.machines[MAC_B]!, lap.m.facts, lap.now)).toBe("offline");
  });
});
