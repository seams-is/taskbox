// The failure walks, end to end: the box's engine and a peer's engine side by side, the
// peer reading the box's status as it would over the tailnet. Then the headlines the combined states give.
import { describe, expect, test } from "bun:test";
import { headline, status, view, WORDS, type Model } from "../src/engine/index.ts";
import { ALL_OFFERS, Box, BOX, H, installed, KEY_B, M, MAC_B, MAC_C, MANY, paired, relay, S } from "./engine-kit.ts";

const BOX_KEY = "key-box-1";
// the-box and mac-b, paired both ways, clocks together; mac-c paired with mac-b only.
function pair2() {
  const box = paired(installed(ALL_OFFERS, MANY));
  const b = paired(installed({ vm: false, host: false, github: false, noSecrets: false, ask: false }, undefined, MAC_B), [[BOX, BOX_KEY]]);
  const tick = (dt: number) => {
    box.at(dt).ok({ type: "tick" });
    b.at(dt).ok({ type: "tick" });
  };
  relay(box, b, BOX_KEY);
  return { box, b, tick };
}
// mac-b answers the box, as the box reads it every 15 s.
const answerBack = (box: Box, b: Box) => relay(b, box, KEY_B);
const word = (m: Model, now: number, peer?: string) => {
  const v = view(m, now);
  return peer ? v.peers.find((p) => p.name === peer)?.headline : v.self;
};

