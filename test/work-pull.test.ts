// Images come down once per Mac, judged by progress and never by a clock; a job says how far its download is,
// and a failed one says what happened and what to do.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { H, installed, M } from "./engine-kit.ts";
import { SERVICE_START_MS, status } from "../src/engine/index.ts";
import { headline } from "../src/engine/view.ts";
import { STALL_MS } from "../src/shell/work/pull.ts";
import { PROGRESS_MS } from "../src/shell/work/vm.ts";
import { type FakeChild, item, of, rig, TART, type Rig } from "./work-fake.ts";

const UBUNTU = "ghcr.io/cirruslabs/ubuntu:latest";

// tart pull that says what Tart says, and then waits for the test.
function slowPulls(r: Rig): FakeChild[] {
  const pulls: FakeChild[] = [];
  r.mac.pullDoes = (_a, c) => {
    pulls.push(c);
    c.line("pulling manifest...");
    c.line("pulling disk (3.1 GB compressed)...");
    c.line("0%");
  };
  return pulls;
}
const finish = (r: Rig, c: FakeChild) => (r.mac.images.add(UBUNTU), c.exit({ code: 0 }));

function job(r: Rig, id: string) {
  r.items.set(id, item(id, { kind: "linux", memoryGB: 2 }));
  r.orders.set(id, { image: UBUNTU, command: ["make"] });
  return r.work.handle({ do: "start-item", id, vm: `tb-${id}` });
}
const beats = (r: Rig, id: string) => of(r, "item-beat").filter((b) => b.id === id && b.doing);

describe("downloading an image", () => {
  test("a slow download is never cut off by a clock: hours of progress, said as it goes, then one clone from the local image", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    const started = job(r, "j1");
    await r.mac.advance(0);
    for (let pc = 1; pc <= 94; pc++) {
      await r.mac.advance(90_000); // 1% every 90 s: 2 h 20 min to 94%, far past any old limit
      pulls[0]!.line(`${pc}%`);
    }
    await r.mac.advance(0);
    expect(pulls[0]!.killed).toEqual([]);
    expect(beats(r, "j1").at(-1)!.doing).toBe("Downloading the Linux image: 94% of 3.1 GB");
    // Each report renews the start lease past now, so the engine never times a moving download out.
    expect(beats(r, "j1").at(-1)!.until).toBeGreaterThan(r.mac.now() + 30 * M);
    // The person following the job sees it in tenths, not every percent.
    const log = readFileSync(r.work.logOf("j1"), "utf8");
    expect(log).toContain("taskbox: Downloading the Linux image: 90% of 3.1 GB\n");
    expect(log).not.toContain("91% of");
    finish(r, pulls[0]!);
    await r.mac.advance(10_000);
    await started;
    expect(beats(r, "j1").at(-1)!.doing).toBe("starting its VM");
    expect(r.mac.tartArgvs("pull")).toEqual([[TART, "pull", UBUNTU]]);
    expect(r.mac.tartArgvs("clone")).toEqual([[TART, "clone", UBUNTU, "tb-j1"]]);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["j1"]);
  });

  test("an image already here is not downloaded again", async () => {
    const r = rig();
    r.mac.images.add(UBUNTU);
    await job(r, "j1");
    expect(r.mac.tartArgvs("pull")).toEqual([]);
    expect(of(r, "item-up").length).toBe(1);
  });

  test("a download that stops moving fails after the stall limit, saying where it got to and what to do", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    const started = job(r, "j1");
    await r.mac.advance(0);
    pulls[0]!.line("94%");
    await r.mac.advance(STALL_MS - 1_000);
    expect(pulls[0]!.killed).toEqual([]);
    await r.mac.advance(1_000);
    await started;
    expect(pulls[0]!.killed).toEqual(["KILL"]);
    expect(of(r, "item-start-failed")).toEqual([
      {
        type: "item-start-failed",
        id: "j1",
        reason: "vm",
        why: `the Linux image (${UBUNTU}) couldn't be downloaded: no progress for 20 min at 94% of 3.1 GB. Check this Mac's internet connection, then try again: the download starts over.`,
      },
    ]);
    expect(r.mac.tartArgvs("clone")).toEqual([]);
  });

  test("Tart failing says how it ended and its last words; killed with nothing said, it still says so, never an empty reason", async () => {
    const r = rig();
    r.mac.pullDoes = (_a, c) => (c.err("Error: manifest unknown"), c.exit({ code: 1 }));
    await job(r, "j1");
    expect(of(r, "item-start-failed")[0]!.why).toContain("couldn't be downloaded: Tart ended with exit 1: Error: manifest unknown.");
    const q = rig();
    q.mac.pullDoes = (_a, c) => c.exit({ signal: "KILL" });
    await job(q, "j2");
    expect(of(q, "item-start-failed")[0]!.why).toContain("couldn't be downloaded: Tart ended with signal KILL: it said nothing.");
  });

  test("two jobs and a warm VM wanting one image share one download; each hears its progress; one leaving doesn't end it", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    r.hub.image = () => UBUNTU;
    const a = job(r, "a");
    await r.mac.advance(0);
    pulls[0]!.line("40%");
    const b = job(r, "b");
    const warm = r.work.handle({ do: "start-warm", vm: "tb-warm-1", kind: "linux" });
    await r.mac.advance(0);
    expect(r.mac.tartArgvs("pull").length).toBe(1);
    // b joined late and still hears where the download is.
    expect(beats(r, "b").at(-1)!.doing).toBe("Downloading the Linux image: 40% of 3.1 GB");
    // a is cancelled while it waits: it stops waiting, and the download goes on for b and the warm VM.
    const c = r.work.handle({ do: "clean-up", id: "a" });
    await r.mac.advance(0);
    await Promise.all([a, c]);
    expect(pulls[0]!.killed).toEqual([]);
    pulls[0]!.line("41%");
    finish(r, pulls[0]!);
    await r.mac.advance(10_000);
    await Promise.all([b, warm]);
    expect(r.mac.tartArgvs("pull").length).toBe(1);
    expect(r.mac.tartArgvs("clone").map((x) => x[3])).toEqual(["tb-b", "tb-warm-1"]);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["b"]);
    expect(r.mac.vms.has("tb-a")).toBe(false);
  });

  test("a job waiting on a download lists its VM as cloning, and stopping it ends the wait, not the download", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    const s = job(r, "j1");
    await r.mac.advance(0);
    expect(await r.work.vm.vms()).toEqual([{ name: "tb-j1", state: "cloning" }]);
    await r.work.handle({ do: "force-stop", vm: "tb-j1" });
    await s;
    expect(pulls[0]!.killed).toEqual([]);
    expect(await r.work.vm.vms()).toEqual([]);
  });

  test("taskbox ending ends its downloads too", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    void job(r, "j1");
    await r.mac.advance(0);
    await r.work.vm.halt();
    expect(pulls[0]!.killed).toEqual(["KILL"]);
  });
});

