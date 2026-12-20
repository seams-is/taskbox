// Random events, from people, peers, macOS and the shell, fired at one box. After each one: no exception, no
// step refused for breaking an invariant (that would mean a guard let something through), the invariants hold
// on the model as it stands, and every Mac's view shows one of the nine words.
import { expect, test } from "bun:test";
import { checkInvariants, type Event, type ItemSpec, type Model, type Result, ROWS, type ServiceSpec, SETUP_STEPS, type StepState, step, stepScanningAll, stored, view, WORDS } from "../src/engine/index.ts";
import { type Ctx, KEEP, type Row } from "../src/engine/tables.ts";
import { ACCOUNT, ALL_OFFERS, BOX, H, KEY_B, KEY_C, M, MAC_B, MAC_C, MANY, NAME_B, NAME_C, S, installed, paired, KEY_BOX, WHOLE_MAC } from "./engine-kit.ts";

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

// step copies the model only once a row fires, so a guard that wrote to it would change the caller's: frozen, it throws.
function freeze<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) freeze(v);
  }
  return x;
}

// also: run beside each step of the walk, with the model and event it was given and what it gave. ids: the jobs'
// ids, so a walk may keep many items at once.
function walk(seed: number, steps: number, fired: Set<string>, also?: (m: Model, e: Event, now: number, res: Result) => void, ids = ["a", "b", "c", "d", "e"]): { taken: number; refused: number } {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  // A machine to pair with: its id, name and key, or now and then a key that isn't its own.
  const machine = () => {
    const [peer, name, key] = pick([[MAC_B, NAME_B, KEY_B], [MAC_C, NAME_C, KEY_C]] as const);
    return { peer, name, key: r() < 0.1 ? KEY_BOX : key };
  };
  const vms = ["warm-1", "warm-2", "tb-a", "tb-b", "own"];
  // From a box set up and paired with both Macs, so the walk spends its steps on work, not on setup.
  const start = paired(installed({ ...ALL_OFFERS }, MANY), [[NAME_B, KEY_B], [NAME_C, KEY_C]]);
  let m: Model = start.m;
  let now = start.now;
  let taken = 0;
  let refused = 0;
  let stepped = now;
  const by = () => {
    const mac = pick([BOX, BOX, MAC_B, MAC_C]);
    const key = r() < 0.9 ? (mac === MAC_B ? KEY_B : mac === MAC_C ? KEY_C : undefined) : "wrong";
    return { machine: mac, ...(key ? { key } : {}), at: now - (r() < 0.05 ? 10 * M : 0), person: r() < 0.8 };
  };
  const spec = (): ItemSpec => {
    const kind = pick(["macos", "linux", "host"] as const);
    const shape = pick(["job", "workspace"] as const);
    return { id: pick(ids), kind, shape, memoryGB: pick([0, 4, 8, 16, 40]), rank: pick([0, 1, 2]), ...(kind === "host" && shape === "workspace" && r() < 0.5 ? { wholeMac: true } : {}), ...(r() < 0.1 ? { secrets: true } : {}), ...(r() < 0.1 ? { github: true } : {}) };
  };
  const svcs = ["s1", "s2", "s3"];
  const serviceSpec = (): ServiceSpec => {
    // Mostly one that can start, sometimes one each guard refuses.
    const odd = r() < 0.3;
    const exit = odd ? pick(["cloudflare-named", "cloudflare-quick"] as const) : "cloudflare-quick";
    const named = exit === "cloudflare-named" || (odd && r() < 0.2);
    return {
      id: pick(odd ? [...svcs, "a"] : svcs), port: odd ? pick([8000, 0]) : 8000, memoryGB: odd ? pick([1, 40]) : 2, forMs: odd ? pick([M, 25 * H]) : pick([2 * M, 30 * M, 2 * H]), exit,
      ...(named ? { domain: "app.example.com", token: r() < 0.9 } : {}), ...(odd && r() < 0.3 ? { noSecrets: true } : {}),
    };
  };
  const svcIn = (...states: string[]) => {
    const open = Object.values(m.services).filter((x) => states.includes(x.state));
    return open.length && r() < 0.8 ? pick(open).id : pick(svcs);
  };
  // Mostly an id in a state the event applies to, so the walk goes deep; sometimes any id, to try the refusals.
  const idIn = (...states: string[]) => {
    const open = Object.values(m.items).filter((i) => states.includes(i.state));
    return open.length && r() < 0.8 ? pick(open).id : pick(ids);
  };
  const version = () => pick(["3.9.0", "4.0.0", "4.1.0", "4.2.0"]);
  const attempt = () => (r() < 0.8 ? (m.settings.needs.github.attempt ?? 0) : now - M);
  const events: (() => Event)[] = [
    () => ({ type: "tick" }),
    () => ({ type: "tick" }),
    () => ({ type: "pkg-installed", version: "4.0.0", macos: pick([25, 26, 26]), kept: r() < 0.5 }),
    () => ({ type: "account-read", account: r() < 0.9 ? { ...ACCOUNT, name: pick(["builder", "renamed"]) } : { ...ACCOUNT, uid: 600 } }),
    () => ({ type: "setup-step", step: pick(SETUP_STEPS), state: pick(["doing", "waiting-on-you", "failed", "done", "done", "skipped"] as StepState[]) }),
    () => ({ type: "set-offers", by: by(), offers: { vm: r() < 0.8, host: r() < 0.7, github: r() < 0.6, noSecrets: r() < 0.3 } }),
    () => (r() < 0.2 ? { type: "cancel-setup", by: by() } : { type: "tick" }),
    () => ({ type: "facts", facts: { ramGB: pick([16, 64, 64]), failing: r() < 0.7 ? [] : [pick(["disk", "disk-hard", "github", "softnet", "memory", "clock", "tailscale", "macos"] as const)] } }),
    () => ({ type: "facts", facts: { vms: r() < 0.5 ? [] : [{ name: pick(vms), os: pick(["macos", "linux"] as const), taskbox: r() < 0.5, memoryGB: 8 }] } }),
    () => ({ type: "facts", facts: { beat: { until: now + (r() < 0.2 ? -10 * M : 24 * 60 * M) }, network: { selfOnline: r() < 0.9, peers: { [MAC_B]: r() < 0.5, [MAC_C]: r() < 0.5 } } } }),
    () => (r() < 0.5 ? { type: "pause", by: by() } : { type: "tick" }),
    () => (r() < 0.3 ? { type: "pause-now", by: by() } : { type: "tick" }),
    () => ({ type: "resume", by: by(), generation: m.admission.generation - (r() < 0.2 ? 1 : 0) }),
    () => ({ type: "removal-done" }),
    () => ({ type: "agent-started", version: version(), alive: ids.filter(() => r() < 0.5) }),
    // The Mac sleeps: the clock jumps, then the shell says how long (sometimes a sleep that is no time).
    () => {
      const slept = pick([0, 20 * S, 10 * M, 2 * H, 30 * H]);
      now += slept;
      return { type: "woke", slept: r() < 0.1 ? -slept : slept };
    },
    () => (r() < 0.3 ? { type: "remove", by: by(), now: r() < 0.5 } : { type: "tick" }),
    () => ({ type: "set-up-again", by: by(), account: { uid: 777, guid: "g", name: "x" }, boundAccountGone: r() < 0.5 }),
    () => ({ type: "submit", by: by(), item: spec() }),
    () => ({ type: "submit", by: by(), item: spec() }),
    // Host jobs from a paired Mac: pairing is the consent.
    () => ({ type: "submit", by: { machine: MAC_B, key: KEY_B, at: now, person: false }, item: { ...spec(), kind: "host" } }),
    () => ({ type: pick(["cancel", "end"] as const), by: by(), id: idIn("waiting", "starting", "running") }),
    () => ({ type: "item-up", id: idIn("starting") }),
    () => ({ type: "item-up", id: idIn("starting") }),
    () => ({ type: "item-finished", id: idIn("running"), result: "exit 0" }),
    () => ({ type: "cleaned-up", id: idIn("ending") }),
    () => ({ type: "item-start-failed", id: idIn("starting"), reason: pick(["prestart", "vm", "runner"] as const) }),
    () => ({ type: "item-no-room", id: idIn("starting") }),
    () => ({ type: "item-finished", id: idIn("running"), result: pick(["exit 0", "exit 1"]) }),
    () => ({ type: "item-over-limit", id: idIn("running"), reason: pick(["memory", "disk"] as const) }),
    () => ({ type: "item-lost", id: idIn("running"), reason: pick(["vm", "runner", "process"] as const) }),
    () => ({ type: "item-beat", id: idIn("starting", "running"), until: now + pick([M, 10 * M]) }),
    () => ({ type: "item-progress", id: idIn("starting", "running"), progress: { steps: [{ name: pick(["Build", "Test"]), state: pick(["doing", "done"] as const), at: now }], ...(pick([true, false]) ? { percent: pick([0, 40, 100]) } : {}) } }),
    () => ({ type: "cleaned-up", id: idIn("ending") }),
    () => ({ type: "serve", by: by(), service: serviceSpec() }),
    () => ({ type: "serve", by: by(), service: serviceSpec() }),
    () => ({ type: "service-live", id: svcIn("starting"), url: pick(["https://a-b.trycloudflare.com", "https://app.example.com", "http://no"]) }),
    () => ({ type: "service-live", id: svcIn("starting"), url: "https://a-b.trycloudflare.com" }),
    () => ({ type: "service-check", id: svcIn("live"), ok: r() < 0.8 }),
    () => ({ type: "service-check", id: svcIn("live"), ok: true }),
    () => ({ type: "service-start-failed", id: svcIn("starting"), reason: "the guest didn't answer in time" }),
    () => ({ type: "service-lost", id: svcIn("starting", "live"), reason: pick(["vm", "server", "tunnel"] as const) }),
    () => ({ type: "service-closed", id: svcIn("closing") }),
    () => ({ type: pick(["close", "extend"] as const), by: by(), id: svcIn("starting", "live"), forMs: pick([M, 30 * M, 2 * H, 30 * H]) }),
    () => ({ type: "agent-started", version: version(), alive: svcs.filter(() => r() < 0.5) }),
    () => ({ type: "warm-wanted", vm: pick(vms), kind: pick(["macos", "linux"] as const), memoryGB: 8 }),
    () => ({ type: "warm-gone", vm: pick(vms) }),
    () => ({ type: "warm-took-job", vm: r() < 0.7 && Object.keys(m.warm).length ? pick(Object.keys(m.warm)) : pick(vms), item: { ...spec(), id: `gh-${Math.floor(r() * 50)}` }, repoUsesSecrets: r() < 0.3 }),
    // Connect GitHub: a person here starts it, and the browser's part comes back, mostly for the connect under way.
    () => ({ type: "connect-github", by: by(), org: pick(["an-org", "an-org", "not/an-org"]) }),
    () => ({ type: "connect-back", attempt: attempt() }),
    () => ({ type: "connect-made", attempt: attempt(), slug: "an-org-runners-1f2e" }),
    () => ({ type: "connect-failed", attempt: attempt(), ...pick([{ reason: "timeout" }, { reason: "refused", app: "an-app", why: "the App has a webhook" }, { reason: "wrong-account", app: "an-app", owner: "someone" }] as const) }),
    () => ({ type: "requirement", need: pick(["tools", "github"] as const), state: pick(["doing", "waiting-on-you", "failed", "done", "created"] as const) }),
    () => ({ type: "pair", by: by(), ...machine(), code: "123456" }),
    () => ({ type: "pair-asked", ...(r() < 0.1 ? { peer: BOX, name: "the-box", key: KEY_B } : machine()), code: "123456" }),
    () => ({ type: "confirm-code", by: by(), peer: pick([MAC_B, MAC_C]), code: pick(["123456", "123456", "999999"]) }),
    () => ({ type: pick(["cancel-pairing", "unpair"] as const), by: by(), peer: pick([MAC_B, MAC_C]) }),
    () => ({ type: "peer-removed", peer: pick([MAC_B, MAC_C]) }),
    () => ({ type: "peer-told", peer: pick([MAC_B, MAC_C]), id: pick(ids), text: "exit 0" }),
    () => ({ type: pick(["handover-due", "handover-taken"] as const), peer: pick([MAC_B, MAC_C]) }),
    () => ({ type: "set-whole-mac", by: by(), ...(r() < 0.8 ? { account: WHOLE_MAC } : {}) }),
    // Unpaired Macs pair again, so the walk keeps work coming from them.
    () => ({ type: "pair-asked", ...machine(), code: "123456" }),
    () => ({ type: "confirm-code", by: { machine: BOX, at: now, person: true }, peer: pick([MAC_B, MAC_C]), code: "123456" }),
    // The box's own person starts most services, so they live long enough to be extended, closed and timed out.
    () => ({ type: "serve", by: { machine: BOX, at: now, person: true }, service: serviceSpec() }),
    () => ({ type: "serve", by: { machine: BOX, at: now, person: true }, service: serviceSpec() }),
    () => ({ type: pick(["close", "extend"] as const), by: { machine: BOX, at: now, person: true }, id: svcIn("starting", "live"), forMs: pick([M, 30 * M, 2 * H]) }),
    () => ({ type: "service-live", id: svcIn("starting"), url: "https://a-b.trycloudflare.com" }),
    () => ({ type: "service-check", id: svcIn("live"), ok: true }),
    () => ({ type: "service-closed", id: svcIn("closing") }),
    () => ({ type: "peer-answered", peer: pick([MAC_B, MAC_C]), protocol: pick([1, 2, 2, 4]), status: { name: NAME_B, account: "x", version: "4.0.0", protocol: 2, sleeps: false, install: "installed", admission: "open", generation: 0, health: "ok", failing: [], capacity: "busy", fullKinds: [], outsideVms: 0, items: [{ id: pick(ids), state: pick(["running", "done", "waiting"] as const), from: BOX, kind: "linux" }] } }),
    () => ({ type: "peer-heard", peer: pick([MAC_B, MAC_C]) }),
  ];
  for (let i = 0; i < steps; i++) {
    // Now and then the clock leaps days on (a Mac asleep or off for a week or a month): finished work and its
    // folders go (W.files, B.prune), and an id pruned may be used again.
    now += r() < 0.01 ? pick([8 * 24 * H, 31 * 24 * H]) : pick([0, 0, S, S, 15 * S, 15 * S, 41 * S, M, 2 * M, 4 * M, 20 * M]);
    // Every 300 steps the person sets or clears the OTLP export (B.export), outside the draw of events.
    const e = i % 300 === 150 ? ({ type: "set-export", by: by(), ...(i % 600 === 150 ? { endpoint: "http://127.0.0.1:4318" } : {}) } as Event) : pick(events)();
    const res = step(freeze(m), e, now);
    also?.(m, e, now, res);
    // What the shell saves on: exactly when what stored() gives changed.
    expect([e.type, res.storedChanged]).toEqual([e.type, JSON.stringify(stored(res.model)) !== JSON.stringify(stored(m))]);
    if (res.refused?.why.startsWith("would break")) throw new Error(`seed ${seed}, step ${i}, ${JSON.stringify(e)}: ${res.refused.why}`);
    for (const f of res.fired) fired.add(f.replace(/\(.*\)$/, ""));
    if (res.refused) refused++;
    else (taken++, (stepped = now));
    m = res.model;
    // Each start proves GitHub again (RQ2), and the shell answers: connected, or not.
    if (e.type === "agent-started" && m.settings.needs.github.state === "doing") {
      const proved = step(m, { type: "requirement", need: "github", state: r() < 0.9 ? "done" : "waiting-on-you" }, now);
      if (proved.refused?.why.startsWith("would break")) throw new Error(`seed ${seed}, step ${i}, proving GitHub: ${proved.refused.why}`);
      for (const f of proved.fired) fired.add(f.replace(/\(.*\)$/, ""));
      m = proved.model;
    }
    // Removed or trashed: a person installs it again, as a set-up box, so the walk spends its steps on work.
    if (m.install.state === "not-installed" && r() < 0.2) (m = start.m), (stepped = now);
    // As of its last step: a refused event changes nothing, and the next turn's tick catches up with the time.
    expect(checkInvariants(m, { prev: m, now: stepped, event: { type: "tick" }, effects: [] })).toEqual([]);
    const v = view(m, now);
    expect(WORDS).toContain(v.self.word);
    // Running always says what runs.
    if (v.self.word === "Running") expect(v.self.detail).not.toBe("");
    for (const p of v.peers) if (p.headline) expect(WORDS).toContain(p.headline.word);
  }
  return { taken, refused };
}

