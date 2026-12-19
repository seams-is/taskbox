// The invariants: each check catches a model that breaks it, and each attempt to break it through events is
// refused. A row that slipped past its guard is caught at runtime too: the step is refused as a bug.
import { describe, expect, test } from "bun:test";
import { checkInvariants, checkTables, type Event, FILES_KEPT_MS, INVARIANTS, KEPT_MAX, KEPT_MS, type Model, ROWS, type Row, step, view } from "../src/engine/index.ts";
import { ALL_OFFERS, BOX, BOX_NAME, Box, H, KEY_B, KEY_BOX, KEY_C, M, MAC_B, MAC_C, NAME_B, S, answer, installed, paired, NAME_C } from "./engine-kit.ts";

const tick: Event = { type: "tick" };
const broken = (prev: Model, next: Model, event: Event = tick, effects: { do: string; id?: string }[] = []) =>
  checkInvariants(next, { prev, now: 0, event, effects: effects as never }).map((b) => b.n);
const mutate = (m: Model, f: (x: Model) => void) => {
  const x = structuredClone(m);
  f(x);
  return x;
};
const waiting = (b: Box, id: string, extra = {}) => mutate(b.m, (x) => (x.items[id] = { id, kind: "linux", shape: "job", memoryGB: 1, state: "waiting", from: BOX, queuedAt: 0, since: 0, ran: false, ...extra }));

