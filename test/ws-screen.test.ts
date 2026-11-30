// A workspace's screen: asked for by the agent, given only by an approver's signed approve with
// --screen, never by a standing rule, used only while the workspace is open, and only in its own VM.
// The model and the guard's handler through the real agent spool and ssh-keygen; the act parser, the
// guest's commands, the frames, the loop's keeper and slot hold, and the controller's side.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeRecord } from "../src/accounts.ts";
import { parse } from "../src/command.ts";
import { type Config, paths } from "../src/config.ts";
import { trustFirst, updateApprovers } from "../src/core/approvers.ts";
import { ask, type AskDeps, nonceOf } from "../src/core/asker.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { argsOf, CONTROL_NS, signedWord, statementFor, statementText, type Args } from "../src/core/statement.ts";
import { saveFrame, screenWords } from "../src/controller/screenframe.ts";
import { cardsOf } from "../src/controller/screen.ts";
import { heldOf, slotReason, type WorkspacesNow } from "../src/held.ts";
import { handlersFor } from "../src/handlers/workspace.ts";
import { requestsJob } from "../src/passes/requests.ts";
import { writePoolRecord } from "../src/pin.ts";
import { registry } from "../src/registry.ts";
import type { Proc, RunResult } from "../src/sys.ts";
import type { NetPolicy, VmInfo } from "../src/vm.ts";
import { addRule } from "../src/workspace/standing.ts";
import { workspacesNow } from "../src/workspace/hold.ts";
import { approve, assign, find, pause, ready, request, resume, screenOpen, start, type WsState } from "../src/workspace/model.ts";
import { readStateFile } from "../src/workspace/read.ts";
import { actOf, drive, frameFile, frameOf, framesDir, guestCommand, inputEvents, keeperTick, keyEvents, type KeeperDeps, newKeeperRun, parseAct, plan, readFrame, ALLOW_STEP, textOf, textWord, vmOf, wanted, writeFrame } from "../src/workspace/screenvm.ts";
import { parseState } from "../src/workspace/store.ts";
import { writeStateFile } from "../src/workspace/write.ts";
import { FakeSys } from "./fake.ts";
import { CFG, tempRoot, testBox } from "./helpers.ts";
import { keyPair, sshsig } from "./sshsig.ts";
import { BOOT1, claimKeys, emptyState, INSTALL_ID, ok, OWNER, POOL, RULES, T, verifyDeps } from "./ws-helpers.ts";

// A JPEG header with a frame of 1280 by 800, as jpegSize reads it.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Array(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00, 0x03, ...Array(12).fill(0), 0xff, 0xd9]);
const SHOT_OUT = `1280 800\n${Buffer.from(JPEG).toString("base64")}\n`;

describe("the model", () => {
  const asked = (screen: boolean) => ok(request(emptyState(), { agent: "nova", size: "light", why: "Blender scene", screen }, RULES, T));
  test("a request may ask for a screen; only approve with screen gives it, and approve without leaves none", () => {
    expect(find(asked(true), "nova-1")!.screen).toBe("asked");
    expect(find(asked(false), "nova-1")!.screen).toBeUndefined();
    const given = approve(asked(true), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T);
    expect(given.ok && find(given.state, "nova-1")!.screen).toBe("granted");
    expect(given.ok && given.said).toContain("with a screen in a VM of its own");
    const none = approve(asked(true), { name: "nova-1", size: "light", by: OWNER, pool: POOL }, RULES, T);
    expect(none.ok && find(none.state, "nova-1")!.screen).toBeNull();
    expect(none.ok && none.said).toContain("with no screen");
    expect(approve(asked(false), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T)).toMatchObject({ ok: false, code: "usage" });
  });
  test("the screen is open only while the workspace is ready or saving, and a resume keeps what was approved", () => {
    let s = ok(approve(asked(true), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T));
    expect(screenOpen(find(s, "nova-1")!)).toBe(false);
    s = start(assign(s, POOL, T).state, RULES, T).state;
    s = ok(ready(s, "nova-1", BOOT1, T));
    expect(screenOpen(find(s, "nova-1")!)).toBe(true);
    s = ok(pause(s, { name: "nova-1" }, RULES, T));
    expect(screenOpen(find(s, "nova-1")!)).toBe(true);
    const paused = { ...s, workspaces: s.workspaces.map((w) => ({ ...w, state: "paused" as const, saveAskedAt: null, pausedBy: "owner" as const })) };
    expect(screenOpen(find(paused, "nova-1")!)).toBe(false);
    expect(find(ok(resume(paused, { name: "nova-1", by: OWNER, pool: POOL }, T)), "nova-1")!.screen).toBe("granted");
    expect(screenOpen({ screen: "granted", state: "ready", own: true })).toBe(false);
  });
  test("the state file keeps the screen, and refuses a value it doesn't know", () => {
    const s = asked(true);
    const back = parseState(JSON.stringify(s));
    expect(back.kind === "ok" && find(back.state, "nova-1")!.screen).toBe("asked");
    const bad = JSON.parse(JSON.stringify(s));
    bad.workspaces[0].screen = "root";
    expect(parseState(JSON.stringify(bad)).kind).toBe("bad");
  });
});