describe("failure walks", () => {
  test("agent crash: launchd restarts it, recovery fails the lost work as interrupted, and a restart loop is a bug", () => {
    const { box, b } = pair2();
    box.submit({ id: "j" }, box.from(MAC_B));
    box.ok({ type: "item-up", id: "j" });
    const r = box.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(box.item("j")).toMatchObject({ state: "failed", reason: "interrupted" });
    expect(r.effects).toContainEqual({ do: "tell", mac: MAC_B, id: "j", text: "interrupted" });
    expect(r.effects).toContainEqual({ do: "delete-stale-runners" });
    relay(box, b, BOX_KEY);
    expect(view(b.m, b.now).alarms).toEqual([]);
    box.ok({ type: "facts", facts: { restarts: { count: 3, since: box.now - H } } });
    relay(box, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Needs you", action: "Report a bug" });
    expect(view(box.m, box.now).alarms.map((a) => a.kind)).toEqual(["failing"]);
    // Nothing new starts while taskbox is failing.
    box.submit({ id: "k" });
    expect(box.item("k").state).toBe("waiting");
  });

  test("a FileVault box that goes quiet may be at its unlock screen: peers say to unlock it; one that didn't announce it shows plain Offline", () => {
    const { box, b, tick } = pair2();
    relay(box, b, BOX_KEY);
    expect(b.m.peers[BOX]!.read!.status).not.toHaveProperty("fileVault");
    box.ok({ type: "facts", facts: { fileVault: true } });
    relay(box, b, BOX_KEY);
    expect(b.m.peers[BOX]!.read!.status.fileVault).toBe(true);
    tick(41 * S);
    tick(3 * M);
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Offline", detail: "may be waiting for its disk to be unlocked: unlock the-box at its screen or through Screen Sharing" });
    b.ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [BOX]: true } } } });
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Waiting for login", detail: "unlock the-box, then log in as builder there", more: "taskbox isn't running there. It runs while its account is logged in (switched away with Fast User Switching is fine). After a restart, or a crash of the Mac's login session, a FileVault Mac waits at its unlock screen until someone unlocks it: unlock the-box at its screen or through Screen Sharing" });
    const other = pair2();
    other.box.ok({ type: "facts", facts: { fileVault: false } });
    relay(other.box, other.b, BOX_KEY);
    other.tick(41 * S);
    other.tick(3 * M);
    expect(word(other.b.m, other.b.now, BOX)).toMatchObject({ word: "Offline", detail: "off, asleep or off the network: check the-box is on and signed in to Tailscale" });
  });

  test("Waiting for login is one short line that says which account to log in as; the whole reason is kept beside it", () => {
    const { box, b, tick } = pair2();
    relay(box, b, BOX_KEY);
    tick(41 * S);
    tick(3 * M);
    b.ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [BOX]: true } } } });
    const h = word(b.m, b.now, BOX)!;
    expect(h).toMatchObject({ word: "Waiting for login", detail: "log in as builder on the-box", more: "taskbox isn't running on the-box. Log in there to start it. It keeps running while its account is switched away with Fast User Switching. A restart, or a crash of the Mac's login session, needs a login", since: expect.any(Number) });
    expect(h.detail.length).toBeLessThan(40);
  });

  test("an installed update: the old process says it restarts when free, and offers no installer to run again", () => {
    const box = installed();
    box.ok({ type: "facts", facts: { failing: ["softnet"] } });
    expect(view(box.m, box.now).needsYou.map((n) => n.action)).toContain("Open installer");
    // The app here was replaced: this process restarts once no work runs.
    box.ok({ type: "facts", facts: { failing: ["softnet"], restarting: true } });
    const v = view(box.m, box.now);
    expect(v.needsYou).toEqual([]);
    expect(v.offered.filter((o) => o.state === "waiting-for-setup")).toEqual(expect.arrayContaining([expect.objectContaining({ detail: "installed: taskbox restarts when no work runs", action: "", needsYou: false })]));
  });

  test("GitHub jobs are optional per Mac: one not offered raises nothing, however unconnected GitHub is", () => {
    const box = installed({ vm: true, host: false, github: false, noSecrets: false, ask: false });
    box.ok({ type: "requirement", need: "github", state: "waiting-on-you" });
    const v = view(box.m, box.now);
    expect(v.offered.map((o) => o.type)).toEqual(["vm"]);
    expect(v.needsYou).toEqual([]);
    expect(v.self.word).toBe("Ready");
  });

  test("power cut: Stale, Offline with lost contact, Waiting for login, then the work shows interrupted", () => {
    const { box, b } = pair2();
    box.ok({ type: "facts", facts: { sleeps: true } });
    box.submit({ id: "j" }, box.from(MAC_B));
    box.ok({ type: "item-up", id: "j" });
    relay(box, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)?.word).toBe("Running");
    b.at(41 * S).ok({ type: "tick" }); // the box is down: no answers, and no turns of its own
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Running", grey: true, asOf: b.now - 41 * S });
    b.at(3 * M).ok({ type: "tick" });
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Offline", detail: "asleep, or off (sleep is on): wake the-box, or turn its sleep off in System Settings" });
    expect(view(b.m, b.now).alarms).toContainEqual(expect.objectContaining({ kind: "lost-contact", peer: BOX, text: expect.stringContaining("running j:") }));
    // It boots to the login window: its Tailscale is up, taskbox isn't.
    b.ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [BOX]: true } } } });
    expect(word(b.m, b.now, BOX)?.word).toBe("Waiting for login");
    box.at(3 * M + 41 * S).ok({ type: "agent-started", version: "4.0.0", alive: [] });
    relay(box, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)?.word).toBe("Ready");
    expect(view(b.m, b.now).alarms).toEqual([]);
    expect(box.item("j").reason).toBe("interrupted");
  });

  test("the box sleeps mid-job: its peer says asleep; on waking nothing has timed out, its peer shows Stale not lost, and the work runs on", () => {
    const { box, b } = pair2();
    box.ok({ type: "facts", facts: { sleeps: true, beat: { until: box.now + M } } });
    box.submit({ id: "j" }, box.from(MAC_B));
    box.ok({ type: "item-up", id: "j" });
    box.serve({ id: "web", forMs: 6 * H });
    box.ok({ type: "service-live", id: "web", url: "https://quiet-river-1234.trycloudflare.com" });
    answerBack(box, b);
    relay(box, b, BOX_KEY);
    // Two hours asleep: the box's clock jumps and it hears nothing; mac-b sees it go quiet.
    b.ok({ type: "facts", facts: { network: { selfOnline: true, peers: { [BOX]: false } } } });
    b.at(2 * H).ok({ type: "tick" });
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Offline", detail: expect.stringContaining("asleep") });
    const read = box.now;
    box.at(2 * H);
    const r = box.ok({ type: "woke", slept: 2 * H });
    expect(r.fired).toEqual(expect.arrayContaining(["W.woke(j)", "SV.woke(web)", "B.woke"]));
    expect(box.item("j").state).toBe("running");
    expect(box.service("web").state).toBe("live");
    // Its own word is still its own (no "taskbox stopped moving"), and mac-b's old read shows Stale with its age.
    expect(word(box.m, box.now)?.word).toBe("Running");
    expect(word(box.m, box.now, MAC_B)).toMatchObject({ grey: true, asOf: read });
    expect(view(box.m, box.now).alarms).toEqual([]);
    // Both answer again within the turn: everything is as it was before the sleep.
    box.ok({ type: "item-beat", id: "j", until: box.now + 3 * M });
    box.ok({ type: "service-check", id: "web", ok: true });
    answerBack(box, b);
    relay(box, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)?.word).toBe("Running");
    expect(word(box.m, box.now, MAC_B)?.grey).toBeUndefined();
    expect(view(b.m, b.now).alarms).toEqual([]);
  });

  test("network split: each side carries on; the same job placed elsewhere warns it may run twice; the box's result comes back when the split heals", () => {
    const { box, b, tick } = pair2();
    const c = paired(installed(ALL_OFFERS, MANY, MAC_C), [[MAC_B, KEY_B]]);
    paired(b, [[MAC_C, "key-c-1"]]);
    box.submit({ id: "j" }, box.from(MAC_B));
    box.ok({ type: "item-up", id: "j" });
    box.ok({ type: "item-beat", id: "j", until: box.now + H });
    relay(box, b, BOX_KEY);
    tick(4 * M);
    expect(box.item("j").state).toBe("running"); // the box holds it and keeps running it
    expect(view(b.m, b.now).alarms).toContainEqual(expect.objectContaining({ kind: "lost-contact", peer: BOX, text: expect.stringContaining("running j:") }));
    c.submit({ id: "j" }, c.from(MAC_B));
    relay(c, b, "key-c-1");
    expect(view(b.m, b.now).alarms).toContainEqual(expect.objectContaining({ kind: "may-run-twice", id: "j", text: expect.stringMatching(/may run twice\. Cancel it on one: taskbox job cancel j MAC$/) }));
    // Meanwhile the box finishes it. The split heals; a cancel sent now is told it came too late.
    box.ok({ type: "item-finished", id: "j", result: "exit 0" });
    box.ok({ type: "cleaned-up", id: "j" });
    relay(box, b, BOX_KEY);
    expect(b.m.peers[BOX]?.read?.status.items).toContainEqual(expect.objectContaining({ id: "j", state: "done" }));
    const late = box.no({ type: "cancel", by: box.from(MAC_B), id: "j" }, /j is done \(exit 0\)/);
    expect(late.refused?.bug).toBe(false);
  });

  test("full disk: VM jobs waits for space (the Mac's headline unchanged), Needs you at the hard floor with the newest work ended, then work resumes", () => {
    const { box, b } = pair2();
    box.submit({ id: "old" });
    box.ok({ type: "item-up", id: "old" });
    box.at(S).submit({ id: "new" });
    box.ok({ type: "item-up", id: "new" });
    box.ok({ type: "facts", facts: { failing: ["disk"] } });
    box.submit({ id: "next" });
    expect(box.item("next").state).toBe("waiting");
    relay(box, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)?.word).toBe("Running");
    box.ok({ type: "facts", facts: { failing: ["disk-hard"] } });
    relay(box, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Needs you", detail: "the disk is nearly full: the newest work is ended", action: "Free space" });
    expect(box.item("new").ending).toEqual({ to: "failed", reason: "disk" });
    expect(box.item("old").state).toBe("running");
    box.ok({ type: "cleaned-up", id: "new" });
    box.ok({ type: "facts", facts: { failing: [] } });
    expect(box.item("next").state).toBe("starting");
    expect(word(box.m, box.now)?.word).toBe("Running");
  });

  test("VM leak: leaked VMs are swept each turn and counted until gone; one that won't stop needs a person", () => {
    const { box } = pair2();
    const leaked = [1, 2].map((n) => ({ name: `tb-gone-${n}`, os: "macos" as const, taskbox: true, memoryGB: 8 }));
    const r = box.ok({ type: "facts", facts: { vms: leaked } });
    expect(r.effects).toEqual(leaked.map((v) => ({ do: "stop-vm", vm: v.name, why: "leak: no item owns it" })));
    box.submit({ id: "mac", kind: "macos" });
    expect(box.item("mac").state).toBe("waiting");
    expect(word(box.m, box.now)).toMatchObject({ word: "Running", detail: "2 VMs outside taskbox; macOS full" });
    box.ok({ type: "facts", facts: { failing: ["clock"] } });
    expect(word(box.m, box.now)).toMatchObject({ word: "Needs you", action: "Open Date & Time" });
    box.ok({ type: "facts", facts: { failing: [], vms: [] } });
    expect(box.item("mac").state).toBe("starting");
  });

  test("two Macs deciding at once: pause wins, the first approval wins, ids are idempotent", () => {
    const box = paired(installed({ ...ALL_OFFERS, ask: true }, MANY), [[MAC_B, KEY_B], [MAC_C, "key-c-1"]]);
    box.ok({ type: "pause", by: box.from(MAC_B) });
    const seenByB = box.m.admission.generation;
    box.ok({ type: "pause-now", by: box.from(MAC_C) });
    box.no({ type: "resume", by: box.from(MAC_B), generation: seenByB }, /paused again by mac-c/);
    box.ok({ type: "resume", by: box.from(MAC_C), generation: box.m.admission.generation });
    box.submit({ id: "h", kind: "host" }, box.from(MAC_B));
    box.ok({ type: "approve", by: box.me(), id: "h" });
    box.no({ type: "approve", by: box.me(), id: "h" }, /already approved by the-box/);
    box.submit({ id: "late", rank: 1 }, box.from(MAC_C));
    // A lost reply: mac-b sends the same id again and gets the same item back.
    box.submit({ id: "r" }, box.from(MAC_B));
    expect(box.submit({ id: "r" }, box.from(MAC_B)).fired).toEqual(["W2.x(r)"]);
    expect(Object.keys(box.m.items).filter((i) => i === "r")).toHaveLength(1);
  });

  test("Ask first: the job asks at the box only, never in the sending Mac's Needs you", () => {
    const { box, b } = pair2();
    box.ok({ type: "set-offers", by: box.me(), offers: { ...ALL_OFFERS, ask: true } });
    box.submit({ id: "h", kind: "host" }, box.from(MAC_B));
    relay(box, b, BOX_KEY);
    expect(view(box.m, box.now).needsYou).toContainEqual(expect.objectContaining({ mac: BOX, id: "h", action: "Approve or Deny" }));
    expect(b.m.peers[BOX]?.read?.status.items).toContainEqual(expect.objectContaining({ id: "h", state: "asking" }));
    expect(view(b.m, b.now).needsYou.filter((n) => n.id === "h")).toEqual([]);
  });

  test("two Macs placing work at once: the box orders it by class, then age", () => {
    const box = paired(installed(ALL_OFFERS, { macos: 2, linux: 1, host: 1 }), [[MAC_B, KEY_B], [MAC_C, "key-c-1"]]);
    box.ok({ type: "pause", by: box.me() });
    box.submit({ id: "c-jobs" }, box.from(MAC_C));
    box.at(S).submit({ id: "b-merge", rank: 0, className: "merge" }, box.from(MAC_B));
    const r = box.ok({ type: "resume", by: box.me(), generation: box.m.admission.generation });
    expect(r.fired).toEqual(["A4", "W6(b-merge)"]);
  });

  test("the account renamed, demoted or removed", () => {
    const { box, b, tick } = pair2();
    box.ok({ type: "account-read", account: { uid: 501, guid: "11111111-2222-3333-4444-555555555555", name: "newname" } });
    relay(box, b, BOX_KEY);
    expect(b.m.peers[BOX]?.read?.status.account).toBe("newname");
    // Demoted to standard: nothing changes, and work still runs.
    box.submit({ id: "j" }, box.from(MAC_B));
    expect(box.item("j").state).toBe("starting");
    box.ok({ type: "item-up", id: "j" });
    relay(box, b, BOX_KEY);
    // Removed: the agent goes with it. Peers see Offline and lost contact, never a rerun.
    tick(4 * M);
    expect(word(b.m, b.now, BOX)?.word).toBe("Offline");
    expect(view(b.m, b.now).alarms).toContainEqual(expect.objectContaining({ kind: "lost-contact", peer: BOX, text: expect.stringContaining("running j:") }));
    const next = new Box({ ...structuredClone(box.m), self: { name: BOX, uid: 502 } });
    next.now = box.now;
    next.no({ type: "agent-started", version: "4.0.0", alive: [] }, /runs as newname/);
    next.ok({ type: "set-up-again", by: next.me(), account: { uid: 502, guid: "g-502", name: "other" }, boundAccountGone: true });
    expect(next.item("j")).toMatchObject({ state: "failed", reason: "interrupted: the account taskbox runs as was removed" });
    relay(next, b, BOX_KEY);
    expect(word(b.m, b.now, BOX)?.word).toBe("Setting up");
    expect(view(b.m, b.now).alarms).toEqual([]);
  });
});

