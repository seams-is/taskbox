// The person gate on this Mac's own settings: anything at the agent's socket (the CLI, a script, malware running
// as this user) may make the Mac safer, but lowering a safety setting (an offer turned on, No secrets, Ask first
// or Private turned off, a cap raised) needs the person here, by a proof Workshop.app signs after Touch ID or the
// Mac's password. The proof names the settings, so a yes to one change is no yes to another. A paired Mac can't
// change them at all. The command line asks Workshop, which asks the person; it never stands for them.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { confirm, FakeClock, installed, mac, Net, offersYes, personYes, proof, settle, type Mac } from "./shell-kit.ts";
import { installed as engineInstalled, WHOLE_MAC as WHOLE } from "./engine-kit.ts";
import { ask, listen } from "../src/shell/socket.ts";
import { localHandler } from "../src/shell/service.ts";
import { ASK_PERSON_MS } from "../src/shell/agent.ts";
import { BOTH, bothId, offersId } from "../src/shell/person.ts";
import type { Offers } from "../src/engine/index.ts";
import { cliFor } from "./cli-kit.ts";

const SAFE: Offers = { vm: true, host: false, github: false, noSecrets: true, ask: true };

async function box(offers = SAFE) {
  const clock = new FakeClock();
  const a = mac("box", { clock });
  await a.agent.start({ loop: false });
  installed(a.agent, offers);
  return { clock, a };
}

// The agent's real socket, as any process of this user reaches it.
async function onSocket(a: Mac, f: (sock: string) => Promise<void>) {
  const short = mkdtempSync("/tmp/wk-pg-"); // short: the socket's path has a length limit
  const sock = join(short, "a.sock");
  const srv = listen(sock, process.getuid!(), localHandler(a.agent, {} as never, {} as never, "x"), () => {});
  try {
    await f(sock);
  } finally {
    srv.stop(true);
    rmSync(short, { recursive: true, force: true });
  }
}