describe("the acts", () => {
  test("words parse to acts, and anything else is refused", () => {
    expect(parseAct(["shot"])).toEqual({ do: "shot" });
    expect(parseAct(["click", "10", "20"])).toEqual({ do: "click", x: 10, y: 20, button: "left", count: 1 });
    expect(parseAct(["dclick", "1", "2"])).toEqual({ do: "click", x: 1, y: 2, button: "left", count: 2 });
    expect(parseAct(["rclick", "1", "2"])).toEqual({ do: "click", x: 1, y: 2, button: "right", count: 1 });
    expect(parseAct(["scroll", "down"])).toEqual({ do: "scroll", dy: -3, dx: 0 });
    expect(parseAct(["key", "cmd+shift+s"])).toEqual({ do: "key", combo: "cmd+shift+s" });
    expect(parseAct(["type", textWord('print("$HOME") # ok')])).toEqual({ do: "type", text: 'print("$HOME") # ok' });
    for (const bad of [[], ["shot", "x"], ["click", "1"], ["click", "-1", "2"], ["click", "1", "99999"], ["key", "cmd+cmd+s"], ["key", "hyper+s"], ["scroll", "down", "0"], ["type", "a\u0000b"], ["rm", "-rf"]]) expect("why" in parseAct(bad)).toBe(true);
    expect(textOf("b64:not base64")).toBeUndefined();
  });
  test("the spool's act is checked field by field", () => {
    expect(actOf({ do: "shot" })).toEqual({ do: "shot" });
    expect(actOf({ do: "shot", vm: "ws-other-1" })).toBeUndefined();
    expect(actOf({ do: "type", text: "x".repeat(501) })).toBeUndefined();
    expect(actOf({ do: "click", x: 1, y: 2, button: "middle", count: 1 })).toBeUndefined();
    expect(actOf({ do: "exec", cmd: ["/bin/sh"] })).toBeUndefined();
  });
  test("every printable character types as a key, and only numbers reach the guest's script", () => {
    for (let c = 0x20; c <= 0x7e; c++) expect(inputEvents({ do: "type", text: String.fromCharCode(c) }).length).toBe(3);
    expect(inputEvents({ do: "type", text: "A" })).toEqual(["k", "0", String(0x20000)]);
    expect(keyEvents("cmd+s")).toEqual([1, 0x100000]);
    expect(keyEvents("return")).toEqual([36, 0]);
    const cmd = guestCommand({ do: "type", text: "$(reboot)'; rm -rf /" });
    expect(cmd.slice(0, 5)).toEqual(["/usr/bin/sudo", "-n", "/bin/launchctl", "asuser", "501"]);
    const events = cmd.slice(cmd.indexOf("-e") + 2);
    expect(events.every((e) => /^(k|-?\d+)$/.test(e))).toBe(true);
  });
  test("a frame from the guest is checked: its size line, base64 and a JPEG header", () => {
    expect(frameOf(SHOT_OUT)).toMatchObject({ width: 1280, height: 800 });
    expect(frameOf("1280 800\nnot base64!\n")).toHaveProperty("why");
    expect(frameOf(`big\n${Buffer.from(JPEG).toString("base64")}`)).toHaveProperty("why");
    expect(frameOf(`10 10\n${Buffer.from("plain text").toString("base64")}`)).toHaveProperty("why");
  });
  test("drive runs in the workspace's own VM and nowhere else", async () => {
    const seen: string[] = [];
    const exec = async (vm: string, cmd: string[]): Promise<RunResult> => (seen.push(vm), { code: 0, stdout: cmd.includes("/bin/sh") ? SHOT_OUT : "ok", stderr: "" });
    expect(await drive(exec, "nova-3", { do: "shot" })).toMatchObject({ ok: true, frame: { width: 1280, height: 800 } });
    expect(await drive(exec, "nova-3", { do: "click", x: 1, y: 2, button: "left", count: 1 })).toMatchObject({ ok: true });
    expect(seen).toEqual(["ws-nova-3", "ws-nova-3"]);
    expect(() => vmOf("../x")).toThrow();
  });
  test("the guest's privacy step allows taskbox's tools only, in the guest's own database", () => {
    expect(ALLOW_STEP.slice(0, 4)).toEqual(["/usr/bin/sudo", "-n", "/usr/bin/sqlite3", "/Library/Application Support/com.apple.TCC/TCC.db"]);
    expect(ALLOW_STEP[4]).not.toContain("tart");
  });
});