// Each walk replays 7,500 steps: serial, with room for a loaded machine (test/setup.ts).
test.serial("random events never break an invariant", () => {
  const fired = new Set<string>();
  for (const seed of [1, 7, 42, 2026, 31337]) {
    const { taken, refused } = walk(seed, 1500, fired);
    expect(taken).toBeGreaterThan(300);
    expect(refused).toBeGreaterThan(0);
  }
  // The walk reaches deep: most declared rows fire at least once (install's rows can't, from a Mac set up).
  const ids = new Set(ROWS.map((r) => r.id));
  expect(fired.size / ids.size).toBeGreaterThan(0.75);
}, 120_000);

// The rows' per-round indexes and due times (engine.ts) change nothing: at every step of these walks, step fires
// the same rows in the same order, with the same effects, refusals and model, as a scan of every row on every
// item. Its models are given to step again and again, so a due time kept for one is used as it would be. 40 ids
// keep many items in each state at once, so one row moves an item into the states a later row of the round walks.
const sameAsScanningAll = (m: Model, e: Event, now: number, res: Result) => {
  const all = stepScanningAll(m, e, now);
  expect([e.type, res.fired, res.effects, res.refused]).toEqual([e.type, all.fired, all.effects, all.refused]);
  expect(res.model).toEqual(all.model);
};
test.serial("the rows fire what a scan of every item fires", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `j${i}`);
  let compared = 0;
  for (const seed of [3, 11, 2027]) walk(seed, 1500, new Set(), (...a) => (sameAsScanningAll(...a), compared++), ids);
  expect(compared).toBe(4500);
}, 120_000);