// 5 (updating waits for work) and 13 (always an app that starts) went with taskbox's own updater: Sparkle updates
// the app, and the agent restarts on it once no work runs.
test("numbered as the spec numbers them: the 14 less the updater's two, then the services', privacy, sleep, setup and connect", () => {
  expect(INVARIANTS.map((i) => i.n)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
});

describe("1. One writer per fact", () => {
  test("a stored computed state, this Mac as its own peer, or a machine whose id isn't its key's is caught", () => {
    const b = installed();
    expect(broken(b.m, { ...b.m, capacity: "full" } as Model)).toEqual([1]);
    expect(broken(b.m, mutate(b.m, (x) => (x.machines[BOX] = { id: BOX, name: BOX_NAME, via: "paired", state: "ready", key: KEY_BOX, watchingSince: 0 })))).toEqual([1]);
    expect(broken(b.m, mutate(b.m, (x) => (x.machines[MAC_B] = { id: MAC_B, name: NAME_B, via: "paired", state: "ready", key: KEY_C, watchingSince: 0 })))).toEqual([1]);
  });
  test("a peer's answer never writes this box's items, and a Mac can't pair with itself", () => {
    const b = paired(installed());
    answer(b, MAC_B, { items: [{ id: "theirs", state: "running", from: MAC_B, kind: "linux" }] });
    expect(b.m.items).toEqual({});
    b.no({ type: "pair", by: b.me(), peer: BOX, name: BOX_NAME, code: "1", key: KEY_BOX }, /itself/);
  });
});

describe("2. An item runs at most once", () => {
  test("a final item that changes, or one that ran and would start again, is caught", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    b.ok({ type: "item-finished", id: "j", result: "exit 0" });
    b.ok({ type: "cleaned-up", id: "j" });
    expect(broken(b.m, mutate(b.m, (x) => (x.items.j!.state = "waiting")))).toEqual([2]);
    expect(broken(b.m, mutate(b.m, (x) => delete x.items.j), tick, [{ do: "remove-folder", id: "j" }])).toEqual([2]);
  });
  test("an item or service vanishes only finished, past its 30 days or among the oldest past the 5,000 kept", () => {
    const b = installed();
    b.submit({ id: "w", kind: "macos", memoryGB: 100 });
    b.serve({ id: "web" });
    const gone = (f: (x: Model) => void, now: number) => checkInvariants(mutate(b.m, f), { prev: b.m, now, event: tick, effects: [{ do: "remove-folder", id: "w" }, { do: "remove-folder", id: "web" }] }).map((x) => x.n);
    expect(gone((x) => delete x.items.w, b.now + KEPT_MS + 1)).toContain(2);
    expect(gone((x) => delete x.services.web, b.now + KEPT_MS + 1)).toContain(2);
    const many = mutate(b.m, (x) => {
      x.items = {};
      for (let i = 0; i <= KEPT_MAX; i++) x.items[`j${i}`] = { id: `j${i}`, kind: "linux", shape: "job", memoryGB: 1, state: "done", from: BOX, queuedAt: 0, since: b.now + i, ran: true };
    });
    const drop = (id: string) => checkInvariants(mutate(many, (x) => delete x.items[id]), { prev: many, now: b.now + KEPT_MAX, event: tick, effects: [{ do: "remove-folder", id }] }).map((x) => x.n);
    expect(drop("j0")).toEqual([]);
    expect(drop("j1")).toEqual([2]);
  });
  test("resubmitting, re-upping or handing a warm VM a used id changes nothing", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    b.ok({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(b.item("j")).toMatchObject({ state: "failed", reason: "interrupted" });
    expect(b.submit({ id: "j" }).fired).toEqual(["W2.x(j)"]);
    b.no({ type: "item-up", id: "j" });
    b.ok({ type: "requirement", need: "github", state: "done" }); // proved again after the start
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    // The runner's VM is stopped instead: the item keeps its one writer.
    expect(b.ok({ type: "warm-took-job", vm: "warm-1", item: { id: "j", kind: "linux", shape: "job", memoryGB: 0 } }).fired).toEqual(["W16.x(j)"]);
    expect(b.item("j").state).toBe("failed");
  });
});

describe("3. A paused Mac admits nothing new", () => {
  test("a start while paused is caught", () => {
    const b = installed();
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "j" });
    expect(broken(b.m, mutate(b.m, (x) => (x.items.j!.state = "starting")))).toContain(3);
  });
  test("while paused nothing starts, no warm VM starts, and GitHub's job on a warm VM is stopped", () => {
    const b = installed();
    b.ok({ type: "warm-wanted", vm: "warm-1", kind: "linux", memoryGB: 8 });
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "j" });
    b.tick(H);
    expect(b.item("j").state).toBe("waiting");
    b.no({ type: "warm-wanted", vm: "warm-2", kind: "linux", memoryGB: 8 }, /paused/);
    expect(b.ok({ type: "warm-took-job", vm: "warm-1", item: { id: "g", kind: "linux", shape: "job", memoryGB: 0 } }).fired).toEqual(["W16.x(g)"]);
    // Host jobs from a paired Mac is placed while paused; it then waits.
    paired(b);
    b.submit({ id: "h", kind: "host" }, b.from(MAC_B));
    expect(b.item("h").state).toBe("waiting");
  });
});

