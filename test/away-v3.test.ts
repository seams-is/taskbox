// check --away's v3 rows (src/awaychecks.ts): the guard's beat and the broker's, lasting changes
// waiting at the box, the tailnet name, the power-loss history and the IP-KVM, each from fakes.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brokerBeatRow, confirmRow, guardBeatRow, kvmRow, powerHistoryRow, powerLosses, tailnetRow } from "../src/awaychecks.ts";
import { type Config, paths } from "../src/config.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { raise, updatePending } from "../src/core/pending.ts";
import { rootPaths, STALE_MS, writeBeat } from "../src/guardwatch.ts";
import { FakeSys } from "./fake.ts";
import { CFG, testBox } from "./helpers.ts";

const me = process.getuid!();

function box(o: { uid?: number; cfg?: Partial<Config> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "away3-"));
  const p = paths(root, testBox());
  const sys = new FakeSys();
  mkdirSync(dirname(p.guardState), { recursive: true });
  mkdirSync(rootStateOf(p).dir, { recursive: true });
  const ts = { out: "" };
  sys.responders.push((cmd, args) => {
    if (cmd === p.tailscale && args[1] === "status") return { code: 0, stdout: ts.out, stderr: "" };
    if (cmd === "/usr/bin/id" && args[1] === "_taskboxgh") return { code: 0, stdout: `${me}\n`, stderr: "" };
    return undefined;
  });
  const c = { sys, cfg: { ...CFG, ...(o.cfg ?? {}) } as Config, paths: p, uid: o.uid ?? me, serviceUid: me, rootUid: me };
  const mono = () => sys.clock + sys.monoOffset;
  return { c, root, p, sys, ts, mono };
}

describe("the guard's beat and the broker's", () => {
  test("the guard: FAIL with no beat, no guardwatch, a stale beat, or guardwatch given up", async () => {
    const b = box();
    const w = rootPaths(b.root);
    const row = async () => (await guardBeatRow(b.c)).status;
    expect(await row()).toBe("FAIL");
    // A fresh beat, but no guardwatch to restart it when stuck.
    writeBeat(w.guardBeat, { boot: b.sys.bootUuid, mono: b.mono() - 5_000, pid: 9, at: b.sys.now() }, me);
    expect(await row()).toBe("FAIL");
    mkdirSync(dirname(w.plist), { recursive: true });
    writeFileSync(w.plist, "<plist/>");
    expect(await row()).toBe("OK");
    writeBeat(w.guardBeat, { boot: b.sys.bootUuid, mono: b.mono() - STALE_MS - 1_000, pid: 9, at: b.sys.now() }, me);
    expect(await row()).toBe("FAIL");
    // guardwatch gave up: the fix is at the box.
    writeBeat(w.guardBeat, { boot: b.sys.bootUuid, mono: b.mono() - 5_000, pid: 9, at: b.sys.now() }, me);
    writeFileSync(w.record, JSON.stringify({ boot: b.sys.bootUuid, seen: {}, restarts: {}, gaveUp: { "local.taskbox.guard": true } }));
    expect(await guardBeatRow(b.c)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("taskbox update") });
  });

  test("the broker: SKIP until its LaunchDaemon is installed, then its own account's beat", async () => {
    const b = box();
    const w = rootPaths(b.root);
    expect((await brokerBeatRow(b.c)).status).toBe("SKIP");
    mkdirSync(dirname(w.brokerPlist), { recursive: true });
    writeFileSync(w.brokerPlist, "<plist/>");
    expect((await brokerBeatRow(b.c)).status).toBe("FAIL");
    mkdirSync(dirname(w.brokerBeat), { recursive: true });
    writeBeat(w.brokerBeat, { boot: b.sys.bootUuid, mono: b.mono() - 1_000, pid: 9, at: b.sys.now() }, me);
    expect((await brokerBeatRow(b.c)).status).toBe("OK");
    b.sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/id" && args[1] === "_taskboxgh" ? { code: 1, stdout: "", stderr: "no such user" } : undefined));
    expect((await brokerBeatRow(b.c)).status).toBe("FAIL");
  });
});

