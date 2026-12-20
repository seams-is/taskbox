// Status stays small however long a Mac has run: it carries open items and the last day's finished ones, and
// the items op pages through the rest. Before, every finished item went in, and at about 2,600 the signed
// answer passed BODY_MAX: paired Macs then lost the Mac altogether.
import { describe, expect, test } from "bun:test";
import { history, type Item, KEPT_MAX, PAGE_MAX, RECENT_MAX, RECENT_MS, status } from "../src/engine/index.ts";
import { OPS } from "../src/shell/agent.ts";
import { BODY_MAX, seal } from "../src/shell/wire.ts";
import { H, installed as box, M, T0 } from "./engine-kit.ts";
import { cliFor } from "./cli-kit.ts";
import { confirm, FakeClock, installed, mac, Net, settle, testKey, id } from "./shell-kit.ts";

// As many finished jobs as a Mac keeps (B.prune).
const MANY = KEPT_MAX;

// n finished jobs, one a minute back from now, each with a reason as long as a real failure's.
function finished(n: number, now: number, from = "mac-b"): Record<string, Item> {
  const out: Record<string, Item> = {};
  for (let k = 0; k < n; k++) {
    const id = `job-${String(k).padStart(5, "0")}`;
    const since = now - k * M;
    out[id] = { id, kind: "linux", shape: "job", memoryGB: 8, state: k % 3 ? "done" : "failed", from, queuedAt: since - 10 * M, since, ran: true, startedAt: since - 9 * M, ...(k % 3 ? {} : { reason: "exit 1: the build's tests failed" }) };
  }
  return out;
}

describe("status with many closed services", () => {
  test("a month of services, 45 a day: open ones and the last day's closed ones, at most RECENT_MAX, far under BODY_MAX", async () => {
    const b = box();
    b.serve({ id: "web-open" });
    for (let k = 0; k < 45 * 30; k++) {
      const since = b.now - k * 32 * M;
      const id = `web-${k}`;
      b.m.services[id] = { id, port: 8000, memoryGB: 2, forMs: H, exit: "cloudflare-quick", state: k % 4 ? "closed" : "failed", from: "mac-b", since, startedAt: since - H, until: since, vm: `tb-${id}`, reason: "closed by mac-b" };
    }
    const s = status(b.m, b.now);
    const ids = s.services!.map((v) => v.id);
    expect(ids).toContain("web-open");
    expect(ids.length).toBe(1 + Math.min(RECENT_MAX, Math.ceil(RECENT_MS / (32 * M))));
    const env = await seal(testKey(), { kind: "reply", from: id("the-box"), to: id("mac-b"), at: b.now, re: "x", body: { protocol: 1, ops: OPS, status: s } });
    expect(env.m.length).toBeLessThan(BODY_MAX / 4);
  });
});

