// An agent workspace's screen on the box: asked for by the agent, given only by an approver's signed
// approve with --screen, open only while the workspace is ready or saving,
// as a desktop session of its own pool account by Screen Sharing. The model, the guard's grant and
// revoke, the handler through the real agent spool and ssh-keygen, the acts, and the controller's
// screen sharing client against a server in this test.
import { afterAll, describe, expect, test } from "bun:test";
import { createDecipheriv, createDiffieHellman, createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { rootStateOf } from "../src/core/paths.ts";
import { cardsOf } from "../src/controller/screen.ts";
import { act, appleLogin, open, VncError } from "../src/controller/vnc.ts";
import { approve, assign, find, pause, ready, request, resume, screenOpen, start } from "../src/workspace/model.ts";
import { keysOf, parseAct } from "../src/workspace/screenact.ts";
import { grantScreen, keepScreens, keyFile, keysDir, readKey, revokeScreen, writeKey } from "../src/workspace/screenkey.ts";
import { parseState } from "../src/workspace/store.ts";
import { FakeSys } from "./fake.ts";
import { tempRoot } from "./helpers.ts";
import { BOOT1, emptyState, ok, OWNER, POOL, RULES, spoolBox, T } from "./ws-helpers.ts";

const me = process.getuid!();
const LIST = ". -read /Groups/com.apple.access_screensharing GroupMembership NestedGroups";

describe("the model", () => {
  const asked = (screen: boolean) => ok(request(emptyState(), { agent: "nova", size: "light", why: "Blender scene", screen }, RULES, T));
  test("a request may ask for a screen; only approve with screen gives it, and approve without leaves none", () => {
    expect(find(asked(true), "nova-1")!.screen).toBe("asked");
    expect(find(asked(false), "nova-1")!.screen).toBeUndefined();
    const given = approve(asked(true), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T);
    expect(given.ok && find(given.state, "nova-1")!.screen).toBe("granted");
    const none = approve(asked(true), { name: "nova-1", size: "light", by: OWNER, pool: POOL }, RULES, T);
    expect(none.ok && find(none.state, "nova-1")!.screen).toBeNull();
    expect(none.ok && none.said).toContain("with no screen");
    expect(approve(asked(false), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T)).toMatchObject({ ok: false, code: "usage" });
  });
  test("the screen is open only while ready or saving, never for the person's own Whole, and a resume keeps the grant", () => {
    let s = ok(approve(asked(true), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T));
    expect(screenOpen(find(s, "nova-1")!)).toBe(false);
    s = ok(ready(start(assign(s, POOL, T).state, RULES, T).state, "nova-1", BOOT1, T));
    expect(screenOpen(find(s, "nova-1")!)).toBe(true);
    s = ok(pause(s, { name: "nova-1" }, RULES, T));
    expect(screenOpen(find(s, "nova-1")!)).toBe(true);
    const paused = { ...s, workspaces: s.workspaces.map((w) => ({ ...w, state: "paused" as const, saveAskedAt: null, pausedBy: "owner" as const })) };
    expect(screenOpen(find(paused, "nova-1")!)).toBe(false);
    expect(find(ok(resume(paused, { name: "nova-1", by: OWNER, pool: POOL }, T)), "nova-1")!.screen).toBe("granted");
    expect(screenOpen({ screen: "granted", state: "ready", own: true })).toBe(false);
  });
  test("the state file keeps the screen, and refuses a value it doesn't know", () => {
    const back = parseState(JSON.stringify(asked(true)));
    expect(back.kind === "ok" && find(back.state, "nova-1")!.screen).toBe("asked");
    const bad = JSON.parse(JSON.stringify(asked(true)));
    bad.workspaces[0].screen = "console";
    expect(parseState(JSON.stringify(bad)).kind).toBe("bad");
  });
});

describe("the acts", () => {
  test("words parse to acts, and anything else is refused", () => {
    expect(parseAct(["shot"])).toEqual({ do: "shot" });
    expect(parseAct(["click", "1", "2"], true)).toEqual({ do: "click", x: 1, y: 2, double: true });
    expect(parseAct(["move", "1", "2"])).toEqual({ do: "move", x: 1, y: 2 });
    expect(parseAct(["type", 'print("$HOME")'])).toEqual({ do: "type", text: 'print("$HOME")' });
    for (const bad of [[], ["shot", "x"], ["click", "1"], ["click", "1", "99999"], ["key", "cmd+cmd+s"], ["key", "hyper+s"], ["key", "constructor"], ["rclick", "1", "2"], ["scroll", "down"], ["type", "a\u0000b"], ["rm", "-rf"]]) expect("why" in parseAct(bad)).toBe(true);
    expect("why" in parseAct(["move", "1", "2"], true)).toBe(true);
  });
  test("keys are X keysyms: Command is Meta, and a combo names its modifiers", () => {
    expect(keysOf("cmd+s")).toEqual({ mods: [0xffe7], key: 0x73 });
    expect(keysOf("return")).toEqual({ mods: [], key: 0xff0d });
    expect(keysOf("ctrl+alt+f5")).toEqual({ mods: [0xffe3, 0xffe9], key: 0xffc2 });
  });
});

describe("the grant and the revoke", () => {
  function sys(members: string[] = [], names: string[] = []) {
    const keyed = new Set(names.flatMap((n) => [`${n} AuthenticationAuthority`, `${n} ShadowHashData`]));
    const s = new FakeSys();
    const calls: { line: string; stdin?: string }[] = [];
    s.responders.push((cmd, args) => {
      const line = [cmd, ...args].join(" ");
      if (cmd === "/usr/bin/dscl" && args.join(" ") === LIST) return { code: 0, stdout: `GroupMembership: ${members.join(" ")}\nNestedGroups: ABCDEFAB-CDEF-ABCD-EFAB-CDEF00000050\n`, stderr: "" };
      if (cmd === "/usr/bin/dscl" && args[1] === "-read") return keyed.has(`${args[2]!.slice(7)} ${args[3]}`) ? { code: 0, stdout: `${args[3]}: ;ShadowHash;\n`, stderr: "" } : { code: 0, stdout: `No such key: ${args[3]}\n`, stderr: "" };
      if (cmd === "/usr/bin/dscl" && args[1] === "-delete") {
        keyed.delete(`${args[2]!.slice(7)} ${args[3]}`);
        calls.push({ line });
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "/usr/bin/dscl" || cmd === "/usr/sbin/dseditgroup") {
        calls.push({ line });
        return { code: 0, stdout: "", stderr: "" };
      }
      return undefined;
    });
    const run = s.run.bind(s);
    s.run = async (cmd, args, o) => {
      if (cmd === "/usr/bin/dscl" && args.length === 1) calls.push({ line: [cmd, ...args].join(" "), stdin: typeof o?.stdin === "string" ? o.stdin : undefined });
      return cmd === "/usr/bin/dscl" && args.length === 1 ? { code: 0, stdout: "", stderr: "" } : run(cmd, args, o);
    };
    return { s, calls };
  }
  test("the grant puts the account on Screen Sharing's list, then sets its password on dscl's stdin, never on a command line", async () => {
    const { s, calls } = sys();
    expect(await grantScreen(s, "taskbox-ws1", "a".repeat(24))).toBeUndefined();
    expect(calls.map((c) => c.line)).toEqual(["/usr/sbin/dseditgroup -o edit -a taskbox-ws1 -t user com.apple.access_screensharing", "/usr/bin/dscl ."]);
    expect(calls[1]!.stdin).toBe(`passwd /Users/taskbox-ws1 ${"a".repeat(24)}\n`);
    expect(calls.some((c) => c.line.includes("a".repeat(24)))).toBe(false);
    expect(await grantScreen(s, "admin", "a".repeat(24))).toBeDefined();
    expect(await grantScreen(s, "taskbox-ws1", "short")).toBeDefined();
  });
  test("the guard's keep revokes every account without a grant, password first, and leaves a granted one", async () => {
    const { s, calls } = sys(["taskbox-ws1", "taskbox-ws2", "pat"], ["taskbox-ws1", "taskbox-ws2"]);
    let st = ok(approve(ok(request(emptyState(), { agent: "nova", size: "light", why: "x", screen: true }, RULES, T)), { name: "nova-1", size: "light", by: OWNER, pool: POOL, screen: true }, RULES, T));
    st = ok(ready(start(assign(st, POOL, T).state, RULES, T).state, "nova-1", BOOT1, T));
    expect(find(st, "nova-1")!.user).toBe("taskbox-ws1");
    const r = await keepScreens(s, st, POOL);
    expect(r.failed).toEqual([]);
    expect(calls.map((c) => c.line)).toEqual(["/usr/bin/dscl . -delete /Users/taskbox-ws2 AuthenticationAuthority", "/usr/bin/dscl . -delete /Users/taskbox-ws2 ShadowHashData", "/usr/bin/dscl . -create /Users/taskbox-ws2 Password *", "/usr/sbin/dseditgroup -o edit -d taskbox-ws2 -t user com.apple.access_screensharing"]);
    // With no state, nobody keeps a screen; a person on the list is never touched.
    calls.length = 0;
    await keepScreens(s, undefined, POOL);
    expect(calls.some((c) => c.line.includes("taskbox-ws1"))).toBe(true);
    expect(calls.some((c) => c.line.includes("pat"))).toBe(false);
    expect(await revokeScreen(s, "pat", undefined)).toEqual({ did: [], failed: [] });
  });
  test("a key goes in root's folder at 711, the agent account's alone at 400, read back only by it", () => {
    const dir = keysDir(tempRoot());
    const id = "rq_01HZZZZZZZZZZZZZZZZZZZZZZZ";
    writeKey(dir, id, "b".repeat(24), { owner: me, reader: me, now: Date.now() });
    expect(lstatSync(dir).mode & 0o7777).toBe(0o711);
    expect(lstatSync(keyFile(dir, id)).mode & 0o7777).toBe(0o400);
    expect(readKey(dir, id, me)).toBe("b".repeat(24));
    expect(readKey(dir, id, me + 1)).toBeUndefined();
    expect(() => keyFile(dir, "../x")).toThrow();
  });
});

async function box() {
  const granted: string[] = [];
  const b = await spoolBox({
    responders: [
      (cmd, args) => {
        if (cmd === "/usr/bin/dscl" && args.join(" ") === LIST) return { code: 0, stdout: "NestedGroups: ABCDEFAB-CDEF-ABCD-EFAB-CDEF00000050\n", stderr: "" };
        if (cmd === "/usr/sbin/dseditgroup") return (granted.push(args[3]!), { code: 0, stdout: "", stderr: "" });
        if (cmd === "/usr/bin/dscl" && args.length === 1) return { code: 0, stdout: "", stderr: "" };
        return undefined;
      },
    ],
  });
  const connect = (name: string, agent = "nova") => b.send("workspace-connect", { name, agent, proof: b.claims.proof("connect", name, b.sys.clock, b.claims.keyOf(agent)), screen: true });
  return { ...b, connect, granted };
}

describe("the guard's handlers", () => {
  test("only a signed approve with --screen gives it; a connect then sets a password for its own account, kept for the agent alone", async () => {
    const b = await box();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Blender scene", screen: true });
    expect(await b.signed("workspace.approve", { words: ["nova-1"], size: "light", screen: true })).toMatchObject({ ok: true });
    expect(await b.connect("nova-1")).toMatchObject({ ok: false, code: "denied" });
    b.toReady("nova-1");
    const r = await b.connect("nova-1");
    expect(r).toMatchObject({ ok: true, said: expect.stringContaining("taskbox-ws1") });
    expect(b.granted).toEqual(["taskbox-ws1"]);
    expect(readKey(keysDir(rootStateOf(b.p).dir), r.id, me)).toMatch(/^[A-Za-z0-9]{24}$/);
  });
  test("no screen without a grant, or for another agent's key", async () => {
    const b = await box();
    await b.send("workspace-request", { agent: "nova", size: "light", why: "Blender scene", screen: true });
    await b.signed("workspace.approve", { words: ["nova-1"], size: "light" });
    b.toReady("nova-1");
    expect(await b.connect("nova-1")).toMatchObject({ ok: false, code: "denied" });
    expect(await b.connect("nova-1", "vega")).toMatchObject({ ok: false });
    expect(b.granted).toEqual([]);
  });
});

// A screen sharing server, as macOS's answers the login taskbox uses: 4 by 2 pixels, one account.
const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));
async function fakeScreen(o: { user: string; password: string }) {
  const events: number[][] = [];
  const dh = createDiffieHellman(512);
  const prime = dh.getPrime();
  const pub = dh.generateKeys();
  const server = createServer((s: Socket) => {
    let buf = Buffer.alloc(0);
    let step = 0;
    s.write("RFB 003.889\n");
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (step === 0 && buf.length >= 12) {
          buf = buf.subarray(12);
          s.write(Buffer.from([2, 2, 30]));
          step = 1;
        } else if (step === 1 && buf.length >= 1) {
          buf = buf.subarray(1);
          const head = Buffer.alloc(4);
          head.writeUInt16BE(2, 0);
          head.writeUInt16BE(prime.length, 2);
          s.write(Buffer.concat([head, prime, Buffer.concat([Buffer.alloc(prime.length - pub.length), pub])]));
          step = 2;
        } else if (step === 2 && buf.length >= 128 + prime.length) {
          const secret = dh.computeSecret(buf.subarray(128, 128 + prime.length));
          const full = Buffer.concat([Buffer.alloc(prime.length - secret.length), secret]);
          const dec = createDecipheriv("aes-128-ecb", createHash("md5").update(full).digest(), null);
          dec.setAutoPadding(false);
          const plain = Buffer.concat([dec.update(buf.subarray(0, 128)), dec.final()]);
          const field = (b: Buffer) => b.subarray(0, b.indexOf(0)).toString();
          buf = buf.subarray(128 + prime.length);
          const good = field(plain.subarray(0, 64)) === o.user && field(plain.subarray(64)) === o.password;
          s.write(Buffer.from([0, 0, 0, good ? 0 : 1]));
          if (!good) return void s.end();
          step = 3;
        } else if (step === 3 && buf.length >= 1) {
          buf = buf.subarray(1);
          const init = Buffer.alloc(24);
          init.writeUInt16BE(4, 0);
          init.writeUInt16BE(2, 2);
          s.write(init);
          step = 4;
        } else if (step === 4 && buf.length >= 1) {
          const t = buf[0]!;
          const len = t === 0 ? 20 : t === 2 ? 8 : t === 3 ? 10 : t === 4 ? 8 : t === 5 ? 6 : -1;
          if (len < 0 || buf.length < len) return;
          const m = buf.subarray(0, len);
          buf = buf.subarray(len);
          if (t === 4) events.push([4, m[1]!, m.readUInt32BE(4)]);
          if (t === 5) events.push([5, m[1]!, m.readUInt16BE(2), m.readUInt16BE(4)]);
          if (t === 3) {
            // One rect, raw: a red pixel first, the rest black.
            const px = Buffer.alloc(4 * 2 * 4);
            px[2] = 255;
            const head = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 4, 0, 2, 0, 0, 0, 0]);
            s.write(Buffer.concat([head, px]));
          }
        } else return;
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { events, dial: (h: string) => createConnection({ host: h, port }) };
}