describe("frames", () => {
  test("root's folder at 711, a 644 file per request, read back only as a plain JPEG of its owner's", () => {
    const dir = framesDir(tempRoot());
    const id = "rq_01HZZZZZZZZZZZZZZZZZZZZZZZ";
    writeFrame(dir, id, JPEG, { owner: process.getuid!(), now: Date.now() });
    expect(lstatSync(dir).mode & 0o7777).toBe(0o711);
    expect(lstatSync(frameFile(dir, id)).mode & 0o7777).toBe(0o644);
    expect(readFrame(dir, id, process.getuid!())).toMatchObject({ width: 1280, height: 800 });
    expect(readFrame(dir, id, process.getuid!() + 1)).toBeUndefined();
    expect(() => frameFile(dir, "../../etc/passwd")).toThrow();
  });
});

const me = process.getuid!();
const owner = keyPair();
const WSCFG: Config = { ...CFG, accounts: { ...CFG.accounts, workspaces: { pool: "taskbox-ws", size: 2 } } };

async function box() {
  const root = tempRoot();
  const p = paths(root, testBox());
  const s = rootStateOf(p);
  mkdirSync(s.dir, { recursive: true, mode: 0o755 });
  chmodSync(s.dir, 0o755);
  writeRecord({ chown: () => {}, rootUid: me }, p.accountsRecord, { made: { "taskbox-agent": { role: "agent", uid: me } } });
  writeFileSync(p.installId, `${INSTALL_ID}\n`, { mode: 0o444 });
  await updateApprovers(s.approvers, { rootUid: me }, (a) => trustFirst(a, owner.key, T, "screen"));
  writePoolRecord({ chown: () => {}, rootUid: me }, p.poolRecord, { made: { "taskbox-ws1": { uid: 471 }, "taskbox-ws2": { uid: 472 } }, groups: { "taskbox-ws1": { gid: 471 }, "taskbox-ws2": { gid: 472 } } });
  const sys = new FakeSys();
  sys.clock = T;
  sys.responders.push((cmd, args) => (cmd === "/usr/bin/id" && args.join(" ") === "-u taskbox-agent" ? { code: 0, stdout: `${me}\n`, stderr: "" } : undefined));
  // tart exec, as the service account: a frame for a shot, ok for input.
  const execs: string[][] = [];
  sys.responders.push((cmd, args) => {
    if (cmd !== "/usr/bin/sudo" || !args.includes("exec")) return undefined;
    execs.push(args);
    return { code: 0, stdout: args.includes("/bin/sh") ? SHOT_OUT : "ok", stderr: "" };
  });
  const handlers = handlersFor({ state: p.workspaces, rootUid: me });
  const c = { sys, cfg: WSCFG, p, log: { write: () => {} }, writer: true, rootUid: me };
  const job = requestsJob({ c, handlers, verify: verifyDeps(), chown: () => {} });
  await job();
  const d: AskDeps = { spool: s.agentSpool, outcomes: s.outcomes("agent"), nonces: s.nonces, uid: me, rootUid: me, clock: sys, sleep: () => job(), polls: 3 };
  const state = (): WsState => {
    const r = readStateFile(p.workspaces, me);
    if (r.kind !== "ok") throw new Error(`state: ${r.kind}`);
    return r.state;
  };
  const put = (st: WsState) => writeStateFile({ rootUid: me }, p.workspaces, st);
  const claims = claimKeys();
  const send = async (kind: string, body0: Record<string, unknown>) => {
    const body = kind === "workspace-request" ? await claims.request(async () => ((await nonceOf(d, "claims")) as { ok: true; nonce: string }).nonce, body0, sys.clock) : body0;
    const r = await ask(d, kind, body);
    if ("no" in r || !r.outcome) throw new Error(`no outcome: ${JSON.stringify(r)}`);
    return { ...r.outcome, id: r.id };
  };
  const signed = async (action: string, args: Args) => {
    const sub = (args.words as string[])[0]!;
    const n = ((await nonceOf(d, sub)) as { ok: true; nonce: string }).nonce;
    const st = statementFor({ box: INSTALL_ID, action, args, subject: sub, nonce: n, now: sys.clock });
    const word = signedWord(st, sshsig(owner, new TextEncoder().encode(statementText(st)), { namespace: CONTROL_NS }));
    return send("signed", { word, action, args });
  };
  const toReady = (name: string) => {
    const st = start(assign(state(), POOL, sys.clock).state, RULES, sys.clock).state;
    const r = ready(st, name, BOOT1, sys.clock);
    if (!r.ok) throw new Error(r.why);
    put({ ...r.state, boot: BOOT1, beat: sys.clock });
  };
  const screen = (name: string, act: Record<string, unknown>, agent = "nova", proof?: string) => send("workspace-screen", { name, agent, proof: proof ?? claims.proof("screen", name, sys.clock, claims.keyOf(agent)), act });
  return { p, sys, state, put, send, signed, toReady, screen, execs, claims };
}