describe("lowering a safety setting needs the person here", () => {
  test("F2: Ask first, No secrets and host jobs can't be switched over the socket with no person; nothing changes", async () => {
    const { a } = await box();
    await onSocket(a, async (sock) => {
      for (const offers of [{ ...SAFE, ask: false }, { ...SAFE, noSecrets: false }, { ...SAFE, host: true }, { ...SAFE, github: true }, { vm: true, host: true, github: false, noSecrets: false, ask: false }]) {
        const r = await ask(sock, { op: "command", event: { type: "set-offers", offers } });
        expect([offers, r]).toEqual([offers, expect.objectContaining({ ok: false, code: "needs-person", why: expect.stringMatching(/needs a person at box: do it in Workshop's menu there, with Touch ID or the Mac's password/) })]);
      }
      const caps = { ...a.agent.model.settings.caps, host: 4 };
      expect(await ask(sock, { op: "command", event: { type: "set-offers", offers: SAFE, caps } })).toMatchObject({ ok: false, code: "needs-person", why: expect.stringMatching(/^Raising host jobs at once to 4/) });
      // A caller's word that a person was there counts for nothing.
      expect(await ask(sock, { op: "command", person: true, event: { type: "set-offers", by: { mac: "box", at: a.agent.now, person: true }, offers: { ...SAFE, ask: false } } })).toMatchObject({ ok: false, code: "needs-person" });
      expect(a.agent.model.settings.offers).toEqual(SAFE);
      expect(a.agent.model.settings.caps.host).toBe(1);
    });
  });

  test("raising safety needs no one: an offer off, a setting on, a cap lowered", async () => {
    const { a } = await box({ vm: true, host: true, github: true, noSecrets: false, ask: false });
    await onSocket(a, async (sock) => {
      expect(await ask(sock, { op: "command", event: { type: "set-offers", offers: { vm: false, host: false, github: false, noSecrets: true, ask: true, private: true } } })).toMatchObject({ ok: true });
      expect(await ask(sock, { op: "command", event: { type: "set-offers", offers: { vm: false, host: false, github: false, noSecrets: true, ask: true, private: true }, caps: { macos: 1, linux: 1, host: 1 } } })).toMatchObject({ ok: true });
    });
    expect(a.agent.model.settings).toMatchObject({ offers: { vm: false, host: false, github: false, noSecrets: true, ask: true, private: true }, caps: { macos: 1, linux: 1, host: 1 } });
  });

  test("the person's yes names the settings: it makes that change and no other, and only from this Mac's key", async () => {
    const { a, clock } = await box();
    const want = { ...SAFE, host: true };
    const caps = { ...a.agent.model.settings.caps, host: 2 };
    // A yes to host jobs alone isn't a yes to host jobs and a higher cap, nor to turning No secrets off.
    const yes = offersYes(a.agent, want)!;
    expect(a.agent.local({ type: "set-offers", offers: want, caps }, yes)).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.local({ type: "set-offers", offers: { ...want, noSecrets: false } }, yes)).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    // Signed by another key (malware's own), or too old: refused.
    const other = await proof(mac("x", { clock }).person!, { mac: "box", on: "box", action: "set-offers", id: offersId(want), at: clock.now() });
    expect(a.agent.local({ type: "set-offers", offers: want }, other)).toMatchObject({ ok: false, why: expect.stringMatching(/doesn't check against box's approval key/) });
    clock.t += 10 * 60_000;
    expect(a.agent.local({ type: "set-offers", offers: want }, yes)).toMatchObject({ ok: false, why: expect.stringMatching(/off by more than 5 min/) });
    expect(a.agent.model.settings.offers).toEqual(SAFE);
    // A fresh yes to exactly this change makes it.
    expect(a.agent.local({ type: "set-offers", offers: want, caps }, offersYes(a.agent, want, caps))).toMatchObject({ ok: true });
    expect(a.agent.model.settings).toMatchObject({ offers: want, caps });
  });

  test("L5: the whole-Mac account needs the person here, and the yes names the account", async () => {
    const { a } = await box();
    const studio = { uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" };
    await onSocket(a, async (sock) => {
      // Over the socket with no yes, or a caller's word: refused, and the answer says which yes it needs.
      expect(await ask(sock, { op: "command", event: { type: "set-whole-mac", account: studio } })).toMatchObject({ ok: false, code: "needs-person", person: "set-whole-mac" });
      expect(await ask(sock, { op: "command", person: true, event: { type: "set-whole-mac", by: { mac: "box", at: a.agent.now, person: true }, account: studio } })).toMatchObject({ ok: false, code: "needs-person" });
    });
    // A yes to another account, or to another action, isn't a yes to this one.
    expect(a.agent.local({ type: "set-whole-mac", account: studio }, personYes(a.agent, "set-whole-mac", "other"))).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.local({ type: "set-whole-mac", account: studio }, offersYes(a.agent, SAFE))).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.local({ type: "set-whole-mac" }, personYes(a.agent, "set-whole-mac", "studio"))).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.model.settings.wholeMac).toBeUndefined();
    // The person's yes to exactly this account sets it; clearing it takes a yes to none.
    expect(a.agent.local({ type: "set-whole-mac", account: studio }, personYes(a.agent, "set-whole-mac", "studio"))).toMatchObject({ ok: true });
    expect(a.agent.model.settings.wholeMac).toEqual(studio);
    expect(a.agent.local({ type: "set-whole-mac" }, personYes(a.agent, "set-whole-mac", "none"))).toMatchObject({ ok: true });
  });

  test("setup's one yes to both: each gate takes its own part, nothing else takes it, and a pass sets both", async () => {
    const { a } = await box();
    const studio = { uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" };
    const want = { ...SAFE, host: true };
    const both = personYes(a.agent, BOTH, bothId(want, "studio"))!;
    // Not for other settings, another account, or any other action.
    expect(a.agent.local({ type: "set-offers", offers: { ...want, ask: false } }, both)).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.local({ type: "set-whole-mac", account: { ...studio, name: "other" } }, both)).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.local({ type: "set-whole-mac" }, both)).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(a.agent.local({ type: "set-up-again", account: studio, boundAccountGone: false } as never, both)).toMatchObject({ ok: false });
    // Each part, with the same yes.
    expect(a.agent.local({ type: "set-offers", offers: want }, both)).toMatchObject({ ok: true });
    expect(a.agent.local({ type: "set-whole-mac", account: studio }, both)).toMatchObject({ ok: true });
    expect(a.agent.model.settings).toMatchObject({ offers: want, wholeMac: studio });
  });

  test("L5: the engine itself takes the whole-Mac account only with the person's yes", () => {
    const b = engineInstalled();
    b.no({ type: "set-whole-mac", by: b.me(false), account: WHOLE }, /choosing the whole-Mac account needs a person at/);
    expect(b.m.settings.wholeMac).toEqual(WHOLE);
  });

  test("a paired Mac can't change this Mac's settings, even with its own person's yes", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("the-box", { clock, net });
    for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent, SAFE);
    const r = await a.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "the-box", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    await settle();
    const want = { ...SAFE, host: true, ask: false };
    const yes = await proof(a.person!, { mac: "mac-a", on: "the-box", action: "set-offers", id: offersId(want), at: clock.now() });
    expect(await a.agent.remote("the-box", { type: "set-offers", offers: want }, yes)).toMatchObject({ ok: false });
    expect(b.agent.model.settings.offers).toEqual(SAFE);
  });
});

