// A small driver for the engine's tests: one box's model, a clock the test moves, and helpers that expect a
// step to be taken or refused. Names are made up: taskbox-1 is the box, mac-b and mac-c its peers.
import { expect } from "bun:test";
import { create, type By, type Event, type ItemSpec, type Model, type Result, type ServiceSpec, step, status, type StatusAnswer, SETUP_STEPS, NEEDS, type Offers, type WorkKind } from "../src/engine/index.ts";

export const BOX = "taskbox-1";
export const MAC_B = "mac-b";
export const MAC_C = "mac-c";
export const KEY_B = "key-b-1";
export const KEY_C = "key-c-1";
export const T0 = Date.UTC(2026, 11, 4, 9, 0, 0);
export const S = 1000;
export const M = 60 * S;
export const H = 60 * M;
export const ACCOUNT = { uid: 501, guid: "11111111-2222-3333-4444-555555555555", name: "builder" };
// The separate account whole-Mac work is for (setup's whole-mac step): never ACCOUNT.
export const WHOLE_MAC = { uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" };
export const ALL_OFFERS: Offers = { vm: true, host: true, github: true, noSecrets: false, ask: false };

// Every row that fired in any test, for the check that each declared transition is exercised.
export const FIRED = new Set<string>();

export class Box {
  m: Model;
  now = T0;
  constructor(m?: Model, name = BOX) {
    this.m = m ?? create({ name, uid: ACCOUNT.uid }, "4.0.0");
  }
  at(dt: number): this {
    this.now += dt;
    return this;
  }
  // A person at this Mac, or a signed request from a paired Mac.
  me(person = true): By {
    return { mac: this.m.self.name, at: this.now, person };
  }
  from(mac = MAC_B, key = mac === MAC_B ? KEY_B : KEY_C, person = true): By {
    return { mac, key, at: this.now, person };
  }
  send(e: Event): Result {
    const r = step(this.m, e, this.now);
    this.m = r.model;
    for (const f of r.fired) FIRED.add(f.replace(/\(.*\)$/, ""));
    return r;
  }
  ok(e: Event): Result {
    const r = this.send(e);
    if (r.refused) throw new Error(`${e.type} refused: ${r.refused.why}`);
    return r;
  }
  no(e: Event, why?: string | RegExp): Result {
    const before = JSON.stringify(this.m);
    const r = this.send(e);
    expect(r.refused).toBeDefined();
    expect(JSON.stringify(this.m)).toBe(before);
    if (why) expect(r.refused!.why).toMatch(why);
    return r;
  }
  tick(dt = 0): Result {
    return this.at(dt).ok({ type: "tick" });
  }
  item(id: string) {
    return this.m.items[id]!;
  }
  submit(spec: Partial<ItemSpec> & { id: string }, by = this.me()): Result {
    return this.ok({ type: "submit", by, item: { kind: "linux", shape: "job", memoryGB: 8, ...spec } });
  }
  service(id: string) {
    return this.m.services[id]!;
  }
  // A quick-tunnel service on port 8000 for an hour, 2 GB, unless told otherwise.
  serve(spec: Partial<ServiceSpec> & { id: string }, by = this.me()): Result {
    return this.ok({ type: "serve", by, service: { port: 8000, memoryGB: 2, forMs: 60 * M, exit: "cloudflare-quick", ...spec } });
  }
}

export const MANY = { macos: 2, linux: 8, host: 8 };
// A box set up and ready: setup walked step by step, 64 GB of RAM, VM, host and GitHub work offered.
export function installed(offers: Offers = ALL_OFFERS, caps?: Record<WorkKind, number>, name = BOX): Box {
  const b = new Box(undefined, name);
  b.ok({ type: "pkg-installed", version: "4.0.0", macos: 26 });
  b.ok({ type: "set-offers", by: b.me(), offers, ...(caps ? { caps } : {}) });
  b.ok({ type: "account-read", account: ACCOUNT });
  if (offers.host) b.ok({ type: "set-whole-mac", by: b.me(), account: WHOLE_MAC });
  for (const s of SETUP_STEPS.slice(1)) b.ok({ type: "setup-step", step: s, state: s === "whole-mac" && !offers.host ? "skipped" : "done" });
  for (const need of NEEDS) b.ok({ type: "requirement", need, state: "done" });
  b.ok({ type: "facts", facts: { ramGB: 64 } });
  expect(b.m.install.state).toBe("installed");
  return b;
}

// The box with mac-b (and mac-c) paired.
export function paired(b: Box, macs: [string, string][] = [[MAC_B, KEY_B]]): Box {
  for (const [mac, key] of macs) {
    b.ok({ type: "pair", by: b.me(), peer: mac, code: "123456", key: key });
    b.ok({ type: "confirm-code", by: b.me(), peer: mac, code: "123456" });
  }
  return b;
}

export function answer(b: Box, mac = MAC_B, over: Partial<StatusAnswer> = {}, key = mac === MAC_B ? KEY_B : KEY_C, protocol = 1): Result {
  const status: StatusAnswer = {
    name: mac, account: "someone", version: "4.0.0", protocol, sleeps: false, install: "installed", admission: "open", generation: 0, health: "ok", failing: [],
    capacity: "idle", fullKinds: [], outsideVms: 0, items: [], ...over,
  };
  return b.ok({ type: "peer-answered", peer: mac, key, protocol, status });
}

// Two engines talking: one reads the other's status, as each Mac does every 15 s.
export function relay(from: Box, to: Box, key: string): Result {
  return to.ok({ type: "peer-answered", peer: from.m.self.name, key, protocol: 1, status: status(from.m, to.now) });
}