describe("lasting changes waiting for confirm", () => {
  test("none is OK; one live is a FAIL to do at the box; one past its 24 hours doesn't count", async () => {
    const b = box();
    expect((await confirmRow(b.c)).status).toBe("OK");
    const at = { wall: b.sys.now(), mono: b.mono(), boot: b.sys.bootUuid };
    await updatePending(rootStateOf(b.p).pending, { rootUid: me }, (s) => {
      const r = raise(s, { kind: "approver-add", subject: "approvers", shows: ["the key SHA256:abc"], actor: "approver (signed, key 3f9a)", payload: { k: 1 } }, at);
      if (!r.ok) throw new Error(r.why);
      return { state: r.state, out: undefined };
    });
    expect(await confirmRow(b.c)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("taskbox confirm") });
    b.sys.clock += 25 * 3_600_000;
    expect((await confirmRow(b.c)).status).toBe("OK");
  });
});

describe("the tailnet name and the KVM", () => {
  const status = (peers: Record<string, unknown> = {}) => JSON.stringify({ BackendState: "Running", Self: { DNSName: "taskbox-1.example-tailnet.ts.example." }, CurrentTailnet: { Name: "example-tailnet" }, Peer: peers });
  test("the box's name in its tailnet, the one its settings give it, for root and the service account only", async () => {
    const b = box();
    b.ts.out = status();
    expect((await tailnetRow(b.c)).status).toBe("OK");
    b.ts.out = status().replace("taskbox-1.", "mac-mini.");
    expect((await tailnetRow(b.c)).status).toBe("FAIL");
    expect((await tailnetRow(box({ uid: me + 1 }).c)).status).toBe("SKIP");
  });

  test("the KVM: online, with its tag; each way it isn't names what to do", async () => {
    const kvm = { restartPlan: "kvm", kvm: { tailnetName: "box-kvm", tag: "tag:kvm" } };
    expect((await kvmRow(box().c)).status).toBe("SKIP");
    expect((await kvmRow(box({ cfg: { away: { restartPlan: "kvm" } } as never }).c)).status).toBe("FAIL");
    const b = box({ cfg: { away: kvm } as never });
    const seen = async (peers?: Record<string, unknown>) => ((b.ts.out = status(peers)), (await kvmRow(b.c)).status);
    expect(await seen()).toBe("FAIL");
    expect(await seen({ a: { HostName: "box-kvm", Online: true, Tags: [] } })).toBe("FAIL");
    expect(await seen({ a: { HostName: "box-kvm", Online: false, Tags: ["tag:kvm"] } })).toBe("FAIL");
    expect(await seen({ a: { HostName: "box-kvm", Online: true, Tags: ["tag:kvm"] } })).toBe("OK");
  });
});

describe("the power-loss history", () => {
  const now = Date.parse("2031-03-26T12:00:00Z");
  const log = [
    "2031-03-20 03:12:44 +0000 Shutdown Cause        \tShutdown Cause: 0",
    "2031-03-21 09:00:00 +0000 Shutdown Cause        \tShutdown Cause: 5",
    "2031-03-22 10:00:00 +0100 Shutdown Cause        \tShutdown Cause: -128",
    "2031-01-01 10:00:00 +0000 Shutdown Cause        \tShutdown Cause: 0",
    "2031-03-24 10:00:00 +0000 Sleep  \tEntering Sleep state",
  ].join("\n");
  test("the last 30 days' unexpected shutdowns, never one asked for", () => {
    expect(powerLosses(log, now)).toEqual([Date.parse("2031-03-20T03:12:44Z"), Date.parse("2031-03-22T09:00:00Z")]);
  });
  test("a WARN, never a FAIL; an unreadable log is SKIP", async () => {
    const b = box();
    b.sys.clock = now;
    let out = { code: 0, stdout: log, stderr: "" };
    b.sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/pmset" && args[1] === "log" ? out : undefined));
    expect(await powerHistoryRow(b.c)).toMatchObject({ status: "WARN", detail: expect.stringContaining("2 ") });
    out = { code: 0, stdout: "", stderr: "" };
    expect((await powerHistoryRow(b.c)).status).toBe("OK");
    out = { code: 1, stdout: "", stderr: "" };
    expect((await powerHistoryRow(b.c)).status).toBe("SKIP");
  });
});

