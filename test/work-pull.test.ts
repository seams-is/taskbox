// Images come down once per Mac, judged by progress and never by a clock; a job says how far its download is,
// and a failed one says what happened and what to do.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { H, installed, M } from "./engine-kit.ts";
import { SERVICE_START_MS, status } from "../src/engine/index.ts";
import { headline } from "../src/engine/view.ts";
import { vmLines } from "../src/shell/diagnose.ts";
import { progressText, STALL_MS } from "../src/shell/work/pull.ts";
import { lines } from "../src/shell/work/proc.ts";
import { PROGRESS_MS } from "../src/shell/work/vm.ts";
import { type FakeChild, item, of, rig, TART, type Rig } from "./work-fake.ts";

const UBUNTU = "ghcr.io/cirruslabs/ubuntu:latest";

// Tart's progress as a pipe gets it (Tart's InteractiveConsoleLogger, unless CI is set): each new percent
// rewrites the last line with ESC[1A, CR, ESC[J, as proc.ts splits it at the CR.
const says = (c: FakeChild, pc: number) => (c.line("\x1b[1A"), c.line(`\x1b[J${pc}%`));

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
  return r.work.handle({ do: "start-item", id, vm: `wk-${id}` });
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
      says(pulls[0]!, pc);
    }
    await r.mac.advance(0);
    expect(pulls[0]!.killed).toEqual([]);
    expect(beats(r, "j1").at(-1)!.doing).toBe("Downloading the Linux image: 94% of 3.1 GB");
    // Each report renews the start lease past now, so the engine never times a moving download out.
    expect(beats(r, "j1").at(-1)!.until).toBeGreaterThan(r.mac.now() + 30 * M);
    // The person following the job sees each percent as it comes, since each took more than 30 s.
    const log = readFileSync(r.work.logOf("j1"), "utf8");
    expect(log).toContain("workshop: Downloading the Linux image: 1% of 3.1 GB\n");
    expect(log).toContain("workshop: Downloading the Linux image: 94% of 3.1 GB\n");
    finish(r, pulls[0]!);
    await r.mac.advance(10_000);
    await started;
    expect(beats(r, "j1").at(-1)!.doing).toBe("starting its VM");
    expect(r.mac.tartArgvs("pull")).toEqual([[TART, "pull", UBUNTU]]);
    expect(r.mac.tartArgvs("clone")).toEqual([[TART, "clone", UBUNTU, "wk-j1"]]);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["j1"]);
  });

  test("a fast download is told in the job's log at each 5%, and its status every 15 s, never every percent", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    const started = job(r, "j1");
    await r.mac.advance(0);
    for (let pc = 1; pc <= 100; pc++) {
      await r.mac.advance(2_000); // 1% every 2 s
      says(pulls[0]!, pc);
    }
    const told = readFileSync(r.work.logOf("j1"), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("workshop: Downloading"))
      .map((l) => /(\d+)% of/.exec(l)![1]);
    expect(told).toEqual(["0", "5", "10", "15", "20", "25", "30", "35", "40", "45", "50", "55", "60", "65", "70", "75", "80", "85", "90", "95", "100"]);
    expect(beats(r, "j1").length).toBeLessThanOrEqual(200_000 / PROGRESS_MS + 2);
    finish(r, pulls[0]!);
    await r.mac.advance(10_000);
    await started;
  });

  test("a slow download is told every 30 s while it moves, and not while it doesn't", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    void job(r, "j1");
    await r.mac.advance(0);
    for (const pc of [1, 2, 3]) {
      await r.mac.advance(9_000);
      says(pulls[0]!, pc);
    }
    await r.mac.advance(25_000);
    says(pulls[0]!, 4); // 30 s and more since 0% was told
    await r.mac.advance(5 * M); // nothing moves: nothing said
    const told = readFileSync(r.work.logOf("j1"), "utf8").split("\n").filter((l) => l.startsWith("workshop: Downloading"));
    expect(told).toEqual(["workshop: Downloading the Linux image: 0% of 3.1 GB", "workshop: Downloading the Linux image: 4% of 3.1 GB"]);
    await r.work.vm.halt();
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
    says(pulls[0]!, 94);
    // Tart talking without the percent moving (its retries, the same percent again) is not progress.
    for (let t = 0; t < 4; t++) {
      await r.mac.advance(STALL_MS / 5);
      pulls[0]!.line("Error: The request timed out., attempting to re-try...");
      says(pulls[0]!, 94);
    }
    await r.mac.advance(STALL_MS / 5 - 1_000);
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
    says(pulls[0]!, 40);
    const b = job(r, "b");
    const warm = r.work.handle({ do: "start-warm", vm: "wk-warm-1", kind: "linux" });
    await r.mac.advance(0);
    expect(r.mac.tartArgvs("pull").length).toBe(1);
    // b joined late and still hears where the download is.
    expect(beats(r, "b").at(-1)!.doing).toBe("Downloading the Linux image: 40% of 3.1 GB");
    // a is cancelled while it waits: it stops waiting, and the download goes on for b and the warm VM.
    const c = r.work.handle({ do: "clean-up", id: "a" });
    await r.mac.advance(0);
    await Promise.all([a, c]);
    expect(pulls[0]!.killed).toEqual([]);
    says(pulls[0]!, 41);
    finish(r, pulls[0]!);
    await r.mac.advance(10_000);
    await Promise.all([b, warm]);
    expect(r.mac.tartArgvs("pull").length).toBe(1);
    expect(r.mac.tartArgvs("clone").map((x) => x[3])).toEqual(["wk-b", "wk-warm-1"]);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["b"]);
    expect(r.mac.vms.has("wk-a")).toBe(false);
  });

  test("a job waiting on a download lists its VM as downloading, how far, and stopping it ends the wait, not the download", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    const s = job(r, "j1");
    await r.mac.advance(0);
    expect(await r.work.vm.vms()).toEqual([{ name: "wk-j1", state: "downloading", progress: "0% of 3.1 GB" }]);
    says(pulls[0]!, 42);
    expect(await r.work.vm.vms()).toEqual([{ name: "wk-j1", state: "downloading", progress: "42% of 3.1 GB" }]);
    expect(vmLines("box", [{ name: "wk-j1", state: "downloading", progress: "42% of 3.1 GB", for: "job j1 (linux, from mac-a, starting)" }])).toEqual([
      "wk-j1   downloading its image, 42% of 3.1 GB job j1 (linux, from mac-a, starting)",
    ]);
    await r.work.handle({ do: "force-stop", vm: "wk-j1" });
    await s;
    expect(pulls[0]!.killed).toEqual([]);
    expect(await r.work.vm.vms()).toEqual([]);
  });

  test("Workshop ending ends its downloads too", async () => {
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

test("workshop status's headline says a starting job's download, beside the count", () => {
  const b = installed();
  b.submit({ id: "j1" });
  b.ok({ type: "item-beat", id: "j1", until: b.now + H, doing: "Downloading the Linux image: 94% of 3.1 GB" });
  expect(headline(status(b.m, b.now)).detail).toBe("1 job; j1: Downloading the Linux image: 94% of 3.1 GB");
});

describe("a service whose image needs downloading", () => {
  test("shares the download, says how far it is, and its 5 minutes to go live start only when its VM does", async () => {
    const r = rig();
    const pulls = slowPulls(r);
    r.services.set("web", { id: "web", port: 8000, memoryGB: 2, forMs: 3 * H, exit: "cloudflare-quick", state: "starting", holder: "the-box", from: "the-box", since: 0, startedAt: 0, until: 3 * H, vm: "wk-web" });
    r.orders.set("web", { image: UBUNTU, command: ["python3"] } as never);
    const j = job(r, "j1");
    const sv = r.work.handle({ do: "start-service", id: "web", vm: "wk-web" });
    await r.mac.advance(0);
    for (let pc = 1; pc <= 30; pc++) {
      await r.mac.advance(PROGRESS_MS);
      says(pulls[0]!, pc);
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

// Tart 2.41.1's own bytes on a pipe: "0%", then that line rewritten for each new percent. Split as proc.ts splits
// a child's output, they move the percent; before this, every rewrite was missed and it stayed at 0%.
test("Tart's real progress bytes move the percent", async () => {
  const r = rig();
  const bytes = "pulling manifest...\npulling disk (3.1 GB compressed)...\n0%\n\x1b[1A\r\x1b[J7%\n\x1b[1A\r\x1b[J42%\n";
  r.mac.pullDoes = (_a, c) => void lines(new Response(bytes).body!, (l) => c.line(l)).then(() => (r.mac.images.add(UBUNTU), c.exit({ code: 0 })));
  const heard: string[] = [];
  const w = r.work.vm.pulls.get(UBUNTU, (p) => heard.push(progressText(p)));
  await r.mac.advance(0);
  expect(await w.done).toBeUndefined();
  expect(heard).toEqual(["0% of 3.1 GB", "7% of 3.1 GB", "42% of 3.1 GB"]);
});