describe("4. Only Installed admits", () => {
  test("items while setting up, or anything but Ending while removing, is caught", () => {
    const b = new Box();
    b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    expect(broken(b.m, waiting(b, "x"))).toContain(4);
    const r = installed();
    r.ok({ type: "remove", by: r.me() });
    expect(broken(r.m, waiting(r, "x"))).toContain(4);
  });
  test("no work accepted before setup ends", () => {
    const s = new Box();
    s.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
    s.no({ type: "submit", by: s.me(), item: { id: "j", kind: "linux", shape: "job", memoryGB: 1 } }, /isn't set up/);
  });
});

describe("6. Capacity is never exceeded", () => {
  test("three macOS VMs, whole-Mac work beside other work, or a start past the room is caught", () => {
    const b = installed(ALL_OFFERS, { macos: 3, linux: 8, host: 8 });
    let m = b.m;
    for (const id of ["a", "b", "c"]) m = mutate(m, (x) => (x.items[id] = { id, kind: "macos", shape: "job", memoryGB: 1, state: "running", from: BOX, queuedAt: 0, since: 0, ran: true, lease: 1 }));
    expect(broken(b.m, m)).toContain(6);
    const w = mutate(b.m, (x) => {
      x.items.w = { id: "w", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 1, state: "running", from: BOX, queuedAt: 0, since: 0, ran: true, lease: 1 };
      x.items.l = { id: "l", kind: "linux", shape: "job", memoryGB: 1, state: "running", from: BOX, queuedAt: 0, since: 0, ran: true, lease: 1 };
    });
    expect(broken(b.m, w)).toContain(6);
    const big = mutate(b.m, (x) => (x.items.x = { id: "x", kind: "linux", shape: "job", memoryGB: 61, state: "starting", from: BOX, queuedAt: 0, since: 0, ran: false, lease: 1 }));
    expect(broken(b.m, big)).toEqual([6]);
  });
  test("a third macOS job, work beside whole-Mac work, and work past the memory all wait", () => {
    const b = paired(installed(ALL_OFFERS, { macos: 2, linux: 8, host: 8 }));
    for (const id of ["m1", "m2", "m3"]) b.submit({ id, kind: "macos", memoryGB: 8 });
    expect(b.item("m3").state).toBe("waiting");
    b.submit({ id: "huge", memoryGB: 45 });
    expect(b.item("huge").state).toBe("waiting");
    b.submit({ id: "whole", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 8 });
    expect(b.item("whole").state).toBe("waiting");
    // The person's own VMs count too, and are never touched.
    b.ok({ type: "facts", facts: { vms: [{ name: "own", os: "macos", taskbox: false, memoryGB: 4 }] } });
    for (const id of ["m1", "m2"]) {
      b.ok({ type: "item-start-failed", id, reason: "vm" });
      b.ok({ type: "cleaned-up", id });
    }
    expect(b.item("m3").state).toBe("starting");
    expect(b.item("whole").state).toBe("waiting");
  });
});

describe("7. Silence is never success", () => {
  test("open work with no lease, or Done without running to its end, is caught", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    expect(broken(b.m, mutate(b.m, (x) => delete x.items.j!.lease))).toEqual([7]);
    expect(broken(b.m, mutate(b.m, (x) => (x.items.j!.state = "done")))).toEqual([7]);
  });
  test("lost work that stays Running or heads for Done is caught; a lost item fails at once", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    const lost = { type: "item-lost", id: "j", reason: "vm" } as const;
    expect(broken(b.m, b.m, lost)).toEqual([7]);
    expect(broken(b.m, mutate(b.m, (x) => Object.assign(x.items.j!, { state: "ending", ending: { to: "done", reason: "lost: vm" } })))).toEqual([7]);
    b.ok(lost);
    expect(b.item("j").ending).toEqual({ to: "failed", reason: "lost: vm" });
    b.ok({ type: "cleaned-up", id: "j" });
    expect(b.item("j")).toMatchObject({ state: "failed", reason: "lost: vm" });
    expect(b.no(lost).refused?.from).toBe("item j failed");
  });
  test("work that goes silent fails timed-out; a lost box's work shows lost contact, never Done", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    b.tick(4 * M);
    expect(b.item("j").ending).toEqual({ to: "failed", reason: "timed-out" });
    b.tick(16 * M);
    expect(b.item("j").state).toBe("failed");
    const o = paired(installed(ALL_OFFERS, undefined, NAME_C), [[NAME_B, KEY_B]]);
    answer(o, MAC_B, { items: [{ id: "k", state: "running", from: MAC_C, kind: "linux" }] });
    o.at(3 * M);
    const v = view(o.m, o.now);
    expect(v.alarms).toContainEqual(expect.objectContaining({ kind: "lost-contact", peer: NAME_B, text: expect.stringContaining("running k:") }));
  });
});

