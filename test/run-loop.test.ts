// The run loop, closed: taskbox run sends the code as bytes (the repo at HEAD, or a folder), follows the
// log, brings out/ back and exits as the job did, here or on a paired Mac; job logs and job outputs read it
// later; check and log read the checks and taskbox's own log; the code streams over the real socket.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listen, send } from "../src/shell/socket.ts";
import { unpairEnds } from "../src/engine/index.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { pack } from "../src/shell/source.ts";
import { realRun } from "../src/shell/run.ts";
import { DEFAULT_IMAGES, hashFile, SOURCE_FILE, SOURCE_MAX } from "../src/shell/work/order.ts";
import { cliFor, JobExecutor, repo } from "./cli-kit.ts";
import { show, USAGE } from "../src/shell/main.ts";
import { confirm, FakeClock, installed, mac, Net, settle, id } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";
import { folderIn } from "../src/shell/work/folder.ts";

setDefaultTimeout(60_000);

// Log reads that don't wait, as an older agent answers them: these tests count the CLI's own sleeps, and a read
// held on the fake clock would wait for time they move only from those sleeps (log-wait.test.ts has the waits).
const noWait = (io: { call(r: Record<string, unknown>): Promise<Record<string, unknown>> }) => {
  const call = io.call;
  io.call = (r) => call(r.op === "logs" ? { ...r, wait: 0 } : r);
};

async function paired() {
  const clock = new FakeClock();
  const net = new Net();
  const a = mac("mac-a", { clock, net, exec: new JobExecutor() });
  const b = mac("the-box", { clock, net, exec: new JobExecutor() });
  for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
  b.agent.peers.openToPairing(); // its person has Add a Mac open
  const r = await a.agent.pair("the-box");
  if (!r.ok) throw new Error(r.why);
  (await confirm(a, "the-box", b.agent.pairing()[0]!.code));
  (await confirm(b, "mac-a", r.code));
  await settle();
  await a.agent.readPeers();
  return { clock, net, a, b };
}