describe("headlines of the combined states (section 6)", () => {
  test("the nine words, with their detail and one action", () => {
    const box = paired(installed(ALL_OFFERS, MANY));
    const self = () => view(box.m, box.now).self;
    expect(self()).toEqual({ word: "Ready", detail: "waiting for work" });
    box.submit({ id: "a" });
    box.submit({ id: "ws", shape: "workspace" });
    expect(self()).toEqual({ word: "Running", detail: "2 jobs" });
    box.ok({ type: "pause", by: box.from(MAC_B) });
    expect(self()).toMatchObject({ word: "Paused", detail: "by mac-b; 2 finishing" });
    box.ok({ type: "pause-now", by: box.me() });
    for (const id of ["a", "ws"]) box.ok({ type: "cleaned-up", id });
    expect(self()).toMatchObject({ word: "Paused", detail: "by the-box", action: "Resume" });
    box.ok({ type: "facts", facts: { failing: ["clock"] } });
    expect(self()).toMatchObject({ word: "Needs you", detail: "a clock is off by more than 5 min: on the Mac whose clock is wrong, open System Settings, General, Date & Time, and turn on Set time and date automatically", action: "Open Date & Time" });
    box.ok({ type: "facts", facts: { failing: ["memory"] } });
    expect(self().word).toBe("Paused"); // memory pressure is a reason, not Needs you
    box.ok({ type: "resume", by: box.me(), generation: box.m.admission.generation });
    box.ok({ type: "facts", facts: { failing: [] } });
    // A paired Mac on v4.0.0-rc.5 or earlier, mid-way through its own updater's swap.
    expect(headline({ ...status(box.m, box.now), install: "updating", updateTo: "4.1.0" })).toEqual({ word: "Updating", detail: "to v4.1.0" });
    const r = paired(installed());
    r.ok({ type: "remove", by: r.me() });
    expect(view(r.m, r.now).self.word).toBe("Removing");
    const s = new Box();
    s.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    s.ok({ type: "setup-step", step: "offers", state: "done" });
    s.ok({ type: "setup-step", step: "account", state: "waiting-on-you", detail: "confirm the account" });
    expect(view(s.m, s.now).self).toEqual({ word: "Setting up", detail: "step 2 of 7: waiting for confirm the account" });
    expect(view(s.m, s.now).needsYou).toEqual([{ mac: BOX, text: "confirm the account", action: "account" }]);
  });

  test("whole-Mac work holds the box: Running, others waiting", () => {
    const box = installed(ALL_OFFERS, MANY);
    box.submit({ id: "w", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 32 });
    box.submit({ id: "j" });
    expect(box.item("j").state).toBe("waiting");
    expect(view(box.m, box.now).self.word).toBe("Running");
  });

  test("a peer's offers, read-only from its status: each in its state, No secrets, nothing from an older Mac", () => {
    const { box, b } = pair2();
    const offers = () => view(b.m, b.now).peers.find((p) => p.name === BOX)?.offers;
    expect(offers()).toBe("Offers: VM jobs, Host jobs, GitHub jobs");
    box.ok({ type: "set-offers", by: box.me(), offers: { ...ALL_OFFERS, host: false, noSecrets: true } });
    box.ok({ type: "requirement", need: "github", state: "waiting-on-you" });
    relay(box, b, BOX_KEY);
    expect(offers()).toBe("Offers: VM jobs, GitHub jobs (Waiting for setup); No secrets");
    // Paused shows once, in the Mac's word, not after each offer.
    box.ok({ type: "pause", by: box.me() });
    relay(box, b, BOX_KEY);
    expect(offers()).toBe("Offers: VM jobs, GitHub jobs; No secrets");
    box.ok({ type: "set-offers", by: box.me(), offers: { vm: false, host: false, github: false, noSecrets: false, ask: false } });
    relay(box, b, BOX_KEY);
    expect(offers()).toBe("Offers no work");
    // An older Mac says nothing of its offers; a garbled entry is left out.
    const { offered: _, noSecrets: __, ...old } = b.m.peers[BOX]!.read!.status;
    b.ok({ type: "peer-answered", peer: BOX, key: BOX_KEY, protocol: 1, status: old });
    expect(offers()).toBeUndefined();
    b.ok({ type: "peer-answered", peer: BOX, key: BOX_KEY, protocol: 1, status: { ...old, offered: [{ type: "vm", state: "active" }, { type: "rm -rf", state: "active" } as never, null as never] } });
    expect(offers()).toBe("Offers: VM jobs");
    // A Mac whose key changed is trusted for nothing: no offers shown.
    b.ok({ type: "peer-answered", peer: BOX, key: "a-new-key", protocol: 1, status: b.m.peers[BOX]!.read!.status });
    expect(offers()).toBeUndefined();
  });

  test("a peer: key changed, version mismatch and this Mac offline", () => {
    const { b } = pair2();
    b.ok({ type: "peer-answered", peer: BOX, key: BOX_KEY, protocol: 5, status: b.m.peers[BOX]!.read!.status });
    expect(word(b.m, b.now, BOX)).toEqual({ word: "Needs you", detail: "the-box runs a newer version of taskbox than this Mac: check for updates on this Mac (taskbox update)", action: "Update", here: true });
    // That Update is this Mac's: it is asked here, not as steps to take on the-box.
    expect(view(b.m, b.now).needsYou).toEqual([{ mac: MAC_B, text: "the-box runs a newer version of taskbox than this Mac: check for updates on this Mac (taskbox update)", action: "Update" }]);
    b.ok({ type: "peer-answered", peer: BOX, key: BOX_KEY, protocol: -1, status: b.m.peers[BOX]!.read!.status });
    expect(word(b.m, b.now, BOX)).toEqual({ word: "Needs you", detail: "the-box runs an older version of taskbox than this Mac: check for updates on it (taskbox update the-box)", action: "Update" });
    b.ok({ type: "facts", facts: { network: { selfOnline: false, peers: {} } } });
    b.at(10 * M);
    const v = view(b.m, b.now);
    expect(v.banner).toBe("This Mac is offline: sign in to Tailscale");
    expect(v.peers[0]?.reach).toBe("stale");
    b.ok({ type: "facts", facts: { network: { selfOnline: true, peers: {} } } });
    b.ok({ type: "peer-answered", peer: BOX, key: "a-new-key", protocol: 1, status: b.m.peers[BOX]!.read!.status });
    expect(word(b.m, b.now, BOX)).toMatchObject({ word: "Needs you", detail: "the-box has a new key", action: "Pair again" });
    expect(view(b.m, b.now).alarms.map((a) => a.kind)).toContain("key-changed");
    for (const p of view(b.m, b.now).peers) expect(WORDS).toContain(p.headline!.word);
  });
});
