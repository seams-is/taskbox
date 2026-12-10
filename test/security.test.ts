// The v4.0.0 security review's findings, each as the attack it names, refused: pairing takeover (C1), a person's
// yes as proof (H1), a job's code never a path on the box (H2), and secrets off the disk once delivered.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirm, FakeClock, installed, mac, Net, OFFERS, personKey, proof, replyOf, settle, testKey, yes } from "./shell-kit.ts";
import { commit, seal } from "../src/shell/wire.ts";
import { sha256, SOURCE_FILE } from "../src/shell/work/order.ts";
import { COMMAND_SHOWN, commandLine } from "../src/shell/agent.ts";
import { create, stored } from "../src/engine/index.ts";
import { freshShell } from "../src/shell/store.ts";
import { say } from "../src/copy/copy.ts";

async function two() {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net });
  const b = mac("taskbox-1", { clock, net });
  // The box asks first: host and whole-Mac work from mac-a waits for a person there.
  for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent, { ...OFFERS, ask: m === b });
  return { clock, net, a, b };
}


describe("C1: pairing takeover", () => {
  test("a second pair-ask under the same name is refused, and confirming pins the key the code was computed over", async () => {
    const { clock, a, b } = await two();
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    // Another tailnet node asks taskbox-1 to pair, claiming to be mac-a, with its own key.
    const evil = testKey();
    const ask = await seal(evil, { kind: "pair-ask", from: "mac-a", to: "taskbox-1", at: clock.now(), key: evil.key, body: { commit: commit(evil.key, "00".repeat(16)) } });
    const back = replyOf(await b.agent.receive(ask, "100.64.0.66"));
    expect(back.body.refused).toMatch(/already pairing or paired/);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    expect(b.agent.model.peers["mac-a"]!.key).toBe(a.key.key);
  });

  test("a Mac still pairing says so only to the key its code was computed over", async () => {
    const { clock, a, b } = await two();
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    const evil = testKey();
    const forged = await seal(evil, { kind: "status", from: "mac-a", to: "taskbox-1", at: clock.now(), body: {} });
    const back = replyOf(await b.agent.receive(forged, "100.64.0.66"));
    expect(back.body.refused).toMatch(/signature doesn't check/);
    const real = await seal(a.key, { kind: "status", from: "mac-a", to: "taskbox-1", at: clock.now(), body: {} });
    expect(replyOf(await b.agent.receive(real, "mac-a")).body.refused).toMatch(/still pairing/);
  });

  test("a paired Mac's name can't be asked for again from the tailnet", async () => {
    const { clock, a, b } = await two();
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "taskbox-1", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    const evil = testKey();
    const ask = await seal(evil, { kind: "pair-ask", from: "mac-a", to: "taskbox-1", at: clock.now(), key: evil.key, body: { commit: commit(evil.key, "00".repeat(16)) } });
    expect(replyOf(await b.agent.receive(ask, "100.64.0.66")).body.refused).toMatch(/already pairing or paired/);
    expect(b.agent.model.peers["mac-a"]).toMatchObject({ pairing: "paired", key: a.key.key });
  });
});

// The owner's flows: a MacBook pairs with a box that asks first, and sends it a whole-Mac workspace; the person at
// the box approves it there. Each Mac's yes is its own person key's signature, made after Touch ID or its password.
describe("H1: a person's yes is a presence signature at the Mac it comes from", () => {
  async function pairedOwner() {
    const t = await two();
    const { a, b, clock } = t;
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    const code = b.agent.pairing()[0]!.code;
    expect(a.agent.confirm("taskbox-1", code, await proof(a.person!, { mac: "mac-a", on: "mac-a", action: "confirm-code", id: "taskbox-1", at: clock.now() })).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    await settle();
    expect(b.agent.model.peers["mac-a"]!.personKey).toBe(a.person!.key);
    const w = { type: "submit" as const, item: { id: "ws", kind: "host" as const, shape: "workspace" as const, memoryGB: 8, wholeMac: true } };
    expect((await a.agent.remote("taskbox-1", w)).ok).toBe(true);
    expect(b.agent.model.items.ws!.state).toBe("asking");
    return t;
  }

  test("Ask first: only the box's own person approves, with its Touch ID proof for this item; the sending Mac can't, flagged or with its own proof", async () => {
    const { a, b, clock } = await pairedOwner();
    const at = clock.now();
    // The old way: the caller says a person was there.
    const flagged = await seal(a.key, { kind: "command", from: "mac-a", to: "taskbox-1", at, body: { event: { type: "approve", id: "ws" }, person: true } });
    expect(replyOf(await b.agent.receive(flagged, "mac-a")).body.refused).toMatch(/needs a person/);
    expect((await a.agent.remote("taskbox-1", { type: "approve", id: "ws" })).ok).toBe(false);
    // The sending Mac's person, with a real proof from its own Touch ID: still not the box's person.
    for (const type of ["approve", "deny"] as const)
      expect(await a.agent.remote("taskbox-1", { type, id: "ws" }, await yes(a, type, "ws", "taskbox-1"))).toMatchObject({ ok: false, why: expect.stringMatching(/another Mac can't ask for it/) });
    // At the box: a proof for another Mac, item, action or time, or with no user-present flag, does nothing.
    const me = { mac: "taskbox-1", on: "taskbox-1", action: "approve" as const, id: "ws", at };
    for (const wrong of [{ ...me, on: "taskbox-2" }, { ...me, id: "other" }, { ...me, action: "deny" as const }, { ...me, at: at - 10 * 60_000 }])
      expect(b.agent.local({ type: "approve", id: "ws" }, await proof(b.person!, wrong)).ok).toBe(false);
    expect(b.agent.local({ type: "approve", id: "ws" }, { ...me, sig: await testKey(0, "taskbox-person").sign("x") }).ok).toBe(false);
    expect(b.agent.local({ type: "approve", id: "ws" }).ok).toBe(false);
    expect(b.agent.model.items.ws!.state).toBe("asking");
    expect(b.agent.local({ type: "approve", id: "ws" }, await proof(b.person!, me)).ok).toBe(true);
    expect(b.agent.model.items.ws).toMatchObject({ approvedBy: "taskbox-1" });
    expect(b.agent.model.items.ws!.state).not.toBe("asking");
  });

  test("a host job asking on the box shows its person the exact command, private ones too; nothing else gets one", async () => {
    const { a, b } = await pairedOwner();
    const job = (id: string, priv = false) => ({ type: "submit" as const, item: { id, kind: "host" as const, shape: "job" as const, memoryGB: 4, ...(priv ? { private: true } : {}) } });
    expect((await a.agent.remote("taskbox-1", job("h1"), undefined, { command: ["make", "it's here", "a;b"] })).ok).toBe(true);
    expect((await a.agent.remote("taskbox-1", job("h2", true), undefined, { command: ["rm", "-rf", "x".repeat(COMMAND_SHOWN)] })).ok).toBe(true);
    const shown = Object.fromEntries(b.agent.view().needsYou.filter((n) => n.id).map((n) => [n.id, n.command]));
    expect(shown.h1).toBe(`make 'it'\\''s here' 'a;b'`);
    expect(shown.h2).toStartWith("rm -rf xxx");
    expect(shown.h2).toEndWith("… (7 more characters)");
    expect(shown.ws).toBeUndefined(); // a workspace runs no command
    // The Mac that sent them sees the box's asking items without a command.
    expect(a.agent.view().needsYou.every((n) => n.command === undefined)).toBe(true);
    expect(commandLine(undefined)).toBe("");
  });

  test("removing taskbox and denying need the person's proof, even from the Mac's own socket", async () => {
    const { a, b, clock } = await pairedOwner();
    const box = b.agent.model.self.name;
    expect(b.agent.local({ type: "deny", id: "ws" }).ok).toBe(false);
    expect(a.agent.local({ type: "remove" })).toMatchObject({ ok: false, why: expect.stringMatching(/Touch ID or the Mac's password/) });
    expect(b.agent.local({ type: "deny", id: "ws" }, await proof(b.person!, { mac: box, on: box, action: "deny", id: "ws", at: clock.now() })).ok).toBe(true);
    expect(a.agent.local({ type: "remove", now: true }, await proof(a.person!, { mac: "mac-a", on: "mac-a", action: "remove", id: "mac-a", at: clock.now() })).ok).toBe(true);
  });

  test("a person key in this account's files is never taken: a planted key file and an earlier version's pin are ignored, and the pin is dropped", async () => {
    const clock = new FakeClock();
    const a = mac("mac-a", { clock, person: null });
    const planted = personKey();
    mkdirSync(join(a.dir, "state", "key"), { recursive: true });
    writeFileSync(join(a.dir, "state", "key", "person.pub"), `${planted.key}\n`);
    writeFileSync(join(a.dir, "state", "state.json"), `${JSON.stringify({ v: 1, model: stored(create({ name: "mac-a", uid: 501 }, "4.0.0")), shell: { ...freshShell(), person: planted.key } })}\n`);
    await a.agent.start({ loop: false });
    installed(a.agent, { vm: false, host: false, github: false, noSecrets: false, ask: false });
    expect((a.agent.shell as { person?: string }).person).toBeUndefined();
    expect(readFileSync(join(a.dir, "state", "state.json"), "utf8")).not.toContain(planted.key);
    const remove = (k: typeof planted) => proof(k, { mac: "mac-a", on: "mac-a", action: "remove", id: "mac-a", at: clock.now() });
    expect(a.agent.local({ type: "remove", now: true }, await remove(planted))).toMatchObject({ ok: false, why: expect.stringMatching(/open Taskbox on mac-a once/) });
    // The key the app gives is the one that counts.
    const k = personKey();
    (a.agent.d as { person?: () => string }).person = () => k.key;
    expect(a.agent.local({ type: "remove", now: true }, await remove(planted)).ok).toBe(false);
    expect(a.agent.local({ type: "remove", now: true }, await remove(k)).ok).toBe(true);
  });

  test("a changed person key approves nothing here, and Needs you says to accept it in the app", async () => {
    const { a, clock } = await two();
    a.agent.model.facts.failing = ["person-key"];
    const r = a.agent.local({ type: "remove", now: true }, await proof(a.person!, { mac: "mac-a", on: "mac-a", action: "remove", id: "mac-a", at: clock.now() }));
    expect(r).toMatchObject({ ok: false, why: say("person.key-changed", { mac: "mac-a" }) });
    expect(a.agent.view().needsYou).toContainEqual(expect.objectContaining({ mac: "mac-a", action: say("app.accept-key") }));
    a.agent.model.facts.failing = [];
    expect(a.agent.local({ type: "remove", now: true }, await proof(a.person!, { mac: "mac-a", on: "mac-a", action: "remove", id: "mac-a", at: clock.now() })).ok).toBe(true);
  });
});

describe("approval gap: no Mac's socket stands for a person", () => {
  test("a Mac whose app hasn't made its approval key yet approves, denies, removes and pairs nothing, and says to open Taskbox", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net, person: null });
    const b = mac("taskbox-1", { clock, net });
    // mac-a offers nothing: with no approval key, nothing that lowers a setting can be said yes to there.
    for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent, m === a ? { vm: false, host: false, github: false, noSecrets: false, ask: false } : OFFERS);
    expect(a.agent.local({ type: "set-offers", offers: OFFERS })).toMatchObject({ ok: false, code: "needs-person" });
    for (const c of [{ type: "approve" as const, id: "w" }, { type: "deny" as const, id: "w" }, { type: "remove" as const }]) {
      const r = a.agent.local(c);
      expect(r).toMatchObject({ ok: false, why: expect.stringMatching(/open Taskbox on mac-a once/) });
      // A signature by some other key is no way round it.
      expect(a.agent.local(c, await proof(personKey(), { mac: "mac-a", on: "mac-a", action: c.type, id: c.type === "remove" ? "mac-a" : "w", at: clock.now() })).ok).toBe(false);
    }
    expect(a.agent.model.items.w).toBeUndefined();
    expect(await a.agent.pair("taskbox-1")).toMatchObject({ ok: false, why: expect.stringMatching(/open Taskbox on this Mac once/) });
    const ask = await seal(b.key, { kind: "pair-ask", from: "taskbox-1", to: "mac-a", at: clock.now(), key: b.key.key, body: { commit: commit(b.key.key, "00".repeat(16)), person: b.person!.key } });
    expect(replyOf(await a.agent.receive(ask, "100.64.0.3")).body.refused).toMatch(/mac-a has no approval key yet: open Taskbox on mac-a once/);
    // Once the app has made it, it is read and used.
    const k = personKey();
    (a.agent.d as { person?: () => string }).person = () => k.key;
    expect(a.agent.local({ type: "remove", now: true }, await proof(k, { mac: "mac-a", on: "mac-a", action: "remove", id: "mac-a", at: clock.now() })).ok).toBe(true);
  });

  test("a pair-ask with no approval key is refused before anything is pending", async () => {
    const { clock, a, b } = await two();
    const ask = await seal(a.key, { kind: "pair-ask", from: "mac-a", to: "taskbox-1", at: clock.now(), key: a.key.key, body: { commit: commit(a.key.key, "00".repeat(16)) } });
    expect(replyOf(await b.agent.receive(ask, "100.64.0.2")).body.refused).toMatch(/no approval key/);
    expect(b.agent.model.peers["mac-a"]).toBeUndefined();
  });

  test("a box takes no paired Mac's approval, whoever's key signs it; its own socket's word is nothing", async () => {
    const { a, b, clock } = await two();
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "taskbox-1", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    await settle();
    expect((await a.agent.remote("taskbox-1", { type: "submit", item: { id: "ws", kind: "host", shape: "workspace", memoryGB: 8, wholeMac: true } })).ok).toBe(true);
    // The box's own key signing for mac-a, mac-a's own yes, or the box's socket with no proof: refused.
    expect((await a.agent.remote("taskbox-1", { type: "approve", id: "ws" }, await proof(b.person!, { mac: "mac-a", on: "taskbox-1", action: "approve", id: "ws", at: clock.now() }))).ok).toBe(false);
    expect((await a.agent.remote("taskbox-1", { type: "approve", id: "ws" }, await yes(a, "approve", "ws", "taskbox-1"))).ok).toBe(false);
    expect(b.agent.local({ type: "approve", id: "ws" }).ok).toBe(false);
    expect(b.agent.model.items.ws!.state).toBe("asking");
    expect(b.agent.local({ type: "approve", id: "ws" }, await yes(b, "approve", "ws")).ok).toBe(true);
  });
});

describe("H2: a job's code is sent with it, never a path on the box", () => {
  test("a peer's job naming a host path, or code it never sent, is refused; bytes that don't match their size and hash are dropped; good bytes land in the item's folder", async () => {
    const { a, b } = await two();
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "taskbox-1", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    await settle();
    const job = (id: string) => ({ type: "submit" as const, item: { id, kind: "linux" as const, shape: "job" as const, memoryGB: 2 } });
    const image = "ghcr.io/cirruslabs/ubuntu:latest";
    const bytes = Buffer.from("a tar archive");
    const source = { commit: "abc1234", size: bytes.length, sha256: sha256(bytes) };
    // The old shape: a path on the box.
    const path = await a.agent.remote("taskbox-1", job("p1"), undefined, { image, command: ["true"], source: { archive: "/Users/builder/.ssh/id_ed25519", commit: "abc1234" } });
    expect(path.ok).toBe(false);
    // Code never sent.
    expect(await a.agent.remote("taskbox-1", job("p2"), undefined, { image, command: ["true"], source })).toMatchObject({ ok: false, why: expect.stringMatching(/didn't send the code/) });
    // Other bytes under the same name: refused at the upload, nothing staged.
    const stage = (body: Buffer) => {
      const inc = a.agent.incoming("mac-a", source.size, source.sha256);
      if (typeof inc === "string") throw new Error(inc);
      inc.write(body);
      return inc.finish();
    };
    expect(stage(Buffer.from("other bytes!!"))).toMatch(/sha256/);
    expect(await a.agent.forward("taskbox-1", source.sha256, source.size)).toMatchObject({ ok: false });
    expect(await a.agent.remote("taskbox-1", job("p3"), undefined, { image, command: ["true"], source })).toMatchObject({ ok: false });
    expect(b.agent.model.items.p1 ?? b.agent.model.items.p2 ?? b.agent.model.items.p3).toBeUndefined();
    // The real bytes, staged here and streamed there beside a signed message naming them.
    expect(stage(bytes)).toBeUndefined();
    expect(await a.agent.forward("taskbox-1", source.sha256, source.size)).toEqual({ ok: true });
    expect((await a.agent.remote("taskbox-1", job("p4"), undefined, { image, command: ["true"], source })).ok).toBe(true);
    expect(readFileSync(join(b.dir, "state", "items", "p4", SOURCE_FILE))).toEqual(bytes);
  });

  test("an upload whose bytes don't match what its signed message names is refused at the box", async () => {
    const { clock, a, b } = await two();
    const r = await a.agent.pair("taskbox-1");
    if (!r.ok) throw new Error(r.why);
    (await confirm(a, "taskbox-1", b.agent.pairing()[0]!.code));
    (await confirm(b, "mac-a", r.code));
    await settle();
    const bytes = Buffer.from("the real code");
    const env = await seal(a.key, { kind: "upload", from: "mac-a", to: "taskbox-1", at: clock.now(), body: { size: bytes.length, sha256: sha256(bytes) } });
    async function* body(b: Buffer) {
      yield new Uint8Array(b);
    }
    expect(replyOf(await b.agent.receiveUpload(env, body(Buffer.from("forged code!!")))).body.refused).toMatch(/sha256/);
    // An unpaired Mac's upload is refused before a byte is kept.
    const evil = testKey();
    const forged = await seal(evil, { kind: "upload", from: "mac-c", to: "taskbox-1", at: clock.now(), body: { size: bytes.length, sha256: sha256(bytes) } });
    expect(replyOf(await b.agent.receiveUpload(forged, body(bytes))).body.refused).toMatch(/isn't paired/);
    expect(existsSync(join(b.dir, "state", "uploads", "mac-c"))).toBe(false);
  });
});

describe("secrets leave the disk once delivered", () => {
  test("payload.json loses its secrets when the work runs", async () => {
    const { a } = await two();
    expect(a.agent.local({ type: "submit", item: { id: "s1", kind: "linux", shape: "job", memoryGB: 2, secrets: true } }, undefined, { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["x"], secrets: { TOKEN: "s3cret" } }).ok).toBe(true);
    const file = join(a.dir, "state", "items", "s1", "payload.json");
    expect(readFileSync(file, "utf8")).toContain("s3cret");
    a.agent.apply({ type: "tick" });
    await settle();
    expect(a.agent.model.items.s1!.state).toBe("running");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain("s3cret");
  });
});


describe("M1: a job's image is a registry reference, never a VM on this Mac", () => {
  test("local Tart VM names are refused for jobs and services; registry tags and digests are taken", async () => {
    const { orderProblem } = await import("../src/shell/work/order.ts");
    const { serveOrderOf } = await import("../src/shell/work/serve.ts");
    for (const image of ["my-dev-vm", "taskbox-selftest-1", "ubuntu", "ubuntu:latest", "-rf/x:1", "ghcr.io/a/b"]) {
      expect(orderProblem({ command: [], image }, true)).toMatch(/registry reference/);
      expect(serveOrderOf({ image })).toMatch(/registry reference/);
    }
    for (const image of ["ghcr.io/cirruslabs/ubuntu:latest", `ghcr.io/cirruslabs/macos-tahoe-base@sha256:${"a".repeat(64)}`, "registry.example.com:5000/team/img:v1.2"]) {
      expect(orderProblem({ command: [], image }, true)).toBeUndefined();
      expect(serveOrderOf({ image })).toEqual({ image });
    }
  });
});

describe("the app's contract with the agent", () => {
  test("a yes the person here must give comes back as needs-person, which SetupView.swift and Person.setOffers act on", async () => {
    const clock = new FakeClock();
    const a = mac("m", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent, { vm: false, host: false, github: false, noSecrets: false, ask: false });
    expect(a.agent.local({ type: "set-up-again", account: { uid: 1, guid: "g", name: "n" }, boundAccountGone: true })).toMatchObject({ ok: false, code: "needs-person" });
    expect(a.agent.local({ type: "set-offers", offers: OFFERS })).toMatchObject({ ok: false, code: "needs-person" });
    const sources = ["SetupView.swift", "Actions.swift"].map((f) => readFileSync(join(import.meta.dir, "..", "app", "Sources", f), "utf8"));
    for (const swift of sources) expect(swift).toContain('r.code == "needs-person"');
    expect(sources.join("\n")).not.toMatch(/hasPrefix\(/);
  });
});