describe("8. No state needs the terminal or an admin command to leave", () => {
  test("every stored state is left by an action or by itself, and a table that loses a way out is caught", () => {
    expect(checkTables()).toEqual([]);
    const rows = ROWS as Row[];
    const at = rows.findIndex((r) => r.id === "A4");
    const [a4] = rows.splice(at, 1);
    try {
      expect(checkTables()).toEqual(["admission paused can't be left by an action or by itself"]);
    } finally {
      rows.splice(at, 0, a4!);
    }
  });
});

describe("9. Every change is signed", () => {
  test("a change from a Mac not paired with that key is caught", () => {
    const b = paired(installed());
    const next = mutate(b.m, (x) => (x.admission.state = "paused"));
    expect(broken(b.m, next, { type: "pause", by: { machine: MAC_C, key: "k", at: 0 } })).toEqual([9]);
    expect(broken(b.m, next, { type: "pause", by: { machine: MAC_B, key: "key-b-1", at: 0 } })).toEqual([]);
  });
  test("unpaired, forged and replayed requests change nothing", () => {
    const b = paired(installed());
    b.no({ type: "submit", by: b.from(MAC_C, "key-c-1"), item: { id: "j", kind: "linux", shape: "job", memoryGB: 1 } }, /isn't paired/);
    b.no({ type: "pause", by: b.from(MAC_B, "stolen") }, /doesn't trust/);
    b.no({ type: "pause", by: { ...b.from(MAC_B), at: b.now - H } }, /5 min/);
  });
});

describe("10. No secrets holds at both ends", () => {
  test("secret-carrying work accepted into a no-secrets Mac is caught; the box refuses it", () => {
    const b = installed({ ...ALL_OFFERS, noSecrets: true });
    expect(broken(b.m, waiting(b, "s", { secrets: true }))).toEqual([10]);
    b.no({ type: "submit", by: b.me(), item: { id: "s", kind: "linux", shape: "job", memoryGB: 1, secrets: true } }, /secrets/);
    b.submit({ id: "plain" });
    expect(b.item("plain").state).toBe("starting");
  });
});

describe("11. One account per Mac", () => {
  test("a change while running as another account is caught; such an engine takes nothing", () => {
    const b = installed();
    const other = { ...structuredClone(b.m), self: { id: "machine_" + "0".repeat(32), name: BOX, uid: 777 } };
    expect(broken(other, mutate(other, (x) => (x.admission.state = "paused")))).toEqual([11]);
    const r = step(other, { type: "submit", by: { machine: BOX, at: 0 }, item: { id: "j", kind: "linux", shape: "job", memoryGB: 1 } }, 0);
    expect(r.refused?.why).toMatch(/runs as builder/);
    expect(step(other, { type: "facts", facts: { ramGB: 1 } }, 0).refused).toBeDefined();
  });
});

describe("12. taskbox changes no macOS settings", () => {
  test("an effect outside taskbox's own list is caught", () => {
    const b = installed();
    expect(broken(b.m, b.m, tick, [{ do: "set-sleep" }])).toEqual([12]);
    expect(broken(b.m, b.m, tick, [{ do: "notify" }])).toEqual([]);
  });
});

describe("14. Every state is visible on every paired Mac", () => {
  test("each reach shows a word, and a stale read always shows its age", () => {
    const b = paired(installed());
    const seen = new Set<string>();
    for (const [dt, f] of [[0, () => answer(b)], [41 * S, () => {}], [3 * M, () => {}], [0, () => answer(b, MAC_B, {}, "key-b-1", 9)]] as const) {
      b.at(dt);
      f();
      const p = view(b.m, b.now).peers[0]!;
      seen.add(p.reach!);
      expect(p.headline).toBeDefined();
      if (p.reach === "stale") expect(p.headline!.asOf).toBeDefined();
      expect(broken(b.m, b.m)).toEqual([]);
    }
    expect(seen).toEqual(new Set(["fresh", "stale", "offline", "version-mismatch"]));
  });
});

describe("15 to 17. Services", () => {
  const URL = "https://quiet-river-1234.trycloudflare.com";
  const at = (b: Box, next: Model, event: Event = tick) => checkInvariants(next, { prev: b.m, now: b.now, event, effects: [] }).map((x) => x.n);
  const live = (b: Box, id = "web", spec = {}) => {
    b.serve({ id, ...spec });
    b.ok({ type: "service-live", id, url: URL });
  };

  test("15: a service open past its time, or set to live more than 24 h from now, is caught; extending can't get there", () => {
    const b = installed();
    live(b);
    expect(at(b, mutate(b.m, (x) => (x.services.web!.until = b.now)))).toEqual([15]);
    expect(at(b, mutate(b.m, (x) => (x.services.web!.until = b.now + 25 * H)))).toEqual([15]);
    expect(at(b, mutate(b.m, (x) => Object.assign(x.services.web!, { state: "closing", until: b.now, ending: { to: "closed", reason: "r" } })))).toEqual([]);
    b.no({ type: "extend", by: b.me(), id: "web", forMs: 24 * H }, /within 24 hours/);
  });

  test("16: a tokened service open on a no-secrets Mac is caught; the box refuses one, and turning no-secrets on closes it", () => {
    const b = installed();
    live(b, "named", { exit: "cloudflare-named", domain: "app.example.com", token: true });
    expect(at(b, mutate(b.m, (x) => (x.settings.offers.noSecrets = true)))).toEqual([16]);
    expect(at(b, mutate(b.m, (x) => (x.services.named!.noSecrets = true)))).toEqual([16]);
    b.ok({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, noSecrets: true } });
    expect(b.service("named").state).toBe("closing");
    b.no({ type: "serve", by: b.me(), service: { id: "n2", port: 80, memoryGB: 1, forMs: H, exit: "cloudflare-named", domain: "app.example.com", token: true } }, /secret/);
  });

  test("17: live with no URL, no check, or past its check's lease is caught; Live is reached only by a check", () => {
    const b = installed();
    b.serve({ id: "web" });
    expect(at(b, mutate(b.m, (x) => (x.services.web!.state = "live")))).toEqual([17]);
    b.ok({ type: "service-live", id: "web", url: URL });
    expect(at(b, mutate(b.m, (x) => delete x.services.web!.url))).toEqual([17]);
    expect(at(b, mutate(b.m, (x) => delete x.services.web!.checkedAt))).toEqual([17]);
    expect(at(b, mutate(b.m, (x) => (x.services.web!.lease = b.now - 1)))).toEqual([17]);
    b.at(2 * M);
    expect(at(b, b.m)).toEqual([]);
    b.tick(1);
    expect(b.service("web").state).toBe("closing");
  });

  test("17: many short sleeps in a row (dark wakes) never freeze the engine while a service is live", () => {
    const b = installed();
    b.serve({ id: "web", forMs: 6 * H });
    b.ok({ type: "service-live", id: "web", url: URL });
    for (let n = 0; n < 20; n++) {
      b.at(10 * M).ok({ type: "woke", slept: 10 * M });
      b.at(S).ok({ type: "tick" });
    }
    // Each still matters (20 s awake since the first), so each is kept; a sleep goes once 3 min awake follow it.
    expect(b.m.facts.slept!.length).toBe(20);
    expect(b.service("web").state).toBe("live");
    b.at(2 * M).ok({ type: "tick" });
    expect(b.service("web").state).toBe("closing");
    b.at(M);
    b.at(M).ok({ type: "woke", slept: M });
    expect(b.m.facts.slept).toEqual([{ at: b.now, ms: M }]);
  });

  test("the others hold for services too: a lease, one end, no start while paused, capacity, and nothing open once removed", () => {
    const b = installed(ALL_OFFERS, { macos: 2, linux: 1, host: 8 });
    live(b);
    expect(at(b, mutate(b.m, (x) => delete x.services.web!.lease))).toEqual([7, 17]);
    const lost = { type: "service-lost", id: "web", reason: "vm" } as const;
    expect(at(b, mutate(b.m, (x) => Object.assign(x.services.web!, { state: "closing", ending: { to: "closed", reason: "r" } })), lost)).toEqual([7]);
    expect(at(b, mutate(b.m, (x) => (x.services.two = { ...x.services.web!, id: "two", vm: "tb-two" })))).toEqual([6]);
    const paused = mutate(b.m, (x) => (x.admission.state = "paused"));
    const p = new Box(paused);
    p.now = b.now;
    expect(at(p, mutate(paused, (x) => (x.services.two = { ...x.services.web!, id: "two", vm: "tb-two" })))).toEqual(expect.arrayContaining([3]));
    expect(at(b, mutate(b.m, (x) => (x.install.state = "setting-up")))).toEqual([4]);
    b.ok({ type: "close", by: b.me(), id: "web" });
    b.ok({ type: "service-closed", id: "web" });
    expect(at(b, mutate(b.m, (x) => (x.services.web!.state = "live")))).toEqual(expect.arrayContaining([2]));
    expect(at(b, mutate(b.m, (x) => delete x.services.web))).toContain(2);
  });
});

describe("19. Nothing times out for time the Mac slept", () => {
  test("a wake that leaves an open lease where it was is caught; the wake rows move every one", () => {
    const b = installed();
    b.submit({ id: "run" });
    b.ok({ type: "item-up", id: "run" });
    b.serve({ id: "web" });
    const woke: Event = { type: "woke", slept: H };
    const at = (next: Model) => checkInvariants(next, { prev: b.m, now: b.now, event: woke, effects: [] }).map((x) => x.n);
    expect(at(b.m)).toEqual([19]);
    expect(at(mutate(b.m, (x) => (x.items.run!.lease! += H)))).toEqual([19]);
    expect(at(mutate(b.m, (x) => ((x.items.run!.lease! += H), (x.services.web!.lease! += H))))).toEqual([]);
    // Work that left its state another way (it ended, or was lost) is not held to it.
    expect(at(mutate(b.m, (x) => ((x.items.run!.state = "ending"), (x.services.web!.lease! += H))))).toEqual([]);
    const r = b.at(H).ok(woke);
    expect(r.fired).toEqual(expect.arrayContaining(["W.woke(run)", "SV.woke(web)"]));
  });
});

describe("enforced at runtime", () => {
  test("a row that slips past its guard is refused as a bug, and the model is left as it was", () => {
    const b = installed();
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "j" });
    const rogue: Row = { id: "ROGUE", dim: "item", on: ["tick"], from: ["waiting"], to: "starting", run: (c) => void (c.m.items[c.key]!.lease = c.now + M) };
    const rows = ROWS as Row[];
    rows.push(rogue);
    try {
      const before = JSON.stringify(b.m);
      const r = step(b.m, tick, b.now);
      expect(r.refused).toMatchObject({ why: expect.stringContaining("invariant 3"), bug: true });
      expect(r.effects).toEqual([{ do: "log-bug", text: expect.stringContaining("would break") }]);
      expect(JSON.stringify(r.model)).toBe(before);
    } finally {
      rows.pop();
    }
  });
});