describe("the guard's handlers", () => {
  test("approve's command line signs --screen, and its handler takes it", () => {
    const h = handlersFor({ state: "/x", rootUid: 0 });
    const p = parse(registry(), "workspace approve nova-1 --size light --screen".split(" "));
    if (!p.ok) throw new Error(p.line);
    const args = argsOf(p);
    expect(args).toMatchObject({ words: ["nova-1"], size: "light", screen: true });
    expect(h.signed.find((x) => x.action === "workspace.approve")!.check?.(args)).toBeUndefined();
  });

  test("an agent asks; only the signed approve with --screen gives it; then each act runs in ws-nova-1 alone", async () => {
    const b = await box();
    expect(await b.send("workspace-request", { agent: "nova", size: "light", why: "Blender scene", screen: true })).toMatchObject({ ok: true });
    expect(find(b.state(), "nova-1")!.screen).toBe("asked");
    expect(await b.signed("workspace.approve", { words: ["nova-1"], size: "light", screen: true })).toMatchObject({ ok: true });
    expect(find(b.state(), "nova-1")!.screen).toBe("granted");
    // Approved but not open: no act.
    expect(await b.screen("nova-1", { do: "shot" })).toMatchObject({ ok: false, code: "denied" });
    b.toReady("nova-1");
    const shot = await b.screen("nova-1", { do: "shot" });
    expect(shot).toMatchObject({ ok: true, said: expect.stringContaining("1280 by 800") });
    expect(readFrame(framesDir(rootStateOf(b.p).dir), shot.id, me)).toMatchObject({ width: 1280 });
    expect(await b.screen("nova-1", { do: "click", x: 5, y: 6, button: "left", count: 1 })).toMatchObject({ ok: true });
    expect(b.execs.map((a) => a[a.indexOf("exec") + 1])).toEqual(["ws-nova-1", "ws-nova-1"]);
    // As the service account, with nothing of the caller's environment.
    expect(b.execs[0]!.slice(0, 5)).toEqual(["-n", "-u", b.p.service, "--", "/usr/bin/env"]);
  });

  test("no act without the claim key's proof, for another agent, once used, or with no screen given", async () => {
    const b = await box();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Blender scene", screen: true });
    await b.send("workspace-request", { agent: "vega", size: "light", why: "Other work" });
    await b.signed("workspace.approve", { words: ["nova-1"], size: "light" });
    await b.signed("workspace.approve", { words: ["vega-2"], size: "light" });
    b.toReady("nova-1");
    // Approved with no --screen: none.
    expect(await b.screen("nova-1", { do: "shot" })).toMatchObject({ ok: false, code: "denied", said: expect.stringContaining("has no screen") });
    expect(find(b.state(), "nova-1")!.screen).toBeNull();
    // Another agent's key, and a proof made for connect, are refused.
    expect(await b.screen("nova-1", { do: "shot" }, "vega")).toMatchObject({ ok: false });
    expect(await b.screen("nova-1", { do: "shot" }, "nova", b.claims.proof("connect", "nova-1", b.sys.clock, b.claims.keyOf("nova")))).toMatchObject({ ok: false, code: "denied" });
    expect(b.execs).toEqual([]);
  });

  test("a body naming more than one act, or another VM, is refused before anything runs", async () => {
    const b = await box();
    const r = await b.send("workspace-screen", { name: "nova-1", agent: "nova", proof: b.claims.proof("screen", "nova-1", T, b.claims.keyOf("nova")), act: { do: "shot" }, vm: "ws-vega-2" });
    expect(r).toMatchObject({ ok: false });
    expect(b.execs).toEqual([]);
  });

  test("a standing rule never approves a request for a screen", async () => {
    const b = await box();
    const k = b.claims.keyOf("nova");
    const { fingerprint } = await import("../src/workspace/claim.ts");
    const added = addRule(emptyState(), { agent: "nova", key: fingerprint(k.pub), size: "light", window: { from: 0, to: 1439 }, expiresAt: T + 86_400_000, signedAt: T, by: OWNER }, T);
    if (!added.ok) throw new Error(added.why);
    b.put(added.state);
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Plain work" });
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Blender scene", screen: true });
    expect(b.state().workspaces.map((w) => [w.name, w.state])).toEqual([
      ["nova-1", "approved"],
      ["nova-2", "requested"],
    ]);
  });
});

