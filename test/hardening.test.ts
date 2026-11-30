import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beatFor, staleBeat } from "../src/beat.ts";
import { hashTree, listFiles } from "../src/checks.ts";
import { type Config, paths, GUARD_LABEL } from "../src/config.ts";
import { appJwt } from "../src/github.ts";
import { keepInert } from "../src/install.ts";
import { FAILS_TO_PAUSE, takeTurns } from "../src/kinds.ts";
import { Log, shaped } from "../src/log.ts";
import { checkSelf, guestReady, oneJob, proveLinux, RESTART, runLoop, Slots, writeLoopState } from "../src/loop.ts";
import { type OpsDeps, undo } from "../src/ops.ts";
import { QueueReader } from "../src/queue.ts";
import { GitHubActionsSource } from "../src/source.ts";
import { TART_KIT } from "../src/tart.ts";
import { readLoop } from "../src/watch.ts";
import { settler } from "../src/guard.ts";
import { FakeSys, SECRETS } from "./fake.ts";
import { CFG, loopDeps, PEM, tempRoot, testBox, fakeLaunchd, quietBox, servicesObey } from "./helpers.ts";

// Tart lists these as its VMs and images.
function tartLists(sys: FakeSys, vms: { Name: string; Source: string }[]) {
  sys.responders.push((cmd, args) => (cmd.endsWith("/tart") && args[0] === "list" ? { code: 0, stderr: "", stdout: JSON.stringify(vms) } : undefined));
}
// From now on the loop's state file can't be written, as on a full disk: its temp name is a folder.
const breakState = (p: { loopState: string }) => mkdirSync(`${p.loopState}.tmp`, { recursive: true });
const mendState = (p: { loopState: string }) => rmSync(`${p.loopState}.tmp`, { recursive: true, force: true });

// A guest that answers at once, and a runner that takes one job then exits.
function happyGuest(sys: FakeSys) {
  sys.onSpawn = (p) => {
    if (p.args[0] === "exec") {
      queueMicrotask(() => {
        p.opts.onLine?.("Listening for Jobs");
        p.opts.onLine?.("Running job: integration");
        p.exit(0);
      });
    }
  };
}

describe("the log's secret set stays small", () => {
  // Built the way GitHub builds encoded_jit_config: base64 of a JSON object whose first key is
  // ".runner", with fake values, several KB.
  const jit = Buffer.from(
    JSON.stringify({
      ".runner": { AgentId: 99, AgentName: "taskbox-1-1-abc", PoolId: 7, ServerUrl: "https://pipelines.actions.githubusercontent.com/" + "x".repeat(60), WorkFolder: "_work" },
      ".credentials": { Scheme: "OAuthAccessToken", Data: { ClientId: "0".repeat(36), AuthorizationUrl: "https://vstoken.actions.githubusercontent.com/" + "y".repeat(80), RequireFipsCryptography: "False" } },
      ".credentials_rsaparams": { d: "A".repeat(684), dp: "B".repeat(172), dq: "C".repeat(172), exponent: "AQAB", inverseQ: "D".repeat(172), modulus: "E".repeat(344), p: "F".repeat(172), q: "G".repeat(172) },
    }),
  ).toString("base64");

  test("a JIT config built as GitHub builds it is redacted by its shape, and never stored", () => {
    expect(jit.startsWith("eyIu")).toBe(true);
    expect(jit.length).toBeGreaterThan(2000);
    const log = new Log();
    log.write(`config ${jit} end`);
    expect(log.lines.at(-1)).toEndWith("config [redacted] end");
    log.secret(jit);
    expect(log.secrets.size).toBe(0);
  });

  test("a real app JWT, an installation token and a PEM are redacted without secret()", () => {
    const log = new Log();
    const jwt = appJwt(1234, PEM, 1_800_000_000_000);
    const token = "ghs_" + "b1C2d3E4f5".repeat(4);
    for (const v of [jwt, token, PEM]) {
      log.write(`value: ${v}`);
      expect(log.lines.at(-1)!.trim()).toEndWith("value: [redacted]");
      log.secret(v);
    }
    expect(log.secrets.size).toBe(0);
    expect(shaped(SECRETS.jit)).toBe("[redacted]");
    expect(shaped(SECRETS.token)).toBe("[redacted]");
  });

  test("several VMs through the fake GitHub leave the set empty, and no secret in the log file", async () => {
    const sys = new FakeSys();
    happyGuest(sys);
    const d = loopDeps(sys, tempRoot());
    for (let i = 0; i < 3; i++) expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("done");
    expect(d.log.secrets.size).toBe(0);
    const file = readFileSync(d.paths.log, "utf8");
    for (const v of Object.values(SECRETS)) expect(file).not.toContain(v);
  });

  test("a thousand shaped values store nothing; a value with no shape is stored once and redacted", () => {
    const log = new Log();
    for (let i = 0; i < 1000; i++) log.secret(`ghs_${String(i).padStart(36, "0")}`);
    expect(log.secrets.size).toBe(0);
    log.secret("plain-secret-value");
    log.secret("plain-secret-value");
    expect([...log.secrets]).toEqual(["plain-secret-value"]);
    log.write("it is plain-secret-value here");
    expect(log.lines.at(-1)).toEndWith("it is [redacted] here");
  });
});