describe("the controller's screen sharing client", () => {
  test("logs in with the account's name and password, and a shot is a BMP of the frame, top row first", async () => {
    const f = await fakeScreen({ user: "taskbox-ws1", password: "p".repeat(24) });
    const v = await open({ host: "127.0.0.1", user: "taskbox-ws1", password: "p".repeat(24), dial: f.dial });
    expect([v.width, v.height]).toEqual([4, 2]);
    const b = (await act(v, { do: "shot" })).bmp!;
    v.close();
    expect([b.subarray(0, 2).toString(), b.readInt32LE(18), b.readInt32LE(22), b.readUInt16LE(28), b.length]).toEqual(["BM", 4, -2, 32, 54 + 32]);
    expect([...b.subarray(54, 58)]).toEqual([0, 0, 255, 0]);
  });
  test("a double click moves, then presses and lets go twice; a combo holds its modifiers around the key", async () => {
    const f = await fakeScreen({ user: "taskbox-ws1", password: "p".repeat(24) });
    const v = await open({ host: "127.0.0.1", user: "taskbox-ws1", password: "p".repeat(24), dial: f.dial });
    await act(v, { do: "click", x: 3, y: 1, double: true });
    await act(v, { do: "key", combo: "cmd+s" });
    v.close();
    expect(f.events).toEqual([
      [5, 0, 3, 1],
      [5, 1, 3, 1],
      [5, 0, 3, 1],
      [5, 1, 3, 1],
      [5, 0, 3, 1],
      [4, 1, 0xffe7],
      [4, 1, 0x73],
      [4, 0, 0x73],
      [4, 0, 0xffe7],
    ]);
  });
  test("a wrong password is a refused login, which the controller tells from other failures", async () => {
    const f = await fakeScreen({ user: "taskbox-ws1", password: "p".repeat(24) });
    const e = await open({ host: "127.0.0.1", user: "taskbox-ws1", password: "q".repeat(24), dial: f.dial }).catch((x) => x);
    expect(e).toBeInstanceOf(VncError);
    expect((e as VncError).auth).toBe(true);
  });
  test("the login's fields are 64 bytes each, NUL-ended, and decrypt with the shared secret", () => {
    const dh = createDiffieHellman(512);
    const pub = dh.generateKeys();
    const l = appleLogin({ generator: 2, prime: dh.getPrime(), serverKey: pub, user: "u", password: "pw" });
    const key = createHash("md5").update(dh.computeSecret(l.clientKey)).digest();
    const d = createDecipheriv("aes-128-ecb", key, null);
    d.setAutoPadding(false);
    const plain = Buffer.concat([d.update(l.cipher), d.final()]);
    expect([plain.subarray(0, 2).toString(), plain[1], plain.subarray(64, 66).toString(), plain[66]]).toEqual(["u\u0000", 0, "pw", 0]);
    expect(() => appleLogin({ generator: 2, prime: dh.getPrime(), serverKey: pub, user: "u", password: "x".repeat(64) })).toThrow();
  });
  test("a card shows the screen asked for", () => {
    const c = cardsOf("taskbox-1", { workspaces: [{ id: "nova-1", agent: "nova", state: "requested", size: "light", why: "x", screen: "asked" }, { id: "vega-2", agent: "vega", state: "requested", size: "light", why: "y" }] });
    expect(c.map((x) => x.screen)).toEqual(["asked", null]);
  });
});