describe("what the engine keeps of it", () => {
  test("a starting item shows what it is doing in status; running clears it; a failed start keeps its words as the reason", () => {
    const b = installed();
    b.submit({ id: "j1" });
    expect(b.item("j1").state).toBe("starting");
    b.ok({ type: "item-beat", id: "j1", until: b.now + H, doing: "Downloading the Linux image: 94% of 3.1 GB" });
    expect(status(b.m, b.now).items[0]!.reason).toBe("Downloading the Linux image: 94% of 3.1 GB");
    b.ok({ type: "item-up", id: "j1" });
    expect(b.item("j1").doing).toBeUndefined();
    expect(status(b.m, b.now).items[0]!.reason).toBeUndefined();

    b.submit({ id: "j2" });
    b.ok({ type: "item-beat", id: "j2", until: b.now + H, doing: "Downloading the Linux image: 3% of 3.1 GB" });
    b.ok({ type: "item-start-failed", id: "j2", reason: "vm", why: "the Linux image couldn't be downloaded: no progress for 20 min. Check this Mac's internet connection, then try again." });
    expect(b.item("j2").doing).toBeUndefined();
    b.ok({ type: "cleaned-up", id: "j2" });
    expect(b.item("j2").state).toBe("failed");
    expect(b.item("j2").reason).toBe("the Linux image couldn't be downloaded: no progress for 20 min. Check this Mac's internet connection, then try again.");
  });
});

test("taskbox status's headline says a starting job's download, beside the count", () => {
  const b = installed();
  b.submit({ id: "j1" });
  b.ok({ type: "item-beat", id: "j1", until: b.now + H, doing: "Downloading the Linux image: 94% of 3.1 GB" });
  expect(headline(status(b.m, b.now)).detail).toBe("1 job; j1: Downloading the Linux image: 94% of 3.1 GB");
});

describe("a service whose image needs downloading", () => {
  test("shares the download, says how far it is, and its 5 minutes to go live start only when its VM does", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    r.services.set("web", { id: "web", port: 8000, memoryGB: 2, forMs: 3 * H, exit: "cloudflare-quick", state: "starting", holder: "taskbox-1", from: "taskbox-1", since: 0, startedAt: 0, until: 3 * H, vm: "tb-web" });
    r.orders.set("web", { image: UBUNTU, command: ["python3"] } as never);
    const j = job(r, "j1");
    const sv = r.work.handle({ do: "start-service", id: "web", vm: "tb-web" });
    await r.mac.advance(0);
    for (let pc = 1; pc <= 30; pc++) {
      await r.mac.advance(PROGRESS_MS);
      pulls[0]!.line(`${pc}%`);
    }
    await r.mac.advance(0);
    expect(r.mac.tartArgvs("pull").length).toBe(1);
    const svBeats = of(r, "service-beat");
    expect(svBeats.at(-1)).toEqual({ type: "service-beat", id: "web", until: r.mac.now() + 45 * M, doing: "Downloading the Linux image: 30% of 3.1 GB" });
    finish(r, pulls[0]!);
    await r.mac.advance(0);
    const booting = of(r, "service-beat").find((b) => b.doing === "starting its VM")!;
    expect(booting.until - r.mac.now()).toBeLessThanOrEqual(SERVICE_START_MS);
    expect(booting.until - r.mac.now()).toBeGreaterThan(SERVICE_START_MS - 1_000);
    await r.work.handle({ do: "close-service", id: "web" });
    await r.work.handle({ do: "clean-up", id: "j1" });
    await r.mac.advance(10_000);
    await Promise.all([j, sv]);
  });
});
