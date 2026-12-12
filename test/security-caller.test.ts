// Who may send what only Taskbox.app sends. Any process of this user reaches the agent's socket, but a person's
// yes (a proof), the answer to an ask and how the update check went are taken only from Taskbox.app, by
// the code signature of the process that connected (its audit token). The check itself is a fake here: the real
// one (security.ts codeOf) calls macOS's Security framework, which tests never touch.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FakeClock, installed, mac, offersYes, type Mac } from "./shell-kit.ts";
import { ask, type Gate, listen } from "../src/shell/socket.ts";
import { fromAppOnly, localHandler } from "../src/shell/service.ts";
import { callerCheck, TEAM_REQUIREMENT } from "../src/shell/security.ts";
import { TEAM } from "../src/shell/update/app.ts";
import { say } from "../src/copy/copy.ts";
import type { Offers } from "../src/engine/index.ts";

const SAFE: Offers = { vm: true, host: false, github: false, noSecrets: true, ask: true };

async function onSocket(a: Mac, check: Gate["check"], f: (sock: string, logs: string[]) => Promise<void>) {
  const short = mkdtempSync("/tmp/tb-caller-"); // short: the socket's path has a length limit
  const sock = join(short, "a.sock");
  const logs: string[] = [];
  const srv = listen(sock, process.getuid!(), localHandler(a.agent, {} as never, {} as never, "x"), (l) => void logs.push(l), { needs: fromAppOnly, check });
  try {
    await f(sock, logs);
  } finally {
    srv.stop(true);
    rmSync(short, { recursive: true, force: true });
  }
}

async function box() {
  const clock = new FakeClock();
  const a = mac("box", { clock });
  await a.agent.start({ loop: false });
  installed(a.agent, SAFE);
  return a;
}

describe("what only Taskbox.app sends", () => {
  test("a proof, an ask's answer and the update check's word; nothing else the CLI sends", () => {
    expect(fromAppOnly({ op: "command", event: { type: "remove" }, proof: {} })).toBe(true);
    expect(fromAppOnly({ op: "confirm", peer: "mac-a", code: "1234", proof: {} })).toBe(true);
    expect(fromAppOnly({ op: "setup", proof: {} })).toBe(true);
    expect(fromAppOnly({ op: "answer-ask", id: "x", why: "no" })).toBe(true);
    expect(fromAppOnly({ op: "update-said", state: "done" })).toBe(true);
    expect(fromAppOnly({ op: "app-said", footprint: 1, uptime: 1, pid: 1 })).toBe(true);
    for (const op of ["view", "watch", "command", "ask-person", "recheck", "setup", "pair", "macs", "upload", "logs", "quit", "update", "remove-plan"]) expect([op, fromAppOnly({ op })]).toEqual([op, false]);
  });
});

describe("the socket takes them only from Taskbox.app", () => {
  test("from anything else: refused, saying what to do, logged, and nothing changes; other requests still answer", async () => {
    const a = await box();
    const tokens: (Uint8Array | undefined)[] = [];
    await onSocket(a, (t) => (tokens.push(t), "it isn't signed by taskbox's developer (OSStatus -67050)"), async (sock, logs) => {
      const want = { ...SAFE, host: true };
      const yes = offersYes(a.agent, want)!;
      const refused = { ok: false, why: say("socket.not-taskbox", { why: "it isn't signed by taskbox's developer (OSStatus -67050)" }) };
      expect(await ask(sock, { op: "command", event: { type: "set-offers", offers: want }, proof: yes })).toMatchObject(refused);
      expect(await ask(sock, { op: "answer-ask", id: "x", proof: yes })).toMatchObject(refused);
      expect(await ask(sock, { op: "update-said", state: "done" })).toMatchObject(refused);
      expect(await ask(sock, { op: "app-said", footprint: 3e9, uptime: 60, pid: 42 })).toMatchObject(refused);
      expect(a.agent.telemetry.app).toBeUndefined();
      expect(a.agent.model.settings.offers).toEqual(SAFE);
      expect(logs.filter((l) => l.startsWith("refused "))).toHaveLength(4);
      expect(logs[0]).toContain("refused command from a process that isn't Taskbox.app");
      // The CLI's own requests don't need it.
      expect(await ask(sock, { op: "view" })).toMatchObject({ ok: true, name: "box" });
      expect(await ask(sock, { op: "command", event: { type: "pause" } })).toMatchObject({ ok: true });
    });
    // Each connection's audit token, as the kernel kept it: 32 bytes.
    expect(tokens).toHaveLength(4);
    for (const t of tokens) expect(t?.length).toBe(32);
  });

  test("from Taskbox.app: the request goes on to the engine, which still checks the proof", async () => {
    const a = await box();
    await onSocket(a, () => undefined, async (sock) => {
      const want = { ...SAFE, host: true };
      expect(await ask(sock, { op: "command", event: { type: "set-offers", offers: want }, proof: offersYes(a.agent, want) })).toMatchObject({ ok: true });
      expect(a.agent.model.settings.offers).toMatchObject(want);
      // A proof for something else is still refused, by the engine.
      expect(await ask(sock, { op: "command", event: { type: "set-offers", offers: { ...want, noSecrets: false } }, proof: offersYes(a.agent, want) })).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    });
  });

  test("a check that can't run refuses, as one that says no does", async () => {
    const a = await box();
    await onSocket(a, () => {
      throw new Error("Security framework unavailable");
    }, async (sock) => {
      expect(await ask(sock, { op: "update-said", state: "done" })).toMatchObject({ ok: false, why: say("socket.not-taskbox", { why: "Security framework unavailable" }) });
      expect(await ask(sock, { op: "view" })).toMatchObject({ ok: true });
    });
  });
});

describe("Taskbox.app, by code signature", () => {
  const APP = "/Applications/Taskbox.app";
  const token = new Uint8Array(32);
  const at = (path: string) => (t: Uint8Array, req: string) => (expect([t, req]).toEqual([token, TEAM_REQUIREMENT]), { path });

  test("the app this runs inside, its main program, signed by taskbox's team", () => {
    expect(TEAM_REQUIREMENT).toContain(`certificate leaf[subject.OU] = "${TEAM}"`);
    expect(TEAM_REQUIREMENT).toStartWith("anchor apple generic");
    for (const p of [APP, `${APP}/Contents/MacOS/Taskbox`]) expect([p, callerCheck(APP, "release", at(p))(token)]).toEqual([p, undefined]);
  });

  test("taskbox's own code elsewhere or its CLI (BUN_BE_BUN runs any code as it), unsigned code, an unknown caller, or no app: refused, saying why", () => {
    expect(callerCheck(APP, "release", at(`${APP}/Contents/Helpers/taskbox`))(token)).toBe(say("security.elsewhere", { path: `${APP}/Contents/Helpers/taskbox`, app: APP }));
    expect(callerCheck(APP, "release", at("/Users/x/Downloads/Taskbox.app"))(token)).toBe(say("security.elsewhere", { path: "/Users/x/Downloads/Taskbox.app", app: APP }));
    expect(callerCheck(APP, "release", () => ({ why: "not signed" }))(token)).toBe("not signed");
    expect(callerCheck(APP, "release", at(APP))(undefined)).toBe(say("security.no-token"));
    expect(callerCheck("", "release", at(APP))(token)).toBe(say("key.no-app"));
  });

  test("a dev build's app is the explicit stand-in: nothing is checked", () => {
    expect(callerCheck("", "stand-in", () => ({ why: "never asked" }))(undefined)).toBeUndefined();
  });
});