describe("the command line asks Workshop for the person's yes", () => {
  test("workshop offer host waits for Workshop: the person says yes and it's made; host jobs at once the same way", async () => {
    const { a } = await box();
    const c = cliFor(a.agent);
    expect(await c.go("offer", "vm,host,no-secrets,ask")).toBe(0);
    expect(c.out.join("\n")).toMatch(/This needs you: Workshop on box asks for Touch ID or the Mac's password/);
    expect(a.agent.model.settings.offers.host).toBe(true);
    expect(await c.go("offer", "--host-jobs", "3")).toBe(0);
    expect(a.agent.model.settings.caps.host).toBe(3);
    expect(c.out.at(-1)).toBe("Host jobs at once: 3");
    // Lowering it again asks nobody.
    const quiet = cliFor(a.agent, { app: false });
    expect(await quiet.go("offer", "--host-jobs", "1")).toBe(0);
    expect(quiet.out.join("\n")).not.toMatch(/needs you/);
    expect(a.agent.model.settings.caps.host).toBe(1);
    expect(await quiet.go("offer", "--host-jobs", "0")).toBe(1);
    expect(quiet.out.at(-1)).toMatch(/--host-jobs takes a whole number, 1 or more/);
  });

  test("the person says no, or nobody answers in 2 minutes: nothing changes, and it says why", async () => {
    const { a, clock } = await box();
    const ask = a.agent.askPerson({ type: "set-offers", offers: { ...SAFE, host: true } });
    const asking = a.agent.asking!;
    expect(asking.event).toMatchObject({ type: "set-offers" });
    expect(a.agent.answerAsk(asking.id, undefined, "Touch ID or the password wasn't given, so nothing was done.")).toMatchObject({ ok: false });
    expect(await ask).toMatchObject({ ok: false, why: "not changed: Touch ID or the password wasn't given, so nothing was done." });
    expect(a.agent.asking).toBeUndefined();
    const late = a.agent.askPerson({ type: "set-offers", offers: { ...SAFE, host: true } });
    await clock.advance(ASK_PERSON_MS);
    expect(await late).toMatchObject({ ok: false, why: expect.stringMatching(/nobody answered in Workshop on box within 2 minutes, so nothing changed/) });
    expect(a.agent.asking).toBeUndefined();
    expect(a.agent.model.settings.offers).toEqual(SAFE);
  });

  test("a newer ask ends the one before; an answer to an old ask makes nothing; only a change of settings is asked", async () => {
    const { a } = await box();
    const first = a.agent.askPerson({ type: "set-offers", offers: { ...SAFE, host: true } });
    const firstId = a.agent.asking!.id;
    const second = a.agent.askPerson({ type: "set-offers", offers: { ...SAFE, github: true } });
    expect(await first).toMatchObject({ ok: false, why: expect.stringMatching(/another change was asked for after this one/) });
    // The yes to the first, arriving late, isn't taken for the second.
    expect(a.agent.answerAsk(firstId, offersYes(a.agent, { ...SAFE, host: true }))).toMatchObject({ ok: false, why: expect.stringMatching(/isn't waiting any more/) });
    // A yes to other settings than the ask's is refused, and ends the ask.
    expect(a.agent.answerAsk(a.agent.asking!.id, offersYes(a.agent, { ...SAFE, host: true }))).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(await second).toMatchObject({ ok: false });
    expect(a.agent.model.settings.offers).toEqual(SAFE);
    expect(await a.agent.askPerson({ type: "remove" })).toMatchObject({ ok: false, code: "bad-request" });
  });
});
