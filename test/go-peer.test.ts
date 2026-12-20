// A TypeScript Mac and a Go Mac on the two ends of the protocol, both ways (stage 3 of the Go port): envelopes,
// TLS statements and the pairing code each side makes, the other reads; and over real sockets, each side's
// transport reaches the other's listener, on Tailscale's plain path and on the direct path's post-quantum TLS, read
// off the wire. The Go side is go/cmd/peertest, built in CI (TASKBOX_GO_PEERTEST); without it these are skipped.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineId } from "../src/engine/index.ts";
import { httpTransport, serve } from "../src/shell/net.ts";
import { boundKey, makeIdentity, statementOf } from "../src/shell/tls.ts";
import { code, commit, type Envelope, open, seal } from "../src/shell/wire.ts";
import type { Agent } from "../src/shell/agent.ts";
import { testKey } from "./shell-kit.ts";
import { relay, X25519MLKEM768 } from "./tls-relay.ts";

const GO = process.env.TASKBOX_GO_PEERTEST;
const run = (args: string[], o: { stdin?: string; trust?: string; seed?: string } = {}) => {
  const r = Bun.spawnSync([GO!, ...args], { stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]), env: { PEERTEST_TRUST: o.trust ?? "", PEERTEST_SEED: o.seed ?? "" } });
  if (r.exitCode !== 0) throw new Error(`peertest ${args[0]}: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString()) as Record<string, any>;
};
const loop = (ip: string) => ip === "127.0.0.1";
const clock = { timeout: (ms: number) => AbortSignal.timeout(ms) };

describe.skipIf(!GO)("a Go Mac and a TypeScript Mac read each other's words", () => {
  test("Go seals and TypeScript opens; TypeScript seals and Go opens; a changed byte is refused both ways", async () => {
    const ts = testKey();
    const me = machineId(ts.key);
    const g = run(["seal", me]);
    const o = open(g.envelope, me, Date.now(), () => g.key);
    expect(o).toMatchObject({ ok: true, m: { kind: "status", from: g.machine, to: me, body: { from: "go", text: "héllo ✓ <&>" } } });
    const changed = { ...g.envelope, m: (g.envelope as Envelope).m.replace("go", "GO") };
    expect(open(changed, me, Date.now(), () => g.key)).toMatchObject({ ok: false, code: "untrusted-key" });

    const goMe = g.machine as string;
    const e = await seal(ts, { kind: "command", from: me, to: goMe, at: Date.now(), body: { type: "pause", n: 1.5, s: "é" } });
    const now = String(Date.now());
    expect(run(["open", goMe, now, ts.key], { stdin: JSON.stringify(e) })).toEqual({ ok: true, code: "", kind: "command", from: me, body: { type: "pause", n: 1.5, s: "é" } });
    expect(run(["open", goMe, now, ts.key], { stdin: JSON.stringify({ ...e, m: e.m.replace("pause", "PAUSE") }) })).toMatchObject({ ok: false, code: "untrusted-key" });
    expect(run(["open", goMe, String(Date.now() + 5 * 60_000 + 1000), ts.key], { stdin: JSON.stringify(e) })).toMatchObject({ ok: false, code: "clock" });
    expect(run(["open", machineId(testKey().key), now, ts.key], { stdin: JSON.stringify(e) })).toMatchObject({ ok: false, code: "not-for-here" });
  });

  test("a TLS statement made on either side binds on the other, and only its own certificate", async () => {
    const id = makeIdentity(Date.now());
    const g = run(["seal", "machine_00000000000000000000000000000000", id.der]);
    expect(boundKey(g.statement, g.machine, id.der)).toBe(g.key);
    expect(boundKey(g.statement, g.machine, makeIdentity(Date.now()).der)).toBeUndefined();

    const ts = testKey();
    const st = await statementOf(ts, machineId(ts.key), id.der, Date.now());
    expect(run(["bound", machineId(ts.key), id.der], { stdin: JSON.stringify(st) })).toEqual({ key: ts.key, cert: id.der });
    expect(run(["bound", machineId(ts.key), makeIdentity(Date.now()).der], { stdin: JSON.stringify(st) })).toEqual({ key: "", cert: id.der });
  });

  test("the pairing code and commit are the same digits on both builds", () => {
    for (const [ka, na, kb, nb] of [["key-a", "n1", "key-b", "n2"], ["key-b", "n2", "key-a", "n1"], [testKey().key, "aa", testKey().key, "bb"]] as const) {
      expect(run(["code", ka, na, kb, nb])).toEqual({ code: code({ key: ka, nonce: na }, { key: kb, nonce: nb }), commit: commit(ka, na) });
    }
  });
});

describe.skipIf(!GO)("a TypeScript Mac reaches a Go Mac's listener", () => {
  for (const direct of [false, true]) {
    test(direct ? "on the direct path: first contact pins the certificate the statement binds, X25519MLKEM768 only" : "on Tailscale's plain path", async () => {
      const ts = testKey();
      const me = machineId(ts.key);
      const p = Bun.spawn([GO!, "serve", ...(direct ? ["--tls"] : [])], { stdin: "pipe", stdout: "pipe", env: { PEERTEST_TRUST: ts.key } });
      const dir = mkdtempSync(join(tmpdir(), "go-peer-"));
      try {
        const reader = p.stdout.getReader();
        const first = new TextDecoder().decode((await reader.read()).value);
        const g = JSON.parse(first.split("\n")[0]!) as { port: number; der: string; key: string; machine: string };
        const wire = direct ? await relay(g.port) : undefined;
        const at = `127.0.0.1:${wire?.port ?? g.port}`;
        const t = httpTransport(clock, loop, direct ? loop : () => false);
        let saw: { cert?: string; at: string } | undefined;
        const hello = (await t.hello(at, 10_000, (cert, where) => (saw = { cert, at: where }))) as Record<string, unknown>;
        expect(hello).toMatchObject({ ok: true, machine: g.machine, key: g.key, direct });
        expect(saw).toEqual({ cert: direct ? g.der : undefined, at });
        if (direct) {
          expect(boundKey(hello.statement, g.machine, saw!.cert!)).toBe(g.key);
          expect({ offered: wire!.offered(), picked: wire!.picked() }).toEqual({ offered: { type: 1, groups: [X25519MLKEM768] }, picked: { type: 2, groups: [X25519MLKEM768] } });
        }
        const cert = direct ? g.der : undefined;
        const reply = (raw: unknown) => open(raw, me, Date.now(), () => g.key);
        const e = await seal(ts, { kind: "status", from: me, to: g.machine, at: Date.now(), body: { from: "ts" } });
        expect(reply(await t.post(at, e, 10_000, cert))).toMatchObject({ ok: true, m: { kind: "reply", re: JSON.parse(e.m).id, body: { ok: true, kind: "status", body: { from: "ts" } } } });

        const bytes = Buffer.alloc(3 << 20, 7);
        const src = join(dir, "code.tar");
        writeFileSync(src, bytes);
        const sha = createHash("sha256").update(bytes).digest("hex");
        const up = await seal(ts, { kind: "upload", from: me, to: g.machine, at: Date.now(), body: { size: bytes.length, sha256: sha } });
        expect(reply(await t.upload(at, up, src, 30_000, cert))).toMatchObject({ ok: true, m: { body: { ok: true, size: bytes.length, sha256: sha } } });

        const got = join(dir, "got.tar");
        const down = await seal(ts, { kind: "outputs", from: me, to: g.machine, at: Date.now(), body: { id: "job-1" } });
        expect(reply(await t.download(at, down, got, 30_000, cert))).toMatchObject({ ok: true, m: { body: { ok: true } } });
        expect(readFileSync(got, "utf8")).toBe("outputs from Go");

        // A key Go doesn't trust is refused by the Go side, in the words and code TypeScript's would use.
        const stranger = testKey();
        const bad = await seal(stranger, { kind: "status", from: machineId(stranger.key), to: g.machine, at: Date.now(), body: {} });
        expect(await t.post(at, bad, 10_000, cert)).toMatchObject({ ok: false, code: "untrusted-key" });
        wire?.close();
      } finally {
        p.stdin.end();
        p.kill();
        await p.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe.skipIf(!GO)("a Go Mac reaches a TypeScript Mac's listener", () => {
  for (const direct of [false, true]) {
    test(direct ? "on the direct path: first contact pins the certificate the statement binds, X25519MLKEM768 only" : "on Tailscale's plain path", async () => {
      const ts = testKey();
      const me = machineId(ts.key);
      const id = direct ? makeIdentity(Date.now()) : undefined;
      const statement = id ? await statementOf(ts, me, id.der, Date.now()) : undefined;
      const dir = mkdtempSync(join(tmpdir(), "go-peer-"));
      // Go's key, from a seed both sides know, as pairing would have pinned it.
      const seed = createHash("sha256").update(`go-peer ${Date.now()} ${Math.random()}`).digest("hex");
      const goKey = run(["key"], { seed }).key as string;
      const keyOf = () => goKey;
      const sealReply = (to: string, re: string, body: Record<string, unknown>) => seal(ts, { kind: "reply", from: me, to, at: Date.now(), re, body });
      // The four calls net.ts serve makes of the agent, answered as the agent's peers would: opened, then sealed.
      const agent = {
        hello: (d: boolean) => ({ ok: true, machine: me, key: ts.key, direct: d, ...(statement ? { statement } : {}) }),
        receive: async (raw: unknown) => {
          const o = open(raw, me, Date.now(), keyOf);
          return o.ok ? sealReply(o.m.from, o.m.id, { ok: true, kind: o.m.kind, body: o.m.body }) : { ok: false, why: o.why, code: o.code };
        },
        receiveUpload: async (raw: unknown, body: AsyncIterable<Uint8Array>) => {
          const o = open(raw, me, Date.now(), keyOf);
          if (!o.ok) return { ok: false, why: o.why, code: o.code };
          const h = createHash("sha256");
          let size = 0;
          for await (const b of body) (size += b.length), h.update(b);
          return sealReply(o.m.from, o.m.id, { ok: true, size, sha256: h.digest("hex") });
        },
        receiveDownload: async (raw: unknown) => {
          const o = open(raw, me, Date.now(), keyOf);
          if (!o.ok) return { reply: { ok: false, why: o.why, code: o.code } };
          const file = join(dir, "outputs.tar");
          writeFileSync(file, "outputs from TypeScript");
          return { reply: await sealReply(o.m.from, o.m.id, { ok: true }), file };
        },
      };
      const s = serve(agent as unknown as Agent, { hostname: "127.0.0.1", port: 0, allow: loop, ...(id ? { tls: id } : {}) });
      const wire = direct ? await relay(s.port!) : undefined;
      try {
        const at = `127.0.0.1:${wire?.port ?? s.port}`;
        const p = Bun.spawn([GO!, "dial", at, ...(direct ? ["direct"] : [])], { stdout: "pipe", stderr: "pipe", env: { PEERTEST_TRUST: ts.key, PEERTEST_SEED: seed } });
        const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        expect({ exit, err }).toEqual({ exit: 0, err: "" });
        const g = JSON.parse(out);
        expect(g.key).toBe(goKey);
        expect(g.hello).toMatchObject({ ok: true, machine: me, key: ts.key, direct });
        expect(g.saw).toEqual({ cert: direct ? id!.der : "", at });
        if (direct) {
          expect(g.bound).toBe(ts.key);
          expect({ offered: wire!.offered(), picked: wire!.picked() }).toEqual({ offered: { type: 1, groups: [X25519MLKEM768] }, picked: { type: 2, groups: [X25519MLKEM768] } });
        }
        expect(g.post).toEqual({ ok: true, code: "", kind: "reply", body: { ok: true, kind: "status", body: { from: "go" } } });
        expect(g.upload).toEqual({ ok: true, code: "", kind: "reply", body: { ok: true, size: 3 << 20, sha256: g.sent } });
        expect(g.download).toEqual({ ok: true, code: "", kind: "reply", body: { ok: true } });
        expect(g.bytes).toBe("outputs from TypeScript");
      } finally {
        wire?.close();
        s.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