describe("a full disk never skips deleting the VM", () => {
  // The runner takes its job, then the disk is full by the time it exits.
  function fullAtExit(sys: FakeSys, p: { loopState: string }) {
    sys.onSpawn = (proc) => {
      if (proc.args[0] !== "exec") return;
      queueMicrotask(() => {
        proc.opts.onLine?.("Running job: integration");
        breakState(p);
        proc.exit(0);
      });
    };
  }

  test("state writes that fail after the job still delete the VM, and the error reaches the caller", async () => {
    const sys = new FakeSys();
    const d = loopDeps(sys, tempRoot());
    fullAtExit(sys, d.paths);
    await expect(oneJob(d, () => "c0ffee0", "c0ffee0")).rejects.toThrow();
    expect(sys.tartCalls().at(-1)).toMatch(/^delete job-/);
    expect(d.log.lines.join("\n")).toMatch(/job job-\S+ failed/);
  });

  test("the slot's worker takes that error as a failed start, and the loop carries on", async () => {
    const sys = new FakeSys();
    tartLists(sys, [{ Name: CFG.image, Source: "OCI" }]);
    const d = loopDeps(sys, tempRoot());
    fullAtExit(sys, d.paths);
    const sleep = sys.sleep.bind(sys);
    sys.sleep = async (ms: number) => (ms === 60_000 && existsSync(`${d.paths.loopState}.tmp`) && mendState(d.paths), sleep(ms));
    let vms = 0;
    d.chooseKind = async () => {
      if (++vms === 2) writeFileSync(d.paths.installed, JSON.stringify({ commit: "beef000", files: {} }));
      return { kind: "macos" };
    };
    expect(await runLoop(d)).toBe(RESTART);
    // The first VM was deleted, its error logged, and the slot went on to choose a second.
    expect(vms).toBe(2);
    expect(sys.tartCalls().filter((c) => c.startsWith("delete job-")).length).toBe(2);
    expect(d.log.lines.some((l) => / error: /.test(l))).toBe(true);
  });

  test("a log file it can't append to never throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-log-"));
    chmodSync(dir, 0o500);
    const log = new Log(join(dir, "loop.log"), () => {
      throw new Error("ENOSPC");
    });
    expect(() => log.write("still here")).not.toThrow();
    expect(log.lines.at(-1)).toEndWith("still here");
    chmodSync(dir, 0o700);
  });

  test("the loop deletes leftover VMs before its first state write", async () => {
    const sys = new FakeSys();
    tartLists(sys, [{ Name: CFG.image, Source: "OCI" }, { Name: "job-old-abcdef", Source: "local" }]);
    const d = loopDeps(sys, tempRoot());
    breakState(d.paths);
    await expect(runLoop(d)).rejects.toThrow();
    expect(sys.tartCalls()).toContain("delete job-old-abcdef");
  });
});