describe("the code", () => {
  test.serial("the repo at HEAD, with what isn't committed named; a folder as it is; nothing outside a repo", async () => {
    const d = await repo();
    const p = await pack(realRun, d);
    if (!p || "why" in p) throw new Error("no pack");
    expect(p.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await hashFile(p.file)).toEqual({ size: p.size, sha256: p.sha256 });
    expect((await realRun(["/usr/bin/tar", "-tf", p.file], { limitMs: 10_000, maxBytes: 64_000 })).stdout).toContain("Makefile");
    expect(p.what).not.toMatch(/uncommitted/);
    p.drop();
    expect(existsSync(p.file)).toBe(false);
    writeFileSync(join(d, "Makefile"), "changed\n");
    const dirty = await pack(realRun, d);
    expect(dirty && "what" in dirty && dirty.what).toMatch(/uncommitted changes stay here/);
    const folder = await pack(realRun, tmpdir(), d);
    if (!folder || "why" in folder) throw new Error("no folder pack");
    expect(folder.commit).toBeUndefined();
    expect(folder.what).toMatch(/^the folder /);
    expect(await pack(realRun, "/")).toBeUndefined();
    expect(await pack(realRun, d, "/no/such/folder")).toEqual({ why: "--source /no/such/folder isn't a folder" });
    expect(SOURCE_MAX).toBe(2 * 1024 ** 3);
  });

  test.serial("streamed over the real socket after its line, hashed as it comes; other bytes are refused", async () => {
    const { a } = await paired();
    const short = mkdtempSync("/tmp/tb-run-"); // short: the socket's path has a length limit
    const sock = join(short, "a.sock");
    const dir = tmp("b-");
    const server = listen(sock, process.getuid!(), localHandler(a.agent, {} as never, fileBinding(join(dir, "b.json"), join(dir, "n")), "4.0.0"), () => {});
    try {
      const file = join(dir, "code.tar");
      writeFileSync(file, Buffer.alloc(3 * 1024 * 1024, 7));
      const h = await hashFile(file);
      expect(await send(sock, { op: "upload", ...h }, file)).toEqual({ ok: true, agent: "4.0.0" });
      expect(readFileSync(join(a.dir, "state", "uploads", id("mac-a"), `${h.sha256}.tar`)).length).toBe(h.size);
      expect(await send(sock, { op: "upload", size: h.size, sha256: "0".repeat(64) }, file)).toMatchObject({ ok: false, why: expect.stringMatching(/sha256/) });
      expect(await send(sock, { op: "upload", size: SOURCE_MAX + 1, sha256: h.sha256 }, file)).toMatchObject({ ok: false, why: expect.stringMatching(/over taskbox's 2 GB/) });
    } finally {
      server.stop(true);
      rmSync(short, { recursive: true, force: true });
    }
  });
  test.serial("a refusal that closes the socket at once still arrives, though the code is still being written", async () => {
    const short = mkdtempSync("/tmp/tb-run-");
    const sock = join(short, "a.sock");
    const file = join(short, "code.tar");
    writeFileSync(file, Buffer.alloc(8 * 1024 * 1024, 7));
    // Answers and closes outright, as an agent that has refused: the sender's later writes have no one to go to.
    const server = createServer((c) => (c.write(`${JSON.stringify({ ok: false, why: "refused" })}\n`), c.destroy())).listen(sock);
    try {
      for (let i = 0; i < 20; i++) expect(await send(sock, { op: "upload" }, file)).toEqual({ ok: false, why: "refused" });
    } finally {
      server.close();
      rmSync(short, { recursive: true, force: true });
    }
  });
});

describe("taskbox run", () => {
  test.serial("here: sends the repo, follows the log, brings out/ back into --out, exits with the job's status", async () => {
    const { a } = await paired();
    const d = await repo();
    const c = cliFor(a.agent, { cwd: d });
    const out = join(tmp("out-"), "results");
    expect(await c.go("run", "--kind", "linux", "--id", "j1", "--out", out, "--", "make", "test")).toBe(0);
    expect(c.out).toContainEqual(expect.stringMatching(/^Sending .* at [0-9a-f]{12}, \d+ KB to this Mac/));
    expect(c.out).toContain("code: sent");
    expect(c.out).toContain("running make test");
    expect(c.out).toContain("taskbox: j1 done: exit 0");
    expect(readFileSync(join(out, "result.txt"), "utf8")).toBe("j1 ran\n");
    expect(a.exec.ctx!.payload("j1")).toMatchObject({ image: DEFAULT_IMAGES.linux, outputs: ["out"], source: { size: expect.any(Number), sha256: expect.any(String) } });
    expect(a.agent.model.items.j1).toMatchObject({ memoryGB: 4 });
    expect(readFileSync(join(a.dir, "state", "items", "j1", SOURCE_FILE)).length).toBeGreaterThan(0);
    // The job's own status is the CLI's.
    expect(await c.go("run", "--kind", "macos", "--id", "j2", "--", "exit-3")).toBe(3);
    expect(a.exec.ctx!.payload("j2")).toMatchObject({ image: DEFAULT_IMAGES.macos });
    expect(a.agent.model.items.j2).toMatchObject({ memoryGB: 8 });
  });

  test.serial("on a paired Mac: the code streams there signed, and the log and outputs come back over the wire", async () => {
    const { a, b } = await paired();
    const src = tmp("src-");
    writeFileSync(join(src, "job.sh"), "echo hi\n");
    const c = cliFor(a.agent);
    const out = tmp("out-");
    expect(await c.go("run", "--kind", "linux", "--source", src, "--on", "the-box", "--id", "h1", "--no-secrets", "--out", out, "--", "exit-2")).toBe(2);
    expect(c.out).toContain("code: sent");
    expect(b.agent.model.items.h1).toMatchObject({ from: id("mac-a"), noSecrets: true, state: "done", reason: "exit 2" });
    expect(readFileSync(join(out, "result.txt"), "utf8")).toBe("h1 ran\n");
    expect((b.exec.ctx!.payload("h1") as { source: object }).source).not.toHaveProperty("commit");
    // Later, from either side.
    const again = cliFor(a.agent);
    expect(await again.go("job", "logs", "h1", "the-box")).toBe(0);
    expect(again.out).toEqual(["code: sent", "running exit-2", "taskbox: h1 done: exit 2"]);
    const out2 = tmp("out-");
    expect(await again.go("job", "outputs", "h1", out2, "the-box")).toBe(0);
    expect(existsSync(join(out2, "result.txt"))).toBe(true);
  });

  // The box drops off the network for a minute mid-job (Wi-Fi, a wake before the network is back): the CLI keeps
  // asking, says so once, carries on from where the log left off without a line twice, and still brings out/ back.
  test.serial("on a paired Mac that stops answering for a while: it waits, picks the log up where it was, and fetches the outputs", async () => {
    const { a, b, net, clock } = await paired();
    const c = cliFor(a.agent, { cwd: "/" });
    const address = a.agent.shell.addresses[id("the-box")]!;
    const log = () => folderIn(b.exec.ctx!.dir("held")).log;
    noWait(c.io);
    let n = 0;
    const sleep = c.io.sleep;
    c.io.sleep = async (ms) => {
      await sleep(ms);
      n++;
      if (n === 2) net.down.add(address), appendFileSync(log(), "while it was gone\n");
      if (n > 2 && net.down.has(address)) await clock.advance(ms);
      if (net.down.has(address) && clock.t - downAt() >= 60_000) {
        net.down.delete(address);
        appendFileSync(log(), "after\n");
        b.exec.ctx!.report({ type: "item-finished", id: "held", result: "exit 0" });
      }
    };
    let downSince = 0;
    const downAt = () => (downSince ||= clock.t);
    const out = tmp("out-");
    expect(await c.go("run", "--kind", "linux", "--on", "the-box", "--id", "held", "--out", out, "--", "hold")).toBe(0);
    expect(c.out.filter((l) => /the-box isn't answering just now; still trying/.test(l))).toHaveLength(1);
    expect(c.out).toContain("taskbox: the-box answered again; carrying on with held from where it left off");
    for (const l of ["running hold", "while it was gone", "after"]) expect(c.out.filter((x) => x === l)).toHaveLength(1);
    expect(c.out).toContain("taskbox: held done: exit 0");
    expect(readFileSync(join(out, "result.txt"), "utf8")).toBe("held ran\n");
  });

  test.serial("on a paired Mac gone for good: it gives up after 15 min, saying the job runs on and how to pick it up", async () => {
    const { a, net, clock } = await paired();
    const c = cliFor(a.agent, { cwd: "/" });
    const address = a.agent.shell.addresses[id("the-box")]!;
    noWait(c.io);
    let n = 0;
    const sleep = c.io.sleep;
    c.io.sleep = async (ms) => {
      await sleep(ms);
      if (++n === 2) net.down.add(address);
      if (n > 2) await clock.advance(ms);
    };
    expect(await c.go("run", "--kind", "linux", "--on", "the-box", "--id", "gone", "--", "hold")).toBe(1);
    expect(c.out.at(-1)).toBe("the-box hasn't answered for 15 min, so this stopped waiting for gone. It runs on there by itself: taskbox status shows when the-box is back, then taskbox job logs gone the-box follows it again, and taskbox job outputs gone DIR the-box brings its outputs back.");
    expect(c.out.join("\n")).not.toMatch(/connection refused/);
  });

  test.serial("only the Mac that placed an item, or the box, reads its log and outputs", async () => {
    const { a, b } = await paired();
    const here = cliFor(b.agent, { cwd: "/" });
    expect(await here.go("run", "--kind", "linux", "--id", "mine", "--", "true")).toBe(0);
    expect(here.out[0]).toMatch(/No code sent/);
    const there = cliFor(a.agent);
    expect(await there.go("job", "logs", "mine", "the-box")).toBe(1);
    expect(there.out.at(-1)).toMatch(/holds no mine from mac-a/);
    expect(await there.go("job", "outputs", "mine", tmp("o-"), "the-box")).toBe(1);
    expect(there.out.at(-1)).toMatch(/holds no mine from mac-a/);
  });

  // run --detach returns at once; job wait holds no log, only where the job stands, and exits as run would have.
  test.serial("run --detach, then job wait: here and on a paired Mac, the job's own status, no log", async () => {
    const { a, b } = await paired();
    for (const [on, m] of [[[] as string[], a], [["the-box"], b]] as const) {
      const c = cliFor(a.agent, { cwd: "/" });
      const err: string[] = [];
      c.io.err = (l) => void err.push(l);
      noWait(c.io);
      const later = on.length ? ` ${on[0]}` : "";
      expect(await c.go("run", "--kind", "linux", "--id", "w1", ...(on.length ? ["--on", on[0]!] : []), "--detach", "--", "hold")).toBe(0);
      // stdout is the id alone (id=$(taskbox run --detach ...)); taskbox's words go to stderr, as exec's do.
      expect(c.out).toEqual(["w1"]);
      expect(err).toEqual([
        "No code sent: this folder isn't in a git repo. --source DIR sends a folder.",
        `w1 placed on ${on[0] ?? "this Mac"}.`,
        `taskbox job wait w1${later} waits for its end and exits as it did; taskbox job logs w1${later} follows its log; taskbox job outputs w1 DIR${later} brings back its out/ folder.`,
      ]);
      // A refusal goes to stderr too, so $(...) holds nothing.
      expect(await c.go("run", "--kind", "lasers", "--detach", "--", "hold")).toBe(1);
      expect(c.out).toEqual(["w1"]);
      expect(err.at(-1)).toMatch(/--kind/);
      expect(m.agent.model.items.w1?.state).toBe("running"); // the CLI has gone; the job runs on
      const w = cliFor(a.agent);
      noWait(w.io);
      let n = 0;
      const sleep = w.io.sleep;
      w.io.sleep = async (ms) => {
        await sleep(ms);
        if (++n === 3) m.exec.ctx!.report({ type: "item-finished", id: "w1", result: "exit 3" });
      };
      expect(await w.go("job", "wait", "w1", ...on)).toBe(3);
      expect(w.out).toEqual(["taskbox: w1 done: exit 3"]);
      // Waited for once it has ended: how it ended, at once, and the same status.
      const again = cliFor(a.agent);
      expect(await again.go("job", "wait", "w1", ...on)).toBe(3);
      expect(again.out).toEqual(["taskbox: w1 done: exit 3"]);
    }
    const c = cliFor(a.agent, { cwd: "/" });
    expect(await c.go("run", "--kind", "linux", "--id", "f1", "--detach", "--", "fail-start")).toBe(0);
    expect(await c.go("job", "wait", "f1")).toBe(1);
    expect(c.out.at(-1)).toMatch(/^taskbox: f1 failed: /);
    expect(await c.go("run", "--kind", "linux", "--id", "z1", "--", "exit-0")).toBe(0);
    expect(await c.go("job", "wait", "z1")).toBe(0);
    // An id it doesn't hold, or none: what to do.
    expect(await c.go("job", "wait", "nope")).toBe(1);
    expect(c.out.at(-1)).toBe("No nope on mac-a: taskbox job list --all lists every job it holds.");
    expect(await c.go("job", "wait", "nope", "the-box")).toBe(1);
    expect(c.out.at(-1)).toBe("No nope on the-box: taskbox job list --all the-box lists every job it holds.");
    expect(await c.go("job", "wait")).toBe(1);
    expect(c.out.at(-1)).toBe("taskbox job wait ID");
  });

  test.serial("job wait on a paired Mac that isn't answering: it waits for it, then for the job", async () => {
    const { a, b, net } = await paired();
    const c = cliFor(a.agent, { cwd: "/" });
    expect(await c.go("run", "--kind", "linux", "--id", "w2", "--on", "the-box", "--detach", "--", "hold")).toBe(0);
    const address = a.agent.shell.addresses[id("the-box")]!;
    net.down.add(address);
    const w = cliFor(a.agent);
    noWait(w.io);
    let n = 0;
    const sleep = w.io.sleep;
    w.io.sleep = async (ms) => {
      await sleep(ms);
      if (++n === 2) net.down.delete(address);
      if (n === 4) b.exec.ctx!.report({ type: "item-finished", id: "w2", result: "exit 0" });
    };
    expect(await w.go("job", "wait", "w2", "the-box")).toBe(0);
    expect(w.out.at(-1)).toBe("taskbox: w2 done: exit 0");
  });

  test.serial("a refused or failed job never exits 0; a workspace says how to reach it and returns", async () => {
    const { a, b, net } = await paired();
    // The box as taskbox reaches it: its paired tailnet address, not its name.
    const box = b.agent.model.self.name;
    net.agents.set("100.64.0.9:47821", b.agent);
    a.agent.shell.addresses[b.agent.model.self.id] = "100.64.0.9:47821";
    const c = cliFor(a.agent, { cwd: "/" });
    expect(await c.go("run", "--kind", "linux", "--image", "ubuntu", "--", "true")).toBe(1);
    expect(await c.go("run", "--kind", "lasers", "--", "true")).toBe(1);
    expect(await c.go("run", "--kind", "linux")).toBe(1);
    expect(await c.go("run", "--kind", "linux", "--id", "p", "--", "fail-start")).toBe(1);
    // A reason taskbox gives as a word is said with what to do.
    expect(c.out).toContainEqual("taskbox: p failed: this Mac couldn't get it started within 45 min (its VM or image didn't come up): run it again, and taskbox log says why");
    expect(await c.go("run", "--kind", "linux", "--id", "p", "--", "true")).toBe(1); // that id is taken
    expect(await c.go("run", "--whole-mac", "--on", "the-box", "--id", "w")).toBe(0);
    // Pairing is the consent: no approval, and the hint names the address taskbox reached the Mac on, never a bare
    // name that may resolve to another tailnet node.
    expect(c.out).toContainEqual(`w placed on ${box}.`);
    expect(c.out).toContainEqual(expect.stringContaining("Screen Sharing (vnc://100.64.0.9) or ssh 100.64.0.9, as its whole-Mac account"));
    expect(c.out.join("\n")).not.toContain("approve");
    expect(c.out.join("\n")).not.toContain(`vnc://${box}`);
    expect(b.agent.model.items.w).toMatchObject({ wholeMac: true, kind: "host", shape: "workspace", state: "running" });
    // The person at the box is told who holds it, and how to end it.
    expect(b.notices).toContainEqual(expect.stringMatching(/^mac-a is using this Mac \(whole-Mac, w\)\..*taskbox job end w/));
  });
});

describe("check, log and the duplicates", () => {
  test.serial("check names each failing check and its fix, here or on a paired Mac; log tails taskbox's own log", async () => {
    const { a, b } = await paired();
    const c = cliFor(a.agent);
    expect(await c.go("check")).toBe(0);
    expect(c.out.at(-1)).toBe("mac-a: every check passes.");
    b.host.f.failing = ["disk-hard"];
    await b.agent.turn();
    await a.agent.readPeers();
    expect(await c.go("check", "the-box")).toBe(0);
    expect(c.out.at(-1)).toBe("the-box: the disk is nearly full: the newest work is ended. Fix: Free space");
    const log = join(b.dir, "Library", "Logs", "taskbox", "agent.log");
    mkdirSync(join(b.dir, "Library", "Logs", "taskbox"), { recursive: true });
    writeFileSync(log, "line one\nline two\n");
    b.agent.model.settings.offers.diagnostics = true; // it shares its log (test/share-diagnostics.test.ts: off by default)
    expect(await c.go("log", "the-box")).toBe(0);
    expect(c.out.at(-1)).toBe("line one\nline two");
  });

  test.serial("unpair; add and forget are gone; pair cancel needs a Mac; nothing prints undefined", async () => {
    const { a } = await paired();
    const c = cliFor(a.agent);
    expect(await c.go("pair", "cancel")).toBe(1);
    expect(c.out.at(-1)).toBe("taskbox pair cancel MAC");
    expect(await c.go("unpair", "the-box")).toBe(0);
    const [, peer] = /^Unpaired from (\S+)\. /.exec(c.out.at(-1)!) ?? [];
    expect(c.out.at(-1)).toBe(`Unpaired from ${peer}. ${unpairEnds(peer!)}`);
    expect(await c.go("unpair", "nobody")).toBe(1);
    expect(await c.go("add", "x")).toBe(1);
    expect(await c.go("forget", "x")).toBe(1);
    expect(c.out.join("\n")).not.toContain("undefined");
  });

  test.serial("offers on another Mac and Remove point to the taskbox menu; help lists neither; pairing says confirm in the menu", async () => {
    const { a } = await paired();
    const c = cliFor(a.agent);
    expect(await c.go("offer", "vm", "the-box")).toBe(1);
    expect(c.out.at(-1)).toBe("To change what the-box offers, use the taskbox menu on the-box.");
    expect(await c.go("offer", "vm,no-secrets")).toBe(0);
    expect(await c.go("remove")).toBe(1);
    expect(c.out.at(-1)).toBe("To remove taskbox from this Mac, open the taskbox menu and choose Remove.");
    expect(USAGE).not.toMatch(/taskbox remove|offer LIST \[MAC\]/);
    const v = { name: "mac-a", view: { peers: [], self: { word: "Ready" }, needsYou: [], alarms: [] }, pairing: [{ peer: id("the-box"), code: "123456" }] };
    const text = show(v, 0).join("\n");
    expect(text).toContain("If they match, approve in Taskbox on each");
    expect(text).not.toContain("pair confirm");
    // Another Mac's offers show under its line, read-only; an older Mac's, nothing.
    const peers = [{ name: "the-box", headline: { word: "Ready", detail: "" }, lostContact: [], offers: "Offers: VM jobs; No secrets" }, { name: "mac-c", headline: { word: "Ready", detail: "" }, lostContact: [] }];
    expect(show({ name: "mac-a", view: { peers, self: { word: "Ready", detail: "" }, needsYou: [], alarms: [] } }, 0)).toEqual(["mac-a     Ready", "the-box   Ready", "  Offers: VM jobs; No secrets", "mac-c     Ready"]);
  });
});