describe("source failures counted", () => {
  test("each failed read once, however many slots ask; at sourceFailures in a row the row fails, status says so, and one event; a good read clears it", async () => {
    const { sourceStep, sourceWords } = await import("../src/sourcefail.ts");
    const { sourceRow } = await import("../src/awaychecks.ts");
    const { writeLoopState } = await import("../src/loop.ts");
    const { readLoop } = await import("../src/watch.ts");
    const b = box();
    mkdirSync(b.p.projectState, { recursive: true });
    const c = { ...b.c, cfg: { ...b.c.cfg, jobsFrom: "example-org/app", actionsAppId: 4242 } as Config };
    let events = 0;
    const read = (snap: Parameters<typeof sourceStep>[1]) => {
      const s = sourceStep(readLoop(b.p.loopState), snap, 3);
      if (!s) return;
      writeLoopState(b.p, { ...s.patch });
      if (s.failing) events++;
    };
    const down = (at: number) => read({ known: false, at, why: "GitHub answered 502" });
    down(1);
    down(1);
    down(2);
    expect((await sourceRow(c)).status).toBe("OK");
    expect(sourceWords(readLoop(b.p.loopState))).toBeUndefined();
    down(Date.parse("2031-03-04T14:02:00"));
    down(Date.parse("2031-03-04T14:03:00"));
    expect(await sourceRow(c)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("4 times") });
    expect(sourceWords(readLoop(b.p.loopState))).toContain("GitHub answered 502");
    expect(events).toBe(1);
    read({ known: true, at: 9, items: [] });
    expect((await sourceRow(c)).status).toBe("OK");
    expect(sourceWords(readLoop(b.p.loopState))).toBeUndefined();
  });

});

describe("source failures classed", () => {
  test("each failed read is classed as the runner chain is; a time limit or the network otherwise", async () => {
    const { failureOf } = await import("../src/source.ts");
    const { QueueError } = await import("../src/queue.ts");
    const { classify } = await import("../src/ghfail.ts");
    const res = (status: number, headers: Record<string, string> = {}) => new Response("{}", { status, headers });
    const q = (status: number, headers?: Record<string, string>) => new QueueError("x", status, classify(res(status, headers), 0, "the queue"));
    expect(failureOf(q(401))).toEqual({ kind: "key" });
    expect(failureOf(q(404))).toEqual({ kind: "gone" });
    expect(failureOf(q(502))).toEqual({ kind: "server" });
    expect(failureOf(q(403))).toEqual({ kind: "refused" });
    expect(failureOf(q(429, { "retry-after": "600" }))).toEqual({ kind: "rate", waitMs: 600_000 });
    expect(failureOf(new DOMException("t", "TimeoutError"))).toEqual({ kind: "timeout" });
    expect(failureOf(new TypeError("fetch failed"))).toEqual({ kind: "network" });
  });

  test("a rate limit waits for GitHub's reset before the source is read again", async () => {
    const { GitHubActionsSource } = await import("../src/source.ts");
    const { QueueError } = await import("../src/queue.ts");
    const { classify } = await import("../src/ghfail.ts");
    let reads = 0;
    let limited = true;
    const src = new GitHubActionsSource(
      {
        items: async () => {
          reads++;
          if (limited) throw new QueueError("x", 429, classify(new Response("{}", { status: 429, headers: { "retry-after": "600" } }), 0, "the queue"));
          return [];
        },
      },
      30_000,
    );
    const first = await src.read(0);
    expect(first).toMatchObject({ known: false, kind: "rate", waitMs: 600_000 });
    limited = false;
    for (const t of [60_000, 300_000, 599_000]) await src.read(t);
    expect(reads).toBe(1);
    expect((await src.read(600_000)).known).toBe(true);
    expect(reads).toBe(2);
  });
});