describe("a slow GitHub never holds a slot past its beat", () => {
  // GitHub that never answers: each call waits until its signal aborts. The signal's timer is the
  // fake clock's, so the clock runs on a minute while the call waits.
  class SlowSys extends FakeSys {
    fetches = 0;
    override async fetch(_url: string, init?: RequestInit): Promise<Response> {
      this.fetches++;
      const signal = init?.signal!;
      void this.sleep(60_000);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
  }

  test("the look gives up at its deadline: the read is unknown, with why, and nothing runs behind it", async () => {
    const sys = new SlowSys();
    const reader = new QueueReader(sys, 1234, PEM, "example-org/app", new Log(), [], 50);
    const source = new GitHubActionsSource(reader, 15_000);
    const started = Date.now();
    const snap = await source.read(sys.now());
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(snap.known).toBe(false);
    expect(sys.fetches).toBe(1);
  });
});

describe("a runner that exits without a job is a failure", () => {
  // The runner prints these lines, then exits.
  function runnerSays(sys: FakeSys, lines: string[]) {
    sys.onSpawn = (p) => {
      if (p.args[0] !== "exec") return;
      queueMicrotask(() => {
        for (const l of lines) p.opts.onLine?.(l);
        p.exit(0);
      });
    };
  }
  const deletes = (sys: FakeSys) => sys.requests.filter((r) => r.method === "DELETE" && r.url.includes("/actions/runners/99")).length;

  test("it ends failed, its runner is deleted, three pause the kind, and a fourth never resumes it", async () => {
    const sys = new FakeSys();
    runnerSays(sys, ["Listening for Jobs"]);
    const d = loopDeps(sys, tempRoot());
    const paused: string[] = [];
    const resumed: string[] = [];
    const choose = takeTurns(d.cfg, { now: () => sys.now(), paused: (k) => paused.push(k), resumed: (k) => resumed.push(k) });
    for (let i = 1; i <= FAILS_TO_PAUSE + 1; i++) {
      const outcome = await oneJob(d, () => "c0ffee0", "c0ffee0");
      expect(outcome).toBe("failed");
      expect(deletes(sys)).toBe(i);
      await choose({ kind: "macos", outcome }, ["macos"]);
    }
    // Paused at the third; the fourth, after the pause, pauses it again rather than resuming it.
    expect(paused).toEqual(["macos", "macos"]);
    expect(resumed).toEqual([]);
  });

  test("a runner that gave a result but no Running job line ran its job: done", async () => {
    const sys = new FakeSys();
    runnerSays(sys, ["Job integration completed with result: Succeeded"]);
    const d = loopDeps(sys, tempRoot());
    expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("done");
    expect(deletes(sys)).toBe(0);
  });
});

const LCFG: Config = { ...CFG, linux: { label: "taskbox-linux", image: "ghcr.io/cirruslabs/ubuntu-runner-arm64@sha256:" + "1".repeat(64), vmCpus: 4, vmMemoryMB: 8192 } };
// The guest agent never answers: every tart exec fails.
const guestSilent = (sys: FakeSys) => sys.responders.unshift((cmd, args) => (cmd.endsWith("/tart") && args[0] === "exec" ? { code: 1, stdout: "", stderr: "no agent" } : undefined));
const execs = (sys: FakeSys) => sys.calls.filter((c) => c.cmd.endsWith("/tart") && c.args[0] === "exec").length;

describe("the start's beat moves while its guest wait moves", () => {
  test("each try beats on the caller's slot, so a slow start is never stale", async () => {
    const sys = new FakeSys();
    guestSilent(sys);
    // Each exec takes its whole 15 s.
    sys.responders.unshift((cmd, args) => (cmd.endsWith("/tart") && args[0] === "exec" ? ((sys.clock += 15_000), undefined) : undefined));
    const d = { ...loopDeps(sys, tempRoot()), box: new Slots(2), slot: 2 };
    // Slot 2's last beat is old already: the clone took most of the phase.
    writeLoopState(d.paths, { slotCount: 2 }, { slot: 2, patch: { beat: { at: sys.now() - 44 * 60_000, phase: "starting a VM", until: sys.now() + 60_000 } } });
    const beats: number[] = [];
    let stale = false;
    const watch = { live: new Set([2]), started: true, lastTick: null, halted: () => false };
    const sleep = sys.sleep.bind(sys);
    sys.sleep = async (ms: number) => {
      const loop = readLoop(d.paths.loopState) as { slots?: Record<string, { beat?: { at: number; phase: string } }> };
      expect(loop.slots?.["2"]?.beat?.phase).toBe("starting a VM");
      expect(loop.slots?.["1"]?.beat).toBeUndefined();
      beats.push(loop.slots!["2"]!.beat!.at);
      stale ||= checkSelf({ ...d, onStale: () => {} }, watch);
      return sleep(ms);
    };
    expect(await guestReady(d, "job-x", "starting a VM", new Promise(() => {}))).toBe(false);
    expect(beats.length).toBe(60);
    for (let i = 1; i < beats.length; i++) expect(beats[i]!).toBeGreaterThan(beats[i - 1]!);
    expect(stale).toBe(false);
  });
});

describe("a VM that dies at once frees the start gate", () => {
  // tart run ends as soon as it starts.
  const runDies = (sys: FakeSys) => (sys.onSpawn = (p) => p.args[0] === "run" && p.exit(1));

  test("a job VM whose run ends at once is no-guest, and the gate is free well inside its 20 minutes", async () => {
    const sys = new FakeSys();
    guestSilent(sys);
    runDies(sys);
    const d = { ...loopDeps(sys, tempRoot()), box: new Slots(2) };
    const from = sys.now();
    expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("no-guest");
    expect(execs(sys)).toBeLessThanOrEqual(1);
    expect(sys.now() - from).toBeLessThan(60_000);
    // Slot 2 gets the gate at once.
    const leave = await d.box.enter(2, sys);
    expect(leave).toBeDefined();
  });

  test("a proof VM whose run ends at once couldn't run: infra, not a FAIL", async () => {
    const sys = new FakeSys();
    guestSilent(sys);
    runDies(sys);
    const d = { ...loopDeps(sys, tempRoot()), cfg: LCFG };
    d.checks = { ...d.checks, cfg: LCFG };
    const r = await proveLinux(d);
    expect(r).toMatchObject({ ok: false, infra: true, detail: "the Linux guest never answered" });
    expect(execs(sys)).toBeLessThanOrEqual(1);
  });
});

describe("only taskbox's Softnet still root halts the box", () => {
  const PS = "pid=,etime=,user=,ruser=,svuid=,comm=";
  const LAUNCHD = "1 9-00:00:00 root root 0 /sbin/launchd";
  // What ps answers for the Softnet check: a result, or a throw.
  const psSays = (sys: FakeSys, out: { code: number; stdout: string } | "throw") =>
    sys.responders.unshift((cmd, args) => {
      if (cmd !== "/bin/ps" || args[1] !== PS) return undefined;
      if (out === "throw") throw new Error("timed out");
      return { ...out, stderr: "" };
    });
  const unreadable: [string, { code: number; stdout: string } | "throw"][] = [
    ["ps fails", { code: 1, stdout: "" }],
    ["ps throws", "throw"],
    ["ps's output doesn't parse", { code: 0, stdout: "PID ETIME USER\nsomething else entirely\n" }],
    ["an age doesn't parse", { code: 0, stdout: `${LAUNCHD}\n77 later root taskbox 0 /opt/taskbox/softnet/softnet\n` }],
  ];

  test.each(unreadable)("%s: this VM fails before its runner starts, and the box carries on", async (_name, out) => {
    const sys = new FakeSys();
    happyGuest(sys);
    psSays(sys, out);
    const d = loopDeps(sys, tempRoot());
    expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("failed");
    expect(sys.spawned.filter((p) => p.args[0] === "exec").length).toBe(0); // no runner
    expect(sys.tartCalls().at(-1)).toMatch(/^delete job-/);
    expect(JSON.parse(readFileSync(d.paths.loopState, "utf8")).failing).toBeUndefined();
  });

  test("three in a row pause the kind", async () => {
    const sys = new FakeSys();
    happyGuest(sys);
    psSays(sys, { code: 1, stdout: "" });
    const d = loopDeps(sys, tempRoot());
    const paused: string[] = [];
    const choose = takeTurns(d.cfg, { now: () => sys.now(), paused: (k) => paused.push(k) });
    for (let i = 0; i < FAILS_TO_PAUSE; i++) await choose({ kind: "macos", outcome: await oneJob(d, () => "c0ffee0", "c0ffee0") }, ["macos"]);
    expect(paused).toEqual(["macos"]);
  });

  test("taskbox's Softnet still root past its grace halts, whoever its real user", async () => {
    for (const ruser of ["root", "taskbox"]) {
      const sys = new FakeSys();
      happyGuest(sys);
      psSays(sys, { code: 0, stdout: `${LAUNCHD}\n77 03:00 root ${ruser} 0 /opt/taskbox/softnet/softnet\n` });
      const d = loopDeps(sys, tempRoot());
      expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("softnet-root");
      expect(JSON.parse(readFileSync(d.paths.loopState, "utf8")).failing).toBeDefined();
    }
  });

  test("the Linux proof with an unreadable ps couldn't run: infra, not a FAIL", async () => {
    const sys = new FakeSys();
    psSays(sys, { code: 1, stdout: "" });
    const d = { ...loopDeps(sys, tempRoot()), cfg: LCFG };
    d.checks = { ...d.checks, cfg: LCFG };
    const r = await proveLinux(d);
    expect(r).toMatchObject({ ok: false, infra: true });
  });
});

describe("only the service and root can reach taskbox's setuid Softnet", () => {
  // chmod for real, except the ACL calls, which name a service account this Mac may not have: those are recorded only.
  function chmods(sys: FakeSys) {
    const calls: string[] = [];
    sys.responders.unshift((cmd, args) => {
      if (cmd !== "/bin/chmod") return undefined;
      calls.push(args.join(" "));
      if (args[0] === "-N" || args[0] === "+a") return { code: 0, stdout: "", stderr: "" };
      const r = Bun.spawnSync(["/bin/chmod", ...args]);
      return { code: r.exitCode, stdout: "", stderr: r.stderr.toString() };
    });
    return calls;
  }
  // An install folder with Softnet in its own folder, or in bin as before.
  function installWith(dir: string, layout: "folder" | "bin") {
    const sub = layout === "folder" ? "softnet" : "bin";
    mkdirSync(join(dir, sub), { recursive: true });
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(join(dir, sub, "softnet"), "softnet");
    chmodSync(join(dir, sub, "softnet"), 0o4755);
    return join(dir, sub, "softnet");
  }
  const softnetRow = TART_KIT.checks[0]![1];

  test("finish closes the folder (700, every ACL entry off, then the service's) before it sets the setuid bit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    const softnet = installWith(dir, "folder");
    const calls: string[] = [];
    await TART_KIT.finish(dir, "box-service", async (p) => void calls.push(`setuid ${p}`), async (cmd, args) => void calls.push(`${cmd} ${args.join(" ")}`));
    const folder = join(dir, "softnet");
    // A link made while the folder was open stays the same file, so the bit comes last. The one
    // entry names the configured service account.
    expect(calls).toEqual([`/bin/chmod 700 ${folder}`, `/bin/chmod -N ${folder}`, `/bin/chmod +a user:box-service allow list,search ${folder}`, `setuid ${softnet}`]);
  });

  test("place makes Softnet's folder closed, so no other account can link Softnet before finish", async () => {
    const work = mkdtempSync(join(tmpdir(), "taskbox-work-"));
    const next = mkdtempSync(join(tmpdir(), "taskbox-next-"));
    mkdirSync(join(next, "bin"));
    const run = async (cmd: string, args: string[]) => {
      if (cmd === "/usr/bin/tar" && args.includes("tart.app")) return;
      writeFileSync(join(args[args.length - 1]!, "softnet"), "softnet");
    };
    await TART_KIT.place({ files: { tart: "t", softnet: "s" }, work, next, run, setuid: async () => {} });
    expect(statSync(join(next, "softnet")).mode & 0o777).toBe(0o700);
  });

  test("the Softnet row fails a Softnet with a second hard link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    const softnet = installWith(dir, "folder");
    const p = { ...paths(dir, testBox()), softnet };
    linkSync(softnet, join(dir, "copy"));
    expect((await softnetRow({ paths: p })).detail).toContain("hard link");
  });

  test("an install from before the folder gets its setuid bit in bin, and no folder calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    const softnet = installWith(dir, "bin");
    const calls: string[] = [];
    await TART_KIT.finish(dir, "taskbox", async (p) => void calls.push(`setuid ${p}`), async (cmd, args) => void calls.push(`${cmd} ${args.join(" ")}`));
    expect(calls).toEqual([`setuid ${softnet}`]);
  });

  test("the Softnet row fails a folder open to others, one not root's, or a link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    installWith(dir, "folder");
    const p = { ...paths(dir, testBox()), softnet: join(dir, "softnet/softnet") };
    for (const mode of [0o755, 0o750]) {
      chmodSync(join(dir, "softnet"), mode);
      expect(await softnetRow({ paths: p })).toMatchObject({ status: "FAIL", detail: expect.stringContaining("open to other") });
    }
    // 700 but this user's, standing in for not root's.
    chmodSync(join(dir, "softnet"), 0o700);
    expect(await softnetRow({ paths: p })).toMatchObject({ status: "FAIL", detail: expect.stringContaining("not root's") });
    const linked = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    symlinkSync(join(dir, "softnet"), join(linked, "softnet"));
    expect(await softnetRow({ paths: { ...p, softnet: join(linked, "softnet/softnet") } })).toMatchObject({ status: "FAIL", detail: expect.stringContaining("isn't a folder") });
  });

  test("a folder this user can't read is listed by its name, so another account's check compares the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    installWith(dir, "folder");
    writeFileSync(join(dir, "app/a.ts"), "a");
    chmodSync(join(dir, "softnet"), 0o000);
    try {
      expect(listFiles(dir)).toEqual(["app/a.ts", "softnet/"]);
      expect(hashTree(dir)["softnet/"]).toBe("closed");
    } finally {
      chmodSync(join(dir, "softnet"), 0o700);
    }
    expect(listFiles(dir)).toEqual(["app/a.ts", "softnet/softnet"]);
  });

  test("keepInert clears the setuid bit where each layout keeps Softnet", async () => {
    for (const layout of ["folder", "bin"] as const) {
      const sys = new FakeSys();
      chmods(sys);
      const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
      const softnet = installWith(dir, layout);
      await keepInert(sys, dir);
      expect(statSync(softnet).mode & 0o4000).toBe(0);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  // Two installs behind the links, as the code makes them; the kept one in either layout.
  function undoTo(layout: "folder" | "bin") {
    const sys = new FakeSys();
    const calls = chmods(sys);
    // The guard runs, so undo restarts it on the kept code.
    fakeLaunchd(sys, new Set([GUARD_LABEL]));
    quietBox(sys);
    servicesObey(sys);
    const p = paths(tempRoot(), testBox());
    rmSync(p.opt, { recursive: true, force: true });
    const opt = join(p.opt, "..");
    mkdirSync(join(opt, "taskbox-aaaa0000aaaa-AAAAAA"));
    mkdirSync(join(opt, "taskbox-c0ffee0c0ffe-BBBBBB"));
    symlinkSync("taskbox-aaaa0000aaaa-AAAAAA", p.prev);
    symlinkSync("taskbox-c0ffee0c0ffe-BBBBBB", p.opt);
    installWith(p.prev, layout);
    chmodSync(join(p.prev, layout === "folder" ? "softnet/softnet" : "bin/softnet"), 0o755);
    installWith(p.opt, "folder");
    writeFileSync(join(p.prev, "app/versions.json"), JSON.stringify({ bun: { version: "1.4.4" } }));
    writeFileSync(join(p.opt, "app/versions.json"), JSON.stringify({ $undoFloor: { bun: "1.4.4" }, bun: { version: "1.4.4" } }));
    writeFileSync(join(p.prev, "installed.json"), JSON.stringify({ commit: "prev0000aaaa", pr: 4, title: "older", format: 2, files: hashTree(p.prev) }));
    writeFileSync(p.installed, JSON.stringify({ commit: "c0ffee0", pr: 5, title: "newer", format: 2, files: hashTree(p.opt) }));
    const before = join(opt, "taskbox-aaaa0000aaaa-AAAAAA");
    const d: OpsDeps = { sys, paths: p, uid: 501, serviceUid: 502, rootUid: process.getuid!(), say: () => {}, ask: async () => "yes" };
    return { d, calls, before };
  }

  test("undo to a kept install in the new layout closes its Softnet folder before it opens the install", async () => {
    const { d, calls, before } = undoTo("folder");
    expect(await undo(d)).toBe(0);
    const f = join(before, "softnet");
    expect(calls.slice(0, 5)).toEqual([`700 ${f}`, `-N ${f}`, `+a user:taskbox allow list,search ${f}`, `4755 ${f}/softnet`, `755 ${before}`]);
  });

  test("undo to a kept install from before the folder sets its bin Softnet and makes no folder calls", async () => {
    const { d, calls, before } = undoTo("bin");
    expect(await undo(d)).toBe(0);
    expect(calls.slice(0, 2)).toEqual([`4755 ${before}/bin/softnet`, `755 ${before}`]);
  });
});

// Edge cases found by an independent tester: an update from the last release, and a restart after a stale beat.
describe("an update from the last release", () => {
  // `taskbox update` runs the installed release's code (install.ts), so the v2.5.x updater lays the
  // new install out with its own TART_KIT: Softnet in bin, no Softnet folder. The new code's paths
  // name softnet/softnet.
  test("the Softnet row on an install the v2.5.x updater laid out answers, rather than erroring", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin/softnet"), "softnet");
    chmodSync(join(dir, "bin/softnet"), 0o4755);
    const p = { ...paths(dir, testBox()), softnet: join(dir, "softnet/softnet") };
    const softnetRow = TART_KIT.checks[0]![1];
    // An error here is "the check errored" in every pre-start check, so no VM starts on the box.
    await expect(softnetRow({ paths: p })).resolves.toBeDefined();
    expect((await softnetRow({ paths: p })).status).toBe("FAIL");
  });

  // An install as the v2.5.x updater lays it out, with its record.
  function oldLayout(dir: string) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin/bun"), "bun");
    writeFileSync(join(dir, "bin/softnet"), "softnet");
    // Bun's chmodSync can drop the setuid bit (install.ts setSetuid), so chmod sets it.
    Bun.spawnSync(["/bin/chmod", "4755", join(dir, "bin/softnet")]);
    writeFileSync(join(dir, "installed.json"), JSON.stringify({ commit: "c0ffee0", files: hashTree(dir) }));
  }
  // chmod for real, except the ACL calls, which name a service account this Mac may not have: those are recorded only.
  const recorder = (calls: string[], failOn?: string) => async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (args[0] === failOn) throw new Error("chmod failed");
    if (cmd === "/bin/chmod" && args[0] !== "-N" && args[0] !== "+a") expect(Bun.spawnSync([cmd, ...args]).exitCode).toBe(0);
  };

  test("settle moves Softnet to its folder, closed to all but the service, with the record, once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    oldLayout(dir);
    const calls: string[] = [];
    expect(await TART_KIT.settle(dir, "taskbox", recorder(calls))).toBe(true);
    const folder = join(dir, "softnet");
    const from = join(dir, "bin/softnet");
    const to = join(folder, "softnet");
    expect(calls).toEqual([`/bin/chmod 700 ${folder}`, `/bin/chmod -N ${folder}`, `/bin/chmod +a user:taskbox allow list,search ${folder}`, `/bin/chmod 4755 ${to}`, `/bin/chmod u-s ${from}`]);
    expect(existsSync(from)).toBe(false);
    expect(statSync(to).mode & 0o7777).toBe(0o4755);
    // The record matches the tree again, so "Installed files match" holds.
    expect(JSON.parse(readFileSync(join(dir, "installed.json"), "utf8")).files).toEqual(hashTree(dir));
    expect(await TART_KIT.settle(dir, "taskbox", recorder(calls))).toBe(false);
    expect(calls).toHaveLength(5);
  });

  test("a hard link to the old Softnet, made while any account could reach it, is no longer setuid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    oldLayout(dir);
    const link = join(mkdtempSync(join(tmpdir(), "taskbox-other-")), "softnet");
    linkSync(join(dir, "bin/softnet"), link);
    expect(await TART_KIT.settle(dir, "taskbox", recorder([]))).toBe(true);
    expect(statSync(link).mode & 0o4000).toBe(0);
    // A new file, so the link isn't Softnet's, and the Softnet row would see a second link if it were.
    expect(statSync(join(dir, "softnet/softnet")).ino).not.toBe(statSync(link).ino);
    expect(statSync(join(dir, "softnet/softnet")).nlink).toBe(1);
  });

  // A settle that stops at a step (before the copy, or after it with the old file still setuid) is
  // finished by the next, which clears the old file.
  test.each(["+a", "u-s"])("a settle that stops at chmod %s is finished by the next", async (failOn) => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    oldLayout(dir);
    await expect(TART_KIT.settle(dir, "taskbox", recorder([], failOn))).rejects.toThrow("chmod failed");
    expect(existsSync(join(dir, "bin/softnet"))).toBe(true);
    expect(await TART_KIT.settle(dir, "taskbox", recorder([]))).toBe(true);
    expect(existsSync(join(dir, "bin/softnet"))).toBe(false);
    expect(statSync(join(dir, "softnet/softnet")).mode & 0o7777).toBe(0o4755);
    expect(JSON.parse(readFileSync(join(dir, "installed.json"), "utf8")).files).toEqual(hashTree(dir));
  });

  test("an install in this layout is left as it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taskbox-inst-"));
    mkdirSync(join(dir, "softnet"));
    writeFileSync(join(dir, "softnet/softnet"), "softnet");
    const calls: string[] = [];
    expect(await TART_KIT.settle(dir, "taskbox", recorder(calls))).toBe(false);
    expect(calls).toEqual([]);
  });

  // /opt/taskbox linked to an install the old updater laid out, and the guard's settler on it.
  function box() {
    const sys = new FakeSys();
    const me = process.getuid!();
    sys.responders.push((cmd, args) => {
      if (cmd === "/usr/bin/id" && args.join(" ") === "-u taskbox") return { code: 0, stdout: `${me}\n`, stderr: "" };
      if (cmd === "/bin/chmod") return { code: 0, stdout: "", stderr: "" };
      return undefined;
    });
    const p = paths(tempRoot(), testBox());
    rmSync(p.opt, { recursive: true, force: true });
    const inst = join(p.opt, "../taskbox-c0ffee0c0ffe-AAAAAA");
    mkdirSync(inst);
    oldLayout(inst);
    symlinkSync("taskbox-c0ffee0c0ffe-AAAAAA", p.opt);
    const log = new Log(join(inst, "../guard.log"));
    return { sys, p, inst, settle: settler(sys, p, log) };
  }
  const slotIs = (p: ReturnType<typeof paths>, sys: FakeSys, phase: string) => writeLoopState(p, { slotCount: 1, slots: { "1": { beat: beatFor(phase, sys.now()) } } });

  test("the guard moves Softnet once no VM is starting, so a loop from before finds it while it starts one", async () => {
    const { sys, p, inst, settle } = box();
    slotIs(p, sys, "starting a VM");
    await settle();
    expect(existsSync(join(inst, "bin/softnet"))).toBe(true);
    slotIs(p, sys, "waiting for a job");
    await settle();
    expect(existsSync(join(inst, "bin/softnet"))).toBe(false);
    expect(existsSync(join(inst, "softnet/softnet"))).toBe(true);
  });

  test("the guard never moves Softnet in an install other than the one it started with, such as after an undo", async () => {
    const { inst, settle } = box();
    writeFileSync(join(inst, "installed.json"), JSON.stringify({ commit: "older00", files: hashTree(inst) }));
    await settle();
    expect(existsSync(join(inst, "bin/softnet"))).toBe(true);
  });
});