describe("the loop's keeper and the slot it holds", () => {
  const view = (state: "starting" | "ready" | "paused", screen = true) => ({ size: "light" as const, state, name: "nova-1", approvedAt: T, ok: "approved", hold: { memoryMB: 8192, cpus: 2 }, ...(screen ? { screen: true as const } : {}) });
  test("an open screen workspace holds one slot from the top; without a screen it holds none", () => {
    expect(heldOf({ views: [view("ready")] }, 2)).toBe(1);
    expect(heldOf({ views: [view("starting")] }, 2)).toBe(1);
    expect(heldOf({ views: [view("ready", false)] }, 2)).toBe(0);
    expect(heldOf({ views: [view("paused")] }, 2)).toBe(0);
    expect(slotReason({ views: [view("ready")] })).toContain("screen VM of nova-1");
  });
  test("the loop's view carries the screen only once it is granted", () => {
    const s = ok(approve(ok(request(emptyState(), { agent: "nova", size: "light", why: "x", screen: true }, RULES, T)), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T));
    const w = workspacesNow({ kind: "ok", state: { ...s, beat: T } } as never, T);
    expect(w.views[0]!.screen).toBe(true);
  });
  test("plan: start what fits beside the loop's own VMs; stop what isn't wanted", () => {
    expect(plan([{ name: "a-1" }], new Set(), 1, 2, new Map(), T)).toEqual({ start: ["a-1"], stop: [] });
    expect(plan([{ name: "a-1" }], new Set(), 2, 2, new Map(), T)).toEqual({ start: [], stop: [] });
    expect(plan([], new Set(["a-1"]), 0, 2, new Map(), T)).toEqual({ start: [], stop: ["a-1"] });
    expect(plan([{ name: "a-1" }], new Set(), 0, 2, new Map([["a-1", T + 1]]), T)).toEqual({ start: [], stop: [] });
    expect(wanted({ views: [view("ready")], all: { kind: "bad", text: "x" } })).toEqual([]);
  });

  function fakeEngine() {
    const calls: string[] = [];
    let exit: (n: number) => void = () => {};
    const engine: KeeperDeps["engine"] = {
      list: async () => [{ name: "ws-old-1", image: false }, { name: "job-x", image: false }] as VmInfo[],
      clone: async (img, vm) => (calls.push(`clone ${img} ${vm}`), { code: 0, stdout: "", stderr: "" }),
      size: async (vm, cpus, mb) => (calls.push(`size ${vm} ${cpus} ${mb}`), { code: 0, stdout: "", stderr: "" }),
      start: (vm: string, net: NetPolicy): Proc => (calls.push(`start ${vm} ${net.isolatedFromBox}`), { exited: new Promise<number>((r) => (exit = r)), kill: () => calls.push(`kill ${vm}`) }),
      exec: async (vm, cmd) => (calls.push(`exec ${vm} ${cmd[2] ?? cmd[0]}`), { code: 0, stdout: "", stderr: "" }),
      stop: async (vm) => (calls.push(`stop ${vm}`), { code: 0, stdout: "", stderr: "" }),
      delete: async (vm) => (calls.push(`delete ${vm}`), { code: 0, stdout: "", stderr: "" }),
    };
    return { calls, engine, exit: (n: number) => exit(n) };
  }

  test("a pass sweeps old screen VMs, starts the open one as a job VM's clone, closes its guest, and deletes it once it isn't open", async () => {
    const e = fakeEngine();
    let views: WorkspacesNow = { views: [view("ready")] };
    let recorded = -1;
    const d: KeeperDeps = { engine: e.engine, image: "ghcr.io/cirruslabs/macos@sha256:x", defaults: { cpus: 4, memoryMB: 8192 }, net: async () => ({ block: [], isolatedFromBox: true, boxDns: true }), views: () => views, busy: () => 0, slots: 2, now: () => T, sleep: async () => {}, log: () => {}, record: (n) => (recorded = n), mono: async () => 1, mayStart: async () => undefined, checkUp: async (vm) => (e.calls.push(`checked ${vm}`), undefined) };
    const run = newKeeperRun();
    await keeperTick(d, run);
    expect(e.calls.slice(0, 2)).toEqual(["stop ws-old-1", "delete ws-old-1"]);
    expect(e.calls).toContain("clone ghcr.io/cirruslabs/macos@sha256:x ws-nova-1");
    expect(e.calls).toContain("size ws-nova-1 2 8192");
    expect(e.calls).toContain("start ws-nova-1 true");
    expect(e.calls).toContain("checked ws-nova-1");
    expect(e.calls.indexOf("checked ws-nova-1")).toBeLessThan(e.calls.findIndex((c) => c.includes("sqlite3")));
    expect(e.calls.some((c) => c.includes("job-x"))).toBe(false);
    expect(recorded).toBe(1);
    views = { views: [view("paused")] };
    await keeperTick(d, run);
    expect(e.calls.slice(-3)).toEqual(["stop ws-nova-1", "kill ws-nova-1", "delete ws-nova-1"]);
    expect(recorded).toBe(0);
  });

  test("no start while the loop's checks say wait, and a start whose checks fail is deleted", async () => {
    const e = fakeEngine();
    let wait: string | undefined = "the guard's rules went missing";
    const d: KeeperDeps = { engine: e.engine, image: "img", defaults: { cpus: 4, memoryMB: 8192 }, net: async () => ({ block: [], isolatedFromBox: true, boxDns: true }), views: () => ({ views: [view("ready")] }), busy: () => 0, slots: 1, now: () => T, sleep: async () => {}, log: () => {}, record: () => {}, mono: async () => 1, mayStart: async () => wait, checkUp: async () => "the box could reach the VM (22 open)" };
    const run = newKeeperRun();
    run.swept = true;
    await keeperTick(d, run);
    expect(e.calls).toEqual([]);
    wait = undefined;
    run.backoff.clear();
    await keeperTick(d, run);
    expect(e.calls.at(-1)).toBe("delete ws-nova-1");
    expect(e.calls.some((c) => c.includes("sqlite3"))).toBe(false);
    expect(run.vms.size).toBe(0);
  });

  test("a guest that never answers is deleted and waits before it is tried again", async () => {
    const e = fakeEngine();
    e.engine.exec = async () => ({ code: 1, stdout: "", stderr: "" });
    let now = T;
    const d: KeeperDeps = { engine: e.engine, image: "img", defaults: { cpus: 4, memoryMB: 8192 }, net: async () => ({ block: [], isolatedFromBox: true, boxDns: true }), views: () => ({ views: [view("ready")] }), busy: () => 0, slots: 1, now: () => now, sleep: async (ms) => void (now += ms), log: () => {}, record: () => {}, mono: async () => undefined, mayStart: async () => undefined, checkUp: async () => undefined };
    const run = newKeeperRun();
    await keeperTick(d, run);
    expect(e.calls.at(-1)).toBe("delete ws-nova-1");
    const n = e.calls.length;
    await keeperTick(d, run);
    expect(e.calls.length).toBe(n);
  });
});

