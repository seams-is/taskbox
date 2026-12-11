// Random events, from people, peers, macOS and the shell, fired at one box. After each one: no exception, no
// step refused for breaking an invariant (that would mean a guard let something through), the invariants hold
// on the model as it stands, and every Mac's view shows one of the nine words.
import { expect, test } from "bun:test";
import { checkInvariants, type Event, type ItemSpec, type Model, ROWS, type ServiceSpec, SETUP_STEPS, type StepState, step, stored, view, WORDS } from "../src/engine/index.ts";
import type { Ctx, Row } from "../src/engine/tables.ts";
import { ACCOUNT, ALL_OFFERS, BOX, H, installed, KEY_B, KEY_C, M, MAC_B, MAC_C, MANY, paired, S } from "./engine-kit.ts";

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

// With storage, the walk also turns storage on and off and makes buckets; without, it runs as it did before storage.
function walk(seed: number, steps: number, fired: Set<string>, storage = false): { taken: number; refused: number } {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const ids = ["a", "b", "c", "d", "e"];
  const vms = ["warm-1", "warm-2", "tb-a", "tb-b", "own"];
  // From a box set up and paired with both Macs, so the walk spends its steps on work, not on setup.
  const start = paired(installed({ ...ALL_OFFERS, ask: true }, MANY), [[MAC_B, KEY_B], [MAC_C, KEY_C]]);
  let m: Model = start.m;
  let now = start.now;
  let taken = 0;
  let refused = 0;
  let stepped = now;
  const by = () => {
    const mac = pick([BOX, BOX, MAC_B, MAC_C]);
    const key = r() < 0.9 ? (mac === MAC_B ? KEY_B : mac === MAC_C ? KEY_C : undefined) : "wrong";
    return { mac, ...(key ? { key } : {}), at: now - (r() < 0.05 ? 10 * M : 0), person: r() < 0.8 };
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
    () => ({ type: "set-offers", by: by(), offers: { vm: r() < 0.8, host: r() < 0.7, github: r() < 0.6, noSecrets: r() < 0.3, ask: r() < 0.8, ...(storage && (m.settings.offers.storage ? r() < 0.85 : r() < 0.7) ? { storage: true } : {}) } }),
    () => (r() < 0.2 ? { type: "cancel-setup", by: by() } : { type: "tick" }),
    () => ({ type: "facts", facts: { ramGB: pick([16, 64, 64]), failing: r() < 0.7 ? [] : [pick(["disk", "disk-hard", "github", "softnet", "memory", "clock", "tailscale", "macos"] as const)] } }),
    () => ({ type: "facts", facts: { vms: r() < 0.5 ? [] : [{ name: pick(vms), os: pick(["macos", "linux"] as const), taskbox: r() < 0.5, memoryGB: 8 }] } }),
    () => ({ type: "facts", facts: { beat: { until: now + (r() < 0.2 ? -10 * M : 24 * 60 * M) }, tailnet: { selfOnline: r() < 0.9, peers: { [MAC_B]: r() < 0.5, [MAC_C]: r() < 0.5 } } } }),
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
    // Host jobs from a paired Mac: it asks while this Mac asks first.
    () => ({ type: "submit", by: { mac: MAC_B, key: KEY_B, at: now, person: false }, item: { ...spec(), kind: "host" } }),
    () => ({ type: "approve", by: by(), id: idIn("asking") }),
    () => ({ type: pick(["approve", "approve", "deny", "cancel", "end"] as const), by: by(), id: r() < 0.5 ? idIn("asking") : idIn("waiting", "starting", "running") }),
    () => ({ type: "move", by: by(), id: idIn("asking", "waiting"), to: pick([MAC_B, MAC_C]) }),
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
    () => ({ type: "pair", by: by(), peer: pick([MAC_B, MAC_C]), code: "123456", key: KEY_B }),
    () => ({ type: "pair-asked", peer: pick([MAC_B, MAC_C, BOX]), code: "123456", key: KEY_B }),
    () => ({ type: "confirm-code", by: by(), peer: pick([MAC_B, MAC_C]), code: pick(["123456", "123456", "999999"]) }),
    () => ({ type: pick(["cancel-pairing", "unpair", "forget"] as const), by: by(), peer: pick([MAC_B, MAC_C]) }),
    () => ({ type: "peer-removed", peer: pick([MAC_B, MAC_C]) }),
    () => ({ type: "peer-answered", peer: pick([MAC_B, MAC_C]), key: r() < 0.9 ? KEY_B : "other", protocol: pick([1, 1, 2, 4]), status: { name: MAC_B, account: "x", version: "4.0.0", protocol: 1, sleeps: false, install: "installed", admission: "open", generation: 0, health: "ok", failing: [], capacity: "busy", fullKinds: [], outsideVms: 0, items: [{ id: pick(ids), state: pick(["running", "done", "asking"] as const), from: BOX, kind: "linux" }] } }),
  ];
  if (storage) events.push(
    // Storage: closed by date or now, kept or not, cancelled, deleted; buckets made, changed and removed.
    () => ({ type: "storage-close", by: by(), keep: r() < 0.5, ...(r() < 0.5 ? { now: true } : { days: pick([1, 7]) }) }),
    () => ({ type: pick(["storage-cancel", "storage-delete"] as const), by: by() }),
    () => ({ type: "storage-closed" }),
    () => ({ type: "bucket-create", by: by(), bucket: { name: pick(["art", "logs", "x"]), id: pick(["a", "b"]).repeat(32), level: pick(["paired", "private"] as const), historyDays: pick([0, 7]), ...(r() < 0.3 ? { expireDays: 30 } : {}) } }),
    // Changed or removed mostly by the bucket's owner, as a person there, so it goes through.
    () => {
      const b = Object.values(m.storage.buckets);
      if (!b.length || r() < 0.2) return { type: "bucket-remove", by: by(), name: pick(["art", "logs"]) };
      const { name, owner } = pick(b);
      const key = owner === MAC_B ? KEY_B : owner === MAC_C ? KEY_C : undefined;
      const as = { mac: owner, ...(key ? { key } : {}), at: now, person: true };
      return r() < 0.5 ? { type: "bucket-remove", by: as, name } : { type: "bucket-set", by: as, bucket: { ...pick(b), historyDays: pick([1, 14]) } };
    },
    () => ({ type: "bucket-gone", name: pick(["art", "logs"]) }),
  );
  for (let i = 0; i < steps; i++) {
    // Now and then the clock leaps days on (a Mac asleep or off for a week or a month): finished work and its
    // folders go (W.files, B.prune), and an id pruned may be used again.
    now += r() < 0.01 ? pick([8 * 24 * H, 31 * 24 * H]) : pick([0, 0, S, S, 15 * S, 15 * S, 41 * S, M, 2 * M, 4 * M, 20 * M]);
    const e = pick(events)();
    const res = step(freeze(m), e, now);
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
  for (const seed of [3, 99, 512]) walk(seed, 1500, fired, true);
  // The walk reaches deep: most declared rows fire at least once.
  const ids = new Set(ROWS.map((r) => r.id));
  expect(fired.size / ids.size).toBeGreaterThan(0.8);
}, 120_000);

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
    for (const seed of [3, 99, 512]) walk(seed, 1500, new Set(), true);
  } finally {
    worked.forEach((r, i) => ((r as Row).to = real[i]!));
  }
  expect([...gave.keys()].sort()).toEqual(worked.map((r) => r.id).sort());
}, 120_000);