describe("20. Finished work is kept for its time, and no longer", () => {
  test("a record past its 30 days, more than 5,000 finished, a folder past its time, or a folder gone untold is caught", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    b.ok({ type: "item-finished", id: "j", result: "exit 0" });
    b.ok({ type: "cleaned-up", id: "j" });
    const at = (now: number, next = b.m, effects: { do: string; id?: string }[] = []) => checkInvariants(next, { prev: b.m, now, event: tick, effects: effects as never }).map((x) => x.n);
    expect(at(b.now + FILES_KEPT_MS)).toEqual([]);
    expect(at(b.now + FILES_KEPT_MS + 1)).toEqual([20]);
    const gone = mutate(b.m, (x) => (x.items.j!.filesGone = true));
    expect(at(b.now + FILES_KEPT_MS + 1, gone)).toEqual([20]);
    expect(at(b.now + FILES_KEPT_MS + 1, gone, [{ do: "remove-folder", id: "j" }])).toEqual([]);
    expect(at(b.now + KEPT_MS + 1, gone)).toEqual([20]);
    const over = mutate(b.m, (x) => {
      for (let i = 0; i < KEPT_MAX; i++) x.items[`k${i}`] = { ...structuredClone(x.items.j!), id: `k${i}` };
    });
    expect(at(b.now, over)).toContain(20);
  });

  test("the engine never breaks it: a month of ticks prunes what it should and nothing more", () => {
    const b = installed();
    b.submit({ id: "j" });
    b.ok({ type: "item-up", id: "j" });
    b.ok({ type: "item-finished", id: "j", result: "exit 0" });
    b.ok({ type: "cleaned-up", id: "j" });
    for (let d = 0; d < 31; d++) b.tick(24 * H);
    expect(b.m.items).toEqual({});
  });
});