describe("a restart after a stale beat", () => {
  // The guard kicks a loop whose beat it reads stale on two passes a minute apart, trusting that a
  // loop that has just started writes its own beat first (loopwatch.ts).
  test("the loop's fresh beat is in place before it stops a leftover VM", async () => {
    const sys = new FakeSys();
    const d = loopDeps(sys, tempRoot());
    const old = sys.now() - 3600_000;
    writeLoopState(d.paths, { slotCount: 1, slots: { "1": { slot: "waiting", beat: { at: old, phase: "waiting", until: old + 180_000 } } } });
    let staleAtStop: unknown = "never stopped";
    sys.responders.push((cmd, args) => {
      if (!cmd.endsWith("/tart")) return undefined;
      if (args[0] === "list") return { code: 0, stderr: "", stdout: JSON.stringify([{ Name: CFG.image, Source: "OCI" }, { Name: "job-old-abcdef", Source: "local" }]) };
      if (args[0] === "stop" && args[1] === "job-old-abcdef" && staleAtStop === "never stopped") {
        staleAtStop = staleBeat(readLoop(d.paths.loopState), sys.now()) ?? null;
        // End the loop here: its next state write throws.
        mkdirSync(`${d.paths.loopState}.tmp`, { recursive: true });
      }
      return undefined;
    });
    await runLoop(d).catch(() => {});
    expect(staleAtStop).toBeNull();
  });
});