// The same on boxes with dozens of jobs queued and running in every class at once, and the steps that move
// many of them in one go: an offer turned back on, a resume, a full disk, the clock
// leaping past leases, cleanup deadlines, the files' 7 days and the records' 30.
test.serial("the rows fire what a scan of every item fires, many jobs moving at once", () => {
  let many = 0; // steps where rows fired on more than one item
  for (const seed of [5, 8, 13, 21, 34]) {
    const r = rng(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const b = paired(installed({ ...ALL_OFFERS }, MANY), [[NAME_B, KEY_B], [NAME_C, KEY_C]]);
    const ofState = (...states: string[]) => {
      const xs = Object.values(b.m.items).filter((i) => states.includes(i.state));
      return xs.length ? pick(xs).id : "none";
    };
    let n = 0;
    const submit = (): Event => {
      const kind = pick(["linux", "linux", "macos", "host"] as const);
      const by = r() < 0.5 ? b.me() : b.from(pick([MAC_B, MAC_C]));
      return { type: "submit", by, item: { id: `j${n++}`, kind, shape: "job", memoryGB: pick([4, 8]), rank: pick([0, 1, 2]) } };
    };
    const events: (() => Event)[] = [
      submit,
      submit,
      () => ({ type: "tick" }),
      () => ({ type: "pause", by: b.me() }),
      () => ({ type: "resume", by: b.me(), generation: b.m.admission.generation }),
      () => ({ type: "set-offers", by: b.me(), offers: { ...ALL_OFFERS, vm: r() < 0.8 } }),
      () => ({ type: "item-up", id: ofState("starting") }),
      () => ({ type: "item-up", id: ofState("starting") }),
      () => ({ type: "item-finished", id: ofState("running"), result: "exit 0" }),
      () => ({ type: "cleaned-up", id: ofState("ending") }),
      () => ({ type: "facts", facts: { failing: r() < 0.3 ? ["disk-hard"] : [] } }),
      () => ({ type: "agent-started", version: "4.0.0", alive: Object.keys(b.m.items).filter(() => r() < 0.7) }),
      () => ({ type: "woke", slept: pick([10 * M, 2 * H]) }),
    ];
    // Dozens queued while paused, so the resume and the first ticks move many.
    b.ok({ type: "pause", by: b.me() });
    for (let i = 0; i < 40; i++) b.send(submit());
    for (let i = 0; i < 400; i++) {
      b.at(pick([0, 0, S, M, 10 * M, 2 * H, 8 * 24 * H, 31 * 24 * H]));
      const e = pick(events)();
      const m = b.m;
      const res = b.send(e);
      sameAsScanningAll(m, e, b.now, res);
      if (new Set(res.fired.map((f) => f.replace(/^[^(]*/, ""))).size > 1) many++;
    }
  }
  expect(many).toBeGreaterThan(200);
}, 120_000);

// And one a fire moves into the states of the very row being walked, if it comes later in the order: no row does
// that today, so a row made for this test does (a tick on items that, on y, ends x through its own row, W10): x
// is walked between y and z, not left to the next round.
test("a row walks the items its own fires moved, in their place", () => {
  const b = installed(ALL_OFFERS, MANY);
  for (const [id, rank] of [["y", 0], ["x", 1], ["z", 2]] as const) b.submit({ id, rank });
  for (const id of ["y", "x", "z"]) b.ok({ type: "item-up", id });
  for (const id of ["y", "z"]) b.ok({ type: "item-finished", id, result: "exit 0" });
  expect([b.item("y").state, b.item("x").state, b.item("z").state]).toEqual(["ending", "running", "ending"]);
  const test: Row = {
    id: "T.ends", dim: "item", on: ["tick"], from: ["ending"], to: KEEP,
    guard: (c) => (c.m.items[c.key]!.reason === "seen" ? "seen" : undefined),
    run: (c) => {
      c.m.items[c.key]!.reason = "seen";
      if (c.key === "y") c.go("W10", "x", { to: "failed", reason: "ended by y" });
    },
  };
  (ROWS as Row[]).push(test);
  try {
    const m = b.m;
    const e: Event = { type: "tick" };
    const res = b.ok(e);
    expect(res.fired).toEqual(["T.ends(y)", "W10(x)", "T.ends(x)", "T.ends(z)"]);
    sameAsScanningAll(m, e, b.now, res);
  } finally {
    (ROWS as Row[]).pop();
  }
});

// A row that works out its state as it fires declares every state it may give (reaches), which the spec prints:
// over the walks, each gives only states it declared, so the declaration can't drift from the code.
test.serial("a row's worked-out state is always one it declares", () => {
  const worked = ROWS.filter((r) => typeof r.to === "function");
  const gave = new Map<string, Set<string>>();
  const real = worked.map((r) => r.to as (c: Ctx) => string);
  worked.forEach((r, i) => {
    expect([r.id, (r.reaches ?? []).length > 0]).toEqual([r.id, true]);
    (r as Row).to = (c: Ctx) => {
      const s = real[i]!(c);
      if (!r.reaches!.includes(s)) throw new Error(`${r.id} gave ${s}, which isn't in its reaches: ${r.reaches!.join(", ")}`);
      gave.set(r.id, (gave.get(r.id) ?? new Set()).add(s));
      return s;
    };
  });
  try {
    for (const seed of [1, 7, 42, 2026, 31337]) walk(seed, 1500, new Set());
  } finally {
    worked.forEach((r, i) => ((r as Row).to = real[i]!));
  }
  expect([...gave.keys()].sort()).toEqual(worked.map((r) => r.id).sort());
}, 120_000);
