// Diagnosing a Mac from a paired one, end to end over the real socket and HTTP: taskbox log, about, vm list,
// vm stop and exec, each audited on the Mac it reads or acts on, and each saying plainly when that Mac's
// version can't do it. No secret leaves in a log or about answer.
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ask, request } from "../src/shell/socket.ts";
import { scrub } from "../src/shell/secrets.ts";
import { aboutLines, launchdOf, pkgOf, readMac } from "../src/shell/about.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { cli, e2e, macAt, twoMacs, until } from "./e2e-kit.ts";
import { id as idOf } from "./shell-kit.ts";
import { FakeVm } from "./work-fake.ts";


const logLines = (path: string, lines: number, width: number) => {
  mkdirSync(dirname(path), { recursive: true });
  for (let i = 0; i < lines; i++) appendFileSync(path, `${String(i).padStart(4, "0")} ${"z".repeat(width - 5)}\n`);
};


describe("taskbox log MAC", () => {
  for (const [what, lines, width] of [["1 KB", 10, 100], ["9 KB", 100, 92], ["64 KB, the most it sends", 100, 650]] as const)
    e2e(`a ${what} tail arrives whole, here and from a paired Mac; the box logs who read it`, async (fm) => {
      const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
      logLines(box.agent.d.paths.log, lines, width);
      expect(await cli(fm, here, ["log", "box"])).toBe(0);
      const got = here.out.join("\n").split("\n");
      expect(got.length).toBe(lines);
      expect(got.at(-1)).toStartWith(String(lines - 1).padStart(4, "0"));
      expect(box.logs).toContain("mac-a read this Mac's log");
      // The same tail on the box itself, through its own socket.
      box.out.length = 0;
      expect(await cli(fm, box, ["log"])).toBe(0);
      expect(box.out.join("\n").split("\n").length).toBe(lines);
    }, 30_000);
});