describe("status with many finished items", () => {
  const b = box();
  b.m.items = { ...finished(MANY, b.now), ...b.m.items };
  b.submit({ id: "job-open" });

  test(`${MANY} finished items: the signed answer is far under BODY_MAX`, async () => {
    const s = status(b.m, b.now);
    const env = await seal(testKey(), { kind: "reply", from: id("the-box"), to: id("mac-b"), at: b.now, re: "x", body: { protocol: 1, ops: OPS, status: s } });
    expect(env.m.length).toBeLessThan(BODY_MAX / 4);
  });

  test("it carries every open item, and finished ones from the last day only, newest first, at most RECENT_MAX", () => {
    const s = status(b.m, b.now);
    expect(s.items.map((i) => i.id)).toContain("job-open");
    const done = s.items.filter((i) => i.id !== "job-open");
    expect(done.length).toBe(Math.min(RECENT_MAX, RECENT_MS / M));
    expect(done.every((i) => b.now - b.m.items[i.id]!.since < RECENT_MS)).toBe(true);
    expect(s.older).toBe(MANY - done.length);
  });

  test("a day's finished items over RECENT_MAX: the newest are kept", () => {
    const s = status(b.m, b.now);
    const kept = s.items.filter((i) => i.id !== "job-open").map((i) => i.id).sort();
    expect(kept[0]).toBe("job-00000");
    expect(kept.at(-1)).toBe(`job-${String(RECENT_MAX - 1).padStart(5, "0")}`);
  });

  test("finished items older than a day are left out, open ones never", () => {
    const c = box();
    c.m.items = finished(5, c.now - 25 * H);
    c.submit({ id: "job-open" });
    const s = status(c.m, c.now);
    expect(s.items.map((i) => i.id)).toEqual(["job-open"]);
    expect(s.older).toBe(5);
    expect(status(box().m, T0).older).toBeUndefined();
  });

  test("history pages through every item once, newest first, each page under BODY_MAX", async () => {
    const seen: string[] = [];
    let before: { since: number; id: string } | undefined;
    for (;;) {
      const p = history(b.m, b.now, before ? { before } : {});
      expect(p.items.length).toBeLessThanOrEqual(PAGE_MAX);
      const env = await seal(testKey(), { kind: "reply", from: id("the-box"), to: id("mac-b"), at: b.now, re: "x", body: p });
      expect(env.m.length).toBeLessThan(BODY_MAX / 4);
      seen.push(...p.items.map((i) => i.id));
      if (!p.next) break;
      before = p.next;
    }
    expect(seen.length).toBe(MANY + 1);
    expect(new Set(seen).size).toBe(MANY + 1);
    const sinces = seen.map((id) => b.m.items[id]!.since);
    expect(sinces).toEqual([...sinces].sort((x, y) => y - x));
  });

  test("history finds one item by id, however old", () => {
    expect(history(b.m, b.now, { id: "job-04998" }).items).toMatchObject([{ id: "job-04998", state: "failed", since: b.now - 4_998 * M }]);
    expect(history(b.m, b.now, { id: "job-nope" }).items).toEqual([]);
  });
});

describe("a paired Mac and a box with many finished items", () => {
  async function two() {
    const clock = new FakeClock();
    const net = new Net();
    const here = mac("mac-a", { clock, net });
    const there = mac("the-box", { clock, net });
    for (const m of [here, there]) await m.agent.start({ loop: false }), installed(m.agent);
    there.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await here.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    expect((await confirm(here, "the-box", there.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(there, "mac-a", r.code)).ok).toBe(true);
    await settle();
    there.agent.model.items = { ...there.agent.model.items, ...finished(MANY, clock.now(), "mac-a") };
    return { here, there };
  }

  test("it still reads the box, and lists the rest on demand", async () => {
    const { here } = await two();
    expect(await here.agent.readPeer(id("the-box"))).toBeUndefined();
    const read = here.agent.model.machines[id("the-box")]!.read!.status;
    expect(read.items.length).toBe(RECENT_MAX);
    expect(read.older).toBe(MANY - RECENT_MAX);

    const c = cliFor(here.agent);
    expect(await c.go("job", "list", "the-box")).toBe(0);
    expect(c.out.at(-1)).toBe(`${MANY - RECENT_MAX} finished more than a day ago: taskbox job list --all the-box lists them.`);

    c.out.length = 0;
    expect(await c.go("job", "list", "--all", "the-box")).toBe(0);
    expect(c.out.length).toBe(MANY);
    expect(c.out[0]).toMatch(/^job-00000 +failed +linux +from mac-a: exit 1/);

    c.out.length = 0;
    expect(await c.go("job", "show", "job-04998", "the-box")).toBe(0);
    expect(c.out[0]).toBe("job-04998 on the-box: failed, linux, from mac-a: exit 1: the build's tests failed");
  }, 30_000);

  test("an older box that can't list them says so, and how to update it", async () => {
    const { here } = await two();
    await here.agent.readPeer(id("the-box"));
    here.agent.peers.ops.set(id("the-box"), ["about"]);
    const r = await here.agent.remoteOp(id("the-box"), "items");
    expect(!r.ok && r.why).toMatch(/^the-box runs taskbox .*, which can't list jobs that finished more than a day ago\. Update it/);
  });
});