describe("the controller", () => {
  const spec = { path: ["workspace", "screen"] };
  test("type's text goes as base64url, so the box's shell line takes it", () => {
    const words = ["workspace", "screen", "nova-1", "type", 'echo "$HOME" (x)!'];
    const out = screenWords(spec, ["nova-1", "type", 'echo "$HOME" (x)!'], words);
    expect(out[4]).toBe(textWord('echo "$HOME" (x)!'));
    expect(textOf(out[4]!)).toBe('echo "$HOME" (x)!');
    expect(screenWords(spec, ["nova-1", "shot"], ["workspace", "screen", "nova-1", "shot"])).toEqual(["workspace", "screen", "nova-1", "shot"]);
  });
  test("a frame is saved as a file of this user's, its data swapped for the path; a box's bad frame is refused", () => {
    const home = tempRoot();
    const e = { exit: 0, result: { id: "nova-1", act: "shot", frame: { type: "jpeg", width: 1, height: 1, data: Buffer.from(JPEG).toString("base64") } } } as never as Parameters<typeof saveFrame>[4];
    const r = saveFrame(spec, home, "taskbox-1", "nova-1", e);
    expect(r).toMatchObject({ width: 1280, height: 800 });
    const path = (r as { path: string }).path;
    expect(path).toBe(join(home, ".taskbox/screens/taskbox-1-nova-1.jpg"));
    expect(new Uint8Array(readFileSync(path))).toEqual(JPEG);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect((e.result as { frame: Record<string, unknown> }).frame.data).toBeUndefined();
    const bad = { exit: 0, result: { id: "nova-1", frame: { type: "jpeg", data: Buffer.from("<html>").toString("base64") } } } as never as Parameters<typeof saveFrame>[4];
    expect(saveFrame(spec, home, "taskbox-1", "nova-1", bad)).toHaveProperty("why");
    const other = { exit: 0, result: { id: "vega-2", frame: { type: "jpeg", data: Buffer.from(JPEG).toString("base64") } } } as never as Parameters<typeof saveFrame>[4];
    expect(saveFrame(spec, home, "taskbox-1", "nova-1", other)).toHaveProperty("why");
    expect(existsSync(join(home, ".taskbox/screens/taskbox-1-vega-2.jpg"))).toBe(false);
  });
  test("a card shows the screen asked for, and only such a card takes s", () => {
    const c = cardsOf("taskbox-1", { workspaces: [{ id: "nova-1", agent: "nova", state: "requested", size: "light", why: "x", screen: "asked" }, { id: "vega-2", agent: "vega", state: "requested", size: "light", why: "y" }] });
    expect(c.map((x) => x.screen)).toEqual(["asked", null]);
  });
});