describe("taskbox about", () => {
  e2e("here and for a paired Mac: the running version, when and why it started, and the install; audited there", async (fm) => {
    const { here, box } = await twoMacs(fm);
    expect(await cli(fm, here, ["about", "box", "--json"])).toBe(0);
    const a = JSON.parse(here.out.at(-1)!);
    expect(a).toMatchObject({ name: "box", version: box.agent.d.version, install: { state: "installed" }, started: { why: "first start" }, launchd: { label: "is.seams.taskbox.agent" } });
    expect(a.pid).toBe(process.pid);
    expect(box.logs).toContain("mac-a read about this Mac");
    here.out.length = 0;
    expect(await cli(fm, here, ["about"])).toBe(0);
    expect(here.out[0]).toBe(`mac-a: taskbox ${here.agent.d.version}, installed`);
    expect(here.out.join("\n")).toMatch(/started .*: first start/);
    here.out.length = 0;
    expect(await cli(fm, here, ["about", "nowhere"])).toBe(1);
    expect(here.out.at(-1)).toMatch(/No Mac called nowhere here/);
  }, 30_000);

  e2e("a Mac whose version can't answer it says which version it runs, and how to update it", async (fm) => {
    const { here, box } = await twoMacs(fm);
    // Its status reply carried no list of ops: an older taskbox.
    here.agent.peers.ops.set(box.agent.model.self.id, undefined);
    expect(await cli(fm, here, ["about", "box"])).toBe(1);
    expect(here.out.at(-1)).toBe(`box runs taskbox ${here.agent.model.machines[box.agent.model.self.id]!.read!.status.version}, which can't answer taskbox about. Update it: taskbox update, on box (or Check for Updates… in Taskbox's menu there).`);
    // Not read yet: it's asked, and an older Mac's refusal of a message it doesn't know reads the same way.
    here.agent.peers.ops.delete("box");
    here.agent.send = async () => ({ ok: false, why: "box's answer: not a taskbox message for this Mac" });
    here.out.length = 0;
    expect(await cli(fm, here, ["vm", "list", "box"])).toBe(1);
    expect(here.out.at(-1)).toMatch(/^box runs taskbox .*, which can't list its VMs\. Update it: taskbox update, on box/);
  }, 30_000);
});

describe("taskbox update MAC", () => {
  e2e("a paired Mac has its Sparkle check there, audited there; one that doesn't update itself, or is older, says so", async (fm) => {
    const { here, box } = await twoMacs(fm);
    // The box here runs outside an installed app: it says so, by name.
    expect(await cli(fm, here, ["update", "box"])).toBe(1);
    expect(here.out.at(-1)).toContain("taskbox on box isn't running from its installed app, so it doesn't update itself");
    expect(box.logs).toContain("mac-a asked this Mac to update");
    // Installed there: its Sparkle checks now, and the box shows who asked.
    let asked = 0;
    (box.agent.d as { update?: () => Promise<Record<string, unknown>> }).update = async () => (asked++, { ok: true, checking: true });
    here.out.length = 0;
    expect(await cli(fm, here, ["update", "box"])).toBe(0);
    expect(here.out.at(-1)).toBe("box: Taskbox is checking for a newer version. A newer one installs now, and taskbox restarts on it once no work runs. taskbox about box shows its version and how the check went.");
    expect(box.agent.notices.map((n) => n.text)).toContainEqual("mac-a asked taskbox here to update");
    expect(asked).toBe(1);
    // A box older than taskbox update MAC.
    here.agent.peers.ops.set(box.agent.model.self.id, ["about", "vm-list", "vm-stop"]);
    expect(await cli(fm, here, ["update", "box"])).toBe(1);
    expect(here.out.at(-1)).toBe(`box runs taskbox ${here.agent.model.machines[box.agent.model.self.id]!.read!.status.version}, which can't be updated from another Mac. Update it: taskbox update, on box (or Check for Updates… in Taskbox's menu there).`);
  }, 30_000);
});

describe("taskbox update MAC, with Taskbox closed there", () => {
  // Taskbox checks for updates, so with it closed nothing would: the person is told so, and what to do, never
  // "checking". Its own watch says it is open; once that closes, it isn't.
  e2e("says Taskbox isn't open there and what to do; with it open, Sparkle checks", async (fm) => {
    let asked = 0;
    const { here, box } = await twoMacs(fm, "vm,host", async () => (asked++, { ok: true, checking: true }));
    expect(await cli(fm, here, ["update", "box"])).toBe(1);
    expect(here.out.at(-1)).toBe("Taskbox isn't open on box, so nothing there checks for updates: open Taskbox on box (Screen Sharing works for a Mac you reach remotely), then try again");
    expect(asked).toBe(0);
    let open = true;
    void request(box.agent.d.paths.socket, { op: "watch", app: true }, () => open).catch(() => undefined);
    await until(fm, "Taskbox's watch", () => box.agent.appOpen === 1, 30);
    expect(await cli(fm, here, ["update", "box"])).toBe(0);
    expect(here.out.at(-1)).toMatch(/^box: Taskbox is checking for a newer version/);
    expect(asked).toBe(1);
    // Taskbox quits: its watch closes at the next line it gets, and it is closed again.
    open = false;
    box.agent.saidUpdate({ state: "failed", why: "the feed didn't answer" });
    await until(fm, "the watch to close", () => box.agent.appOpen === 0, 30);
    expect(await cli(fm, here, ["update", "box"])).toBe(1);
    expect(asked).toBe(1);
  }, 30_000);
});

describe("taskbox vm list and vm stop", () => {
  e2e("a job's VM and a leaked clone show with what they're for; stopping them cancels the job and deletes the clone", async (fm) => {
    const { here, box } = await twoMacs(fm);
    fm.commands.set("long", (_a, c) => c.line(STARTED));
    const placed = await cli(fm, here, ["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "vmjob", "--on", "box", "--detach", "--", "long"]);
    expect(placed).toBe(0);
    await until(fm, "the job to run", () => box.agent.model.items.vmjob?.state === "running");
    // The box deletes a leaked clone at its next turn, and cli() moves fake time (a turn fires within it, however
    // slow the machine): the leak is listed and stopped with the clock still, then let go with it moving.
    fm.vms.set("tb-leaked", new FakeVm("linux"));
    here.out.length = 0;
    expect(await here.cli(["vm", "list", "box", "--json"])).toBe(0);
    const list = JSON.parse(here.out.at(-1)!) as { name: string; vms: { name: string; state: string; for: string; item?: string }[] };
    expect(list.name).toBe("box");
    expect(list.vms).toContainEqual(expect.objectContaining({ name: "tb-vmjob", state: "running", item: "vmjob", for: "job vmjob (linux, from mac-a, running)" }));
    expect(list.vms).toContainEqual(expect.objectContaining({ name: "tb-leaked", state: "stopped", for: "nothing: no work owns it, so taskbox deletes it" }));
    expect(box.logs).toContain("mac-a listed this Mac's VMs");
    // taskbox deletes a leaked clone by itself at its next turn; vm stop does it now.
    expect(await here.cli(["vm", "stop", "tb-leaked", "box"])).toBe(0);
    expect(here.out.at(-1)).toBe("box: stopping and deleting tb-leaked (nothing: no work owns it, so taskbox deletes it)");
    await until(fm, "the leaked clone to go", () => !fm.vms.has("tb-leaked"));

    here.out.length = 0;
    expect(await cli(fm, here, ["vm", "stop", "tb-vmjob", "box"])).toBe(0);
    expect(here.out.at(-1)).toBe("box: tb-vmjob runs vmjob: cancelled it, and its VM is deleted as it ends");
    expect(box.agent.notices.map((n) => n.text)).toContain("mac-a stopped tb-vmjob: job vmjob (linux, from mac-a, running)");
    await until(fm, "the job to end", () => box.agent.model.items.vmjob?.state === "cancelled");
    expect(fm.vms.has("tb-vmjob")).toBe(false);

    expect(await cli(fm, here, ["vm", "stop", "someone-elses", "box"])).toBe(1);
    expect(here.out.at(-1)).toMatch(/isn't one of taskbox's VMs.*never touches any other/);
    expect(await cli(fm, here, ["vm", "stop", "tb-nothing", "box"])).toBe(1);
    expect(here.out.at(-1)).toBe("box has no VM tb-nothing: taskbox vm list box shows them");
  }, 30_000);
});

describe("taskbox vm stop, a clone in progress", () => {
  e2e("a job's VM still cloning its image lists as cloning; stopping it ends the clone and cancels the job", async (fm) => {
    const { here, box } = await twoMacs(fm);
    fm.holdClones = true;
    expect(await cli(fm, here, ["run", "--kind", "linux", "--memory", "2", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "slow", "--on", "box", "--detach", "--", "make"])).toBe(0);
    await until(fm, "the clone to start", () => fm.children.some((c) => c.o.argv[1] === "clone" && c.o.argv.includes("tb-slow")));
    here.out.length = 0;
    expect(await cli(fm, here, ["vm", "list", "box"])).toBe(0);
    expect(here.out).toContainEqual(expect.stringMatching(/^tb-slow +cloning +since \d\d:\d\d +job slow \(linux, from mac-a, starting\)$/));
    expect(await cli(fm, here, ["vm", "stop", "tb-slow", "box"])).toBe(0);
    await until(fm, "the job to be cancelled", () => box.agent.model.items.slow?.state === "cancelled");
    expect(fm.children.find((c) => c.o.argv[1] === "clone" && c.o.argv.includes("tb-slow"))!.killed).toEqual(["KILL"]);
    expect(fm.vms.has("tb-slow")).toBe(false);
  }, 30_000);
});

describe("taskbox exec", () => {
  e2e("one command on a paired Mac: its output here, its exit status, no code sent; logged and shown there", async (fm) => {
    const { here, box } = await twoMacs(fm);
    fm.commands.set("fails", (a, c) => (c.err(STARTED), c.line(`said ${a.slice(1).join(" ")}`), c.err("warned on stderr"), c.exit({ code: 3 })));
    expect(await cli(fm, here, ["exec", "box", "--", "fails", "with", "three"])).toBe(3);
    // stdout here on stdout; stderr and taskbox's own words on stderr.
    expect(here.out).toEqual(["said with three"]);
    expect(here.err).toContain("warned on stderr");
    expect(here.err.at(-1)).toMatch(/^taskbox: exec-[0-9a-f]+ done: exit 3$/);
    const id = Object.keys(box.agent.model.items).find((i) => i.startsWith("exec-"))!;
    expect(box.agent.model.items[id]).toMatchObject({ kind: "host", from: idOf("mac-a"), state: "done", reason: "exit 3" });
    expect(box.agent.notices.map((n) => n.text)).toContain(`a host job from mac-a runs here: ${id}`);
    // Its command is in no notice and no log line: paired Macs read the log, and reports carry it.
    expect([...box.agent.notices.map((n) => n.text), ...box.logs].join("\n")).not.toContain("fails with three");
    expect(fm.argvs.some((a) => a[0] === "/usr/bin/tar")).toBe(false); // no code was packed or sent
    // Any other reader of its log gets it as one stream, with no marks.
    here.out.length = 0;
    expect(await cli(fm, here, ["job", "logs", id, "box"])).toBe(0);
    expect(here.out.slice(0, 2)).toEqual(["said with three", "warned on stderr"]);
    expect(here.out.join("\n")).not.toMatch(/[\u0002\u0003]/);

    here.out.length = 0;
    expect(await cli(fm, here, ["exec", "box", "--json", "--", "fails", "hi"])).toBe(3);
    expect(JSON.parse(here.out.at(-1)!)).toMatchObject({ ok: true, mac: "box", state: "done", reason: "exit 3", exit: 3, stdout: "said hi", stderr: "warned on stderr" });
  }, 30_000);

  e2e("past --timeout it's cancelled there and exits 124; here, it runs on this Mac", async (fm) => {
    const { here, box } = await twoMacs(fm);
    fm.commands.set("hang", (_a, c) => c.line(STARTED));
    expect(await cli(fm, here, ["exec", "box", "--timeout", "30s", "--", "hang"])).toBe(124);
    expect(here.err.at(-1)).toMatch(/^taskbox: exec-[0-9a-f]+ ran past --timeout 30s: cancelled$/);
    const id = Object.keys(box.agent.model.items).find((i) => i.startsWith("exec-"))!;
    await until(fm, "the command to be cancelled there", () => box.agent.model.items[id]?.state === "cancelled");
    expect(box.agent.model.items[id]!.reason).toBe("cancelled by mac-a");

    box.out.length = 0;
    expect(await cli(fm, box, ["exec", "--", "echo", "local"])).toBe(0);
    expect(box.out).toContain("ran echo local");
    expect(box.logs.some((l) => /^a host job from this Mac runs here: exec-/.test(l))).toBe(true);
    expect(box.logs.join("\n")).not.toContain("echo local");
  }, 30_000);

  e2e("it's host jobs: a Mac that doesn't offer it says so, and with Ask first it waits for a person there", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm");
    expect(await cli(fm, here, ["exec", "box", "--", "echo", "hi"])).toBe(1);
    expect(here.out.at(-1)).toBe("box didn't take it: this Mac doesn't offer host jobs: turn it on in this Mac's Taskbox menu, under Settings, then run it again");
    expect(await box.cli(["offer", "vm,host,ask"])).toBe(0);
    here.out.length = 0;
    expect(await cli(fm, here, ["exec", "box", "--timeout", "1m", "--", "echo", "hi"])).toBe(124);
    expect(here.err).toContainEqual(expect.stringMatching(/^taskbox: exec-[0-9a-f]+ is waiting for a person to approve it\.\.\.$/));
    expect(Object.values(box.agent.model.items).find((i) => i.id.startsWith("exec-"))?.state).toBe("cancelled");
    expect(box.logs).toContainEqual(expect.stringMatching(/^a host job from mac-a asks to run here: exec-[0-9a-f]+$/));
    expect(box.logs.join("\n")).not.toContain("echo hi");
  }, 30_000);
});

describe("secrets never leave in log or about", () => {
  const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0zv1example\nabc\n-----END RSA PRIVATE KEY-----";
  const GH = `ghs_${"A1b2".repeat(9)}`;
  const JWT = `eyJhbGciOiJSUzI1NiJ9.${"eyJpc3MiOjF9"}xx.${"s1gnatureXYZ".repeat(3)}`;
  const TUNNEL = `eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0${"QUJD".repeat(10)}`;

  test("the scrub cuts private keys, GitHub's tokens, signed and tunnel tokens, and each value it's given", () => {
    const t = scrub(`a ${PEM} b ${GH} c ${JWT} d ${TUNNEL} e held-secret-123`, ["held-secret-123"]);
    for (const s of [PEM, "MIIEowIBAAKCAQEA0zv1example", GH, JWT, TUNNEL, "held-secret-123"]) expect(t).not.toContain(s);
    expect(t).toContain("[private key removed]");
    expect(scrub("plain log line: box answered in 12 ms")).toBe("plain log line: box answered in 12 ms");
  });

  e2e("a log holding them reads without them, here and from a paired Mac; about holds no key", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    mkdirSync(dirname(box.agent.d.paths.log), { recursive: true });
    appendFileSync(box.agent.d.paths.log, `github: ${GH}\njwt ${JWT}\nTUNNEL_TOKEN=${TUNNEL}\n${PEM}\nlast line\n`);
    for (const [m, argv] of [[here, ["log", "box"]], [box, ["log"]], [here, ["about", "box", "--json"]], [box, ["about", "--json"]]] as const) {
      m.out.length = 0;
      expect(await cli(fm, m, [...argv])).toBe(0);
      const text = m.out.join("\n");
      for (const s of [GH, JWT, TUNNEL, "MIIEowIBAAKCAQEA0zv1example", box.agent.d.key.key, here.agent.d.key.key, box.agent.d.person!()!]) expect(text).not.toContain(s);
    }
    expect((await ask(box.agent.d.paths.socket, { op: "log" })).tail).toEndWith("last line");
  }, 30_000);
});

describe("what about reads", () => {
  test("launchd's, the pkg receipt's and the agent's own words", () => {
    const text = "gui/501/is.seams.taskbox.agent = {\n\tactive count = 1\n\tstate = running\n\n\tprogram identifier = Contents/Helpers/taskbox (mode: 2)\n\tpid = 4242\n\tlast exit code = 0\n\tendpoints = {\n\t\tstate = active\n\t}\n}";
    expect(launchdOf("is.seams.taskbox.agent", text)).toEqual({ label: "is.seams.taskbox.agent", state: "running", pid: 4242, lastExit: "0" });
    expect(launchdOf("is.seams.taskbox.agent", undefined)).toEqual({ label: "is.seams.taskbox.agent", state: "not loaded" });
    expect(pkgOf("package-id: is.seams.taskbox\nversion: 4.0.0-rc.3\nvolume: /\nlocation: /\ninstall-time: 1765100000\n")).toEqual({ version: "4.0.0-rc.3", at: 1765100000_000 });
    expect(pkgOf("No receipt for 'is.seams.taskbox' found at '/'.")).toBeUndefined();
  });

  test("a last exit of launchd's after a restart taskbox asked for isn't read as a crash", () => {
    const base = { name: "mac-a", version: "4.0.0", pid: 1, install: { state: "installed", version: "4.0.0" } };
    const launchd = { label: "is.seams.taskbox.agent", state: "running", pid: 1, lastExit: "1" };
    const rest = { identity: "release" as const, launchd, app: { path: "" }, cli: { path: "" }, tart: { path: "", present: false, version: "" }, softnet: false, disk: {}, memory: {}, tailscale: { state: "up" } };
    const launchdLine = (started: { at: number; why: string; clean?: true }) => aboutLines({ ...base, started, ...rest } as never).find((l) => l.includes("launchd"))!;
    expect(launchdLine({ at: 0, why: "updated from 4.0.0-rc.5", clean: true })).toContain("last exit 1: the restart taskbox asked for, not a crash");
    expect(launchdLine({ at: 0, why: "restarted after it stopped unexpectedly" })).toContain("last exit 1");
    expect(launchdLine({ at: 0, why: "restarted after it stopped unexpectedly" })).not.toContain("not a crash");
  });

  test("every tool it runs is Apple's, by full path, or taskbox's own CLI; it changes nothing", async () => {
    const ran: string[][] = [];
    const run = async (argv: string[]) => (ran.push(argv), { code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false });
    const m = await readMac({ run, uid: 501, label: "is.seams.taskbox.agent", identity: "release", app: "/nonexistent/Taskbox.app", cli: "/nonexistent/taskbox", pkgId: "is.seams.taskbox", tart: { path: "/nonexistent/tart", version: "2.41.1" }, softnet: () => false, tailscale: async () => "not-up", address: () => undefined });
    expect(ran.map((a) => a[0])).toEqual(["/bin/launchctl", "/usr/bin/plutil", "/usr/sbin/pkgutil", "/usr/bin/sw_vers", "/usr/bin/osascript", "/usr/sbin/sysctl", "/usr/sbin/sysctl"]);
    expect(ran.find((a) => a[0] === "/bin/launchctl")).toEqual(["/bin/launchctl", "print", "gui/501/is.seams.taskbox.agent"]);
    expect(m).toMatchObject({ identity: "release", launchd: { state: "not loaded" }, tart: { present: false }, softnet: false, disk: {}, tailscale: { state: "not-up" } });
  });

  // ps names the process as launchd started it ("taskbox"), not by path: the agent says the file it runs from.
  test("runs from: the agent's own executable, read when it started", async () => {
    const run = async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false });
    const exe = "/Applications/Taskbox.app/Contents/Helpers/taskbox";
    const m = await readMac({ run, uid: 501, exe, label: "is.seams.taskbox.agent", identity: "release", app: "/nonexistent/Taskbox.app", cli: "/nonexistent/taskbox", tart: { path: "/nonexistent/tart", version: "2.41.1" }, softnet: () => false, tailscale: async () => "up", address: () => undefined });
    expect(m.path).toBe(exe);
    const lines = aboutLines({ name: "mac-a", version: "4.0.0", pid: 1, started: { at: 0, why: "first start" }, install: { state: "installed", version: "4.0.0" }, ...m });
    expect(lines).toContain(`  runs from  ${exe}`);
  });

  test("a dev build reads its own app and agent, and no pkg receipt, and says it's a dev build", async () => {
    const ran: string[][] = [];
    const run = async (argv: string[]) => (ran.push(argv), { code: 1, stdout: "", stderr: "", timedOut: false, tooBig: false });
    const app = "/tmp/build/Taskbox.app";
    const m = await readMac({ run, uid: 501, label: "is.seams.taskbox.dev.agent", identity: "dev", app, cli: `${app}/Contents/Helpers/taskbox`, tart: { path: "/nonexistent/tart", version: "2.41.1" }, softnet: () => false, tailscale: async () => "up", address: () => undefined });
    expect(ran.some((a) => a[0] === "/usr/sbin/pkgutil")).toBe(false);
    expect(ran).toContainEqual(["/bin/launchctl", "print", "gui/501/is.seams.taskbox.dev.agent"]);
    expect(ran).toContainEqual(["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", `${app}/Contents/Info.plist`]);
    const lines = aboutLines({ name: "mac-a", version: "4.0.0-rc.4", pid: 1, started: { at: 0, why: "first start" }, install: { state: "installed", version: "4.0.0-rc.4" }, ...m });
    expect(lines[0]).toBe("mac-a: taskbox 4.0.0-rc.4 (dev build), installed");
    expect(lines.join("\n")).toContain("a dev build, built with app/build.sh");
    expect(lines.join("\n")).toContain(`app        not found at ${app}`);
  });

  e2e("a Mac partway through setup still answers about", async (fm) => {
    const m = await macAt("fresh", fm, false);
    expect(await cli(fm, m, ["about"])).toBe(0);
    expect(m.out[0]).toBe(`fresh: taskbox ${m.agent.d.version}, not-installed`);
  }, 30_000);
});
