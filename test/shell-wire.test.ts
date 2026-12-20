// The pieces under the network and the background process: signatures, the pairing code, the socket's peer
// check, the LaunchAgent's plist, and the state file.
import { machineId } from "../src/engine/index.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { commit, code, open, seal } from "../src/shell/wire.ts";
import { verify } from "../src/shell/keys.ts";
import { ask, listen, peerUid, request } from "../src/shell/socket.ts";
import { startViaApp, unregisterViaApp } from "../src/shell/launchagent.ts";
import { urlOf } from "../src/shell/net.ts";
import { tailscaleNetwork } from "../src/shell/tailnet.ts";
import { FakeClock, testKey, id } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

describe("signatures and messages", () => {
  test("a device key's signature verifies in process, and only over its own bytes and key", async () => {
    const k = testKey();
    const sig = await k.sign("hello");
    expect(verify(k.key, "hello", sig)).toBe(true);
    expect(verify(k.key, "hellO", sig)).toBe(false);
    expect(verify(testKey().key, "hello", sig)).toBe(false);
  });

  test("open takes a message only for this Mac, in time, signed by the key named for its sender", async () => {
    const c = new FakeClock();
    const k = testKey();
    const e = await seal(k, { kind: "status", from: machineId(k.key), to: id("mac-b"), at: c.now(), body: {} });
    // The sender is the id of the key that signs: another name for it is refused.
    const named = await seal(k, { kind: "status", from: id("mac-a"), to: id("mac-b"), at: c.now(), body: {} });
    expect(open(named, id("mac-b"), c.now(), () => k.key).ok).toBe(false);
    expect(open(e, id("mac-b"), c.now(), () => k.key).ok).toBe(true);
    expect(open(e, id("mac-c"), c.now(), () => k.key).ok).toBe(false);
    expect(open(e, id("mac-b"), c.now() + 5 * 60_000 + 1, () => k.key).ok).toBe(false);
    expect(open(e, id("mac-b"), c.now(), () => undefined).ok).toBe(false);
    expect(open(e, id("mac-b"), c.now(), () => testKey().key).ok).toBe(false);
    expect(open({ m: "{}", s: "" }, id("mac-b"), c.now(), () => k.key).ok).toBe(false);
  });
});

describe("the pairing code", () => {
  test("six digits, the same from either side, and different for any other key or nonce", () => {
    const a = { key: "key-a", nonce: "n1" };
    const b = { key: "key-b", nonce: "n2" };
    expect(code(a, b)).toMatch(/^\d{6}$/);
    expect(code(a, b)).toBe(code(b, a));
    expect(code({ ...a, key: "key-m" }, b)).not.toBe(code(a, b));
    expect(code(a, { ...b, nonce: "n3" })).not.toBe(code(a, b));
  });

  test("the commit binds the asker to its nonce before it sees the other's", () => {
    expect(commit("key-a", "n1")).toBe(commit("key-a", "n1"));
    expect(commit("key-a", "n1")).not.toBe(commit("key-a", "n2"));
    expect(commit("key-a", "n1")).not.toBe(commit("key-b", "n1"));
  });
});

describe("the local socket", () => {
  test("the same user gets in; the socket is the user's own, in a 0700 folder", async () => {
    const dir = mkdtempSync("/tmp/tbs-");
    try {
      const path = join(dir, "s", "agent.sock");
      const seen: unknown[] = [];
      const srv = listen(path, process.getuid!(), async (req, write, end) => {
        seen.push(req);
        write({ ok: true, echo: req.op });
        end();
      }, () => {});
      expect(statSync(join(dir, "s")).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(await ask(path, { op: "view" })).toEqual({ ok: true, echo: "view" });
      srv.stop(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("another uid is closed unanswered", async () => {
    const dir = mkdtempSync("/tmp/tbs-");
    try {
      const path = join(dir, "agent.sock");
      const logs: string[] = [];
      const srv = listen(path, process.getuid!() + 1, async (_r, write) => write({ ok: true }), (l) => logs.push(l));
      const got: unknown[] = [];
      await request(path, { op: "view" }, (v) => void got.push(v));
      expect(got).toEqual([]);
      expect(logs[0]).toMatch(/refused a local connection from uid \d+/);
      srv.stop(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("peer credentials can't be read from no socket", () => {
    expect(peerUid(undefined)).toBeUndefined();
    expect(peerUid(-1)).toBeUndefined();
  });

  test("a path longer than macOS allows says so", () => {
    expect(() => listen(`/tmp/${"x".repeat(120)}/agent.sock`, 0, async () => {}, () => {})).toThrow(/longer than macOS allows/);
  });

  test("a watch streams until the client stops", async () => {
    const dir = mkdtempSync("/tmp/tbs-");
    try {
      const path = join(dir, "agent.sock");
      const srv = listen(path, process.getuid!(), async (_r, write) => {
        write({ n: 1 });
        write({ n: 2 });
        return () => {};
      }, () => {});
      const got: number[] = [];
      await request(path, { op: "watch" }, (v) => {
        got.push(v.n as number);
        return got.length < 2;
      });
      expect(got).toEqual([1, 2]);
      srv.stop(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the LaunchAgent, registered only by the app", () => {
  test("the app's plist: as the user, in their GUI session only, restarted by launchd after a crash but not after Quit, run from the app", () => {
    const p = readFileSync(join(import.meta.dir, "../app/is.seams.taskbox.agent.plist"), "utf8");
    expect(p).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>");
    expect(p).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(p).toContain("<key>RunAtLoad</key><true/>");
    expect(p).toContain("<key>BundleProgram</key><string>Contents/Helpers/taskbox</string>");
    expect(p).toContain("<string>agent</string>");
    expect(p).not.toContain("UserName");
  });

  test("the CLI starts it by opening the app, and Remove unregisters it through a new instance of the app", async () => {
    const calls: string[][] = [];
    const run = async (argv: string[]) => (calls.push(argv), { code: 0, stdout: "", stderr: "", timedOut: false, tooBig: false });
    const app = tmp("app-");
    try {
      expect(await startViaApp({ run, app })).toEqual({ ok: true });
      await unregisterViaApp({ run, app }, () => {});
      expect(calls).toEqual([["/usr/bin/open", "-g", "-j", app], ["/usr/bin/open", "-n", "-g", "-j", app, "--args", "--remove"]]);
      const logs: string[] = [];
      await unregisterViaApp({ run, app: join(app, "gone") }, (l) => logs.push(l));
      expect(calls.length).toBe(2);
      expect(logs[0]).toContain("isn't there");
      expect(await startViaApp({ run, app: join(app, "gone") })).toEqual({ ok: false, why: expect.stringContaining("install taskbox from its pkg") });
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});

describe("addresses", () => {
  const tailscale = tailscaleNetwork({ run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false }), now: () => 0 });
  test("only tailnet addresses: host and host:port become a URL on taskbox's port; anything else is refused", async () => {
    expect(await urlOf("100.64.0.2", tailscale.allows)).toBe("http://100.64.0.2:47821");
    expect(await urlOf("100.100.1.9:9000", tailscale.allows)).toBe("http://100.100.1.9:9000");
    expect(urlOf("192.168.1.20", tailscale.allows)).rejects.toThrow(/taskbox doesn.t talk to/);
    expect(urlOf("127.0.0.1:9000", tailscale.allows)).rejects.toThrow(/taskbox doesn.t talk to/);
    expect(urlOf("[fd7a::5]:9000", tailscale.allows)).rejects.toThrow(/isn't a Mac's name/);
    expect(await urlOf("127.0.0.1:9000", () => true)).toBe("http://127.0.0.1:9000");
  });
});