describe("23. GitHub is connected only when a person here asks", () => {
  const connecting = (m: Model, attempt = 1) => mutate(m, (x) => (x.settings.needs.github = { ...x.settings.needs.github, state: "waiting-for-browser", org: "an-org", attempt, until: attempt + 60_000 }));
  test("a connect no one asked for, one without its lease or past the browser's time, or Tart connecting is caught", () => {
    const b = installed();
    const asked: Event = { type: "connect-github", by: b.me(), org: "an-org" };
    const opens = [{ do: "connect-github" }];
    expect(broken(b.m, connecting(b.m), asked, opens)).toEqual([]);
    expect(broken(b.m, connecting(b.m), tick, opens)).toEqual([23]);
    expect(broken(b.m, connecting(b.m), tick)).toEqual([23]);
    expect(broken(b.m, connecting(b.m), { ...asked, by: b.from() } as Event, opens)).toContain(23);
    expect(broken(b.m, mutate(connecting(b.m), (x) => delete x.settings.needs.github.until), asked, opens)).toEqual([23]);
    expect(broken(b.m, mutate(connecting(b.m), (x) => (x.settings.needs.github.until = 60 * M)), asked, opens)).toEqual([23]);
    expect(broken(b.m, mutate(b.m, (x) => (x.settings.needs.tools.state = "created")))).toEqual([23]);
  });
  test("a paired Mac can't start one", () => {
    const b = paired(installed());
    b.no({ type: "connect-github", by: b.from(), org: "an-org" }, /use Taskbox's menu or taskbox on/);
  });
});

describe("24. A paired Mac's approval key moves only by its own signed handover", () => {
  test("a pin moved by anything but that Mac's checked handover from the pinned key is caught", () => {
    const b = installed();
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, name: NAME_B, code: "123456", key: KEY_B, person: "person-b-1" });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "123456" });
    const next = mutate(b.m, (x) => (x.machines[MAC_B]!.personKey = "person-b-2"));
    const over = { type: "hand-over" as const, peer: MAC_B, old: "person-b-1", new: "person-b-2", sig: "s", by: { machine: MAC_B, key: KEY_B, at: 0, person: true } };
    expect(broken(b.m, next, over)).toEqual([]);
    expect(broken(b.m, next)).toEqual([24]);
    expect(broken(b.m, next, { ...over, by: { ...over.by, person: false } })).toEqual([24]);
    expect(broken(b.m, next, { ...over, by: { ...over.by, key: "stolen" } })).toEqual([9, 24]);
    expect(broken(b.m, next, { ...over, old: "person-b-0" })).toEqual([24]);
    expect(broken(b.m, next, { ...over, by: { ...over.by, machine: MAC_C } })).toEqual([9, 24]);
  });
});
