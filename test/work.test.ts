// The work executors against a fake Mac: host jobs, VM jobs and sandboxes, warm runner VMs, the shared guard,
// and what they report to the engine. test/work-real.test.ts runs one real Linux VM, by choice.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installed } from "./engine-kit.ts";
import { FakeClock, FakeHost, fakeStats, installed as installShell, Net, personDep, testKey } from "./shell-kit.ts";
import { Agent } from "../src/shell/agent.ts";
import { lifecycle } from "../src/shell/lifecycle.ts";
import { pathsFor } from "../src/shell/store.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { WORK_EFFECTS, type WorkEffect } from "../src/shell/effects.ts";
import { orderProblem, sha256, SOURCE_FILE } from "../src/shell/work/order.ts";
import { tartRun } from "../src/shell/work/guard.ts";
import { say } from "../src/copy/copy.ts";
import { netArgs, PUBLIC_DNS } from "../src/shell/work/tart.ts";
import { LINUX_DNS, MACOS_DNS } from "../src/shell/work/vm.ts";
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { FakeVm, HOST_CLIENT, HOST_HOME, item, of, rig, SOFTNET, TART, types, UID } from "./work-fake.ts";
import { EMPTY, PACK, PREPARE, WIPE } from "../src/shell/work/host.ts";
import { tmp } from "./tmpclean.ts";

// The code's archive as the submitting Mac sent it: in the item's own folder, with its size and hash.
const sent = (root: string, id: string, bytes = "tar") => {
  mkdirSync(join(root, "items", id), { recursive: true });
  writeFileSync(join(root, "items", id, SOURCE_FILE), bytes);
  return { commit: "abc1234", size: bytes.length, sha256: sha256(Buffer.from(bytes)) };
};

describe("host jobs", () => {
  // The job's own command, as the helper's client runs it; and each step that goes through the client.
  const job = (r: ReturnType<typeof rig>) => r.mac.children.find((c) => c.o.argv[0] === HOST_CLIENT && c.o.argv[2] === "/bin/zsh");
  const steps = (r: ReturnType<typeof rig>) => r.mac.argvs.filter((a) => a[0] === HOST_CLIENT && a[1] === "run" && a[2] !== "/bin/zsh").map((a) => a.slice(2));

  test("a host job runs in the host-work account: code in, command, logs streamed, exit as the result, outputs back, its folder gone", async () => {
    const r = rig();
    r.items.set("h1", item("h1"));
    r.orders.set("h1", { source: sent(r.root, "h1"), command: ["render", "-b"], outputs: ["out/frame.png"], env: { SCENE: "a" } });
    r.mac.commands.set("render", (_a, c) => {
      c.line(STARTED);
      c.line("frame 1 done");
      c.exit({ code: 3 });
    });
    await r.work.handle({ do: "start-item", id: "h1" });
    await r.mac.advance(0);
    expect(types(r)).toEqual(["item-up", "item-beat", "item-finished"]);
    expect(of(r, "item-finished")[0]!.result).toBe("exit 3");
    expect(r.lines).toEqual([["h1", "frame 1 done"]]);
    const c = job(r)!;
    expect(c.o.argv.slice(0, 5)).toEqual([HOST_CLIENT, "run", "/bin/zsh", "-l", "-c"]);
    expect(c.o.argv.slice(6)).toEqual(["taskbox", "render", "-b"]);
    expect([c.o.group, c.o.cwd]).toEqual([true, undefined]);
    expect(c.o.stdin).toContain("export SCENE='a'");
    expect(c.o.stdin).toContain(`export TASKBOX_WORK='${HOST_HOME}/jobs/h1/src'`);
    expect(c.o.stdin).toContain(`export TMPDIR='${HOST_HOME}/jobs/h1/tmp/'`);
    // Nothing of the job's is in taskbox's own folder: the code went in through the helper, as a stream.
    const tar = r.mac.children.find((x) => x.o.argv[2] === "/usr/bin/tar")!;
    expect(tar.o.argv.slice(2)).toEqual(["/usr/bin/tar", "-xf", "-", "-C", "jobs/h1/src"]);
    expect(tar.o.stdin).toEqual({ file: join(r.root, "items", "h1", SOURCE_FILE) });
    expect(existsSync(join(r.root, "items", "h1", "src"))).toBe(false);
    await r.work.handle({ do: "clean-up", id: "h1" });
    expect(types(r).at(-1)).toBe("cleaned-up");
    expect(r.work.outputs("h1")).toBe(join(r.root, "items", "h1", "outputs.tar"));
    expect(steps(r).map((a) => (a[0] === "/bin/sh" ? [a[1], a[2] === PREPARE ? "PREPARE" : a[2] === PACK ? "PACK" : a[2] === WIPE ? "WIPE" : a[2] === EMPTY ? "EMPTY" : a[2], ...a.slice(3)] : a))).toEqual([
      ["-c", "PREPARE", "sh", "jobs/h1"],
      ["/usr/bin/tar", "-xf", "-", "-C", "jobs/h1/src"],
      ["-c", "PACK", "sh", "jobs/h1/src", "out/frame.png"],
      ["-c", "WIPE", "sh", "jobs/h1"],
      // The last host job ended: every host-work process goes, and its home is emptied.
      ["/bin/kill", "-9", "-1"],
      ["-c", "EMPTY"],
    ]);
    expect(readFileSync(r.work.logOf("h1"), "utf8")).toContain("frame 1 done");
  });

  test("host jobs that run at once each get their own folder and TMPDIR; the home is emptied only once both end", async () => {
    const r = rig();
    for (const id of ["j1", "j2"]) {
      r.items.set(id, item(id));
      r.orders.set(id, { source: sent(r.root, id), command: ["build"] });
    }
    r.mac.commands.set("build", (_a, c) => c.line(STARTED));
    await r.work.handle({ do: "start-item", id: "j1" });
    await r.work.handle({ do: "start-item", id: "j2" });
    await r.mac.advance(0);
    const kids = r.mac.children.filter((c) => c.o.argv[2] === "/bin/zsh");
    expect(kids.map((c) => [/TASKBOX_WORK='([^']+)'/.exec(String(c.o.stdin))?.[1], /TMPDIR='([^']+)'/.exec(String(c.o.stdin))?.[1]])).toEqual(["j1", "j2"].map((id) => [`${HOST_HOME}/jobs/${id}/src`, `${HOST_HOME}/jobs/${id}/tmp/`]));
    await r.work.handle({ do: "clean-up", id: "j1" });
    expect(steps(r).some((a) => a[0] === "/bin/kill")).toBe(false);
    await r.work.handle({ do: "clean-up", id: "j2" });
    expect(steps(r).filter((a) => a[0] === "/bin/kill")).toHaveLength(1);
  });

  test("a job that leaves no outputs says nothing about them: only asking for them says there are none", async () => {
    const r = rig();
    r.items.set("h3", item("h3"));
    r.orders.set("h3", { source: sent(r.root, "h3"), command: ["uname"], outputs: ["out"] });
    r.mac.commands.set("uname", (_a, c) => (c.line(STARTED), c.exit({ code: 0 })));
    r.mac.hostOutputs = false;
    await r.work.handle({ do: "start-item", id: "h3" });
    await r.mac.advance(0);
    await r.work.handle({ do: "clean-up", id: "h3" });
    expect(readFileSync(r.work.logOf("h3"), "utf8")).not.toContain("out");
    expect(r.work.outputs("h3")).toBeUndefined();
  });

  test("with the helper not allowed in Login Items, or refusing, a host job fails before anything runs, saying what to do", async () => {
    const r = rig();
    r.items.set("a", item("a"));
    r.orders.set("a", { command: ["x"] });
    r.mac.helper = "unreachable";
    await r.work.handle({ do: "start-item", id: "a" });
    expect(of(r, "item-start-failed")).toEqual([{ type: "item-start-failed", id: "a", reason: "prestart" }]);
    expect(readFileSync(r.work.logOf("a"), "utf8")).toContain(say("hostwork.unreachable"));
    r.items.set("b", item("b"));
    r.orders.set("b", { command: ["x"] });
    r.mac.helper = { refused: "name-taken the-box-host" };
    await r.work.handle({ do: "start-item", id: "b" });
    expect(readFileSync(r.work.logOf("b"), "utf8")).toContain(say("hostwork.name-taken", { name: "the-box-host" }));
    r.items.set("c", item("c"));
    r.orders.set("c", { command: ["x"] });
    r.mac.helper = "ok";
    r.openHomes = ["/Users/someone"];
    await r.work.handle({ do: "start-item", id: "c" });
    expect(readFileSync(r.work.logOf("c"), "utf8")).toContain(say("hostwork.home-open", { path: "/Users/someone" }));
    expect(job(r)).toBeUndefined();
  });

  test("a command that never starts is a failed launch, never Done, even with exit 0", async () => {
    const r = rig();
    r.items.set("h2", item("h2"));
    r.orders.set("h2", { command: ["nope"] });
    r.mac.commands.set("nope", (_a, c) => {
      c.line("taskbox: nope: command not found");
      c.exit({ code: 0 });
    });
    await r.work.handle({ do: "start-item", id: "h2" });
    await r.mac.advance(0);
    expect(types(r)).toEqual(["item-start-failed"]);
    expect(of(r, "item-start-failed")[0]!.reason).toBe("prestart");
  });

  test("a bad order, a missing order, an unknown field and secrets on no-secrets work fail before anything starts", async () => {
    const r = rig();
    r.items.set("a", item("a"));
    r.items.set("b", item("b"));
    r.items.set("c", item("c", { noSecrets: true }));
    r.orders.set("a", { command: ["x"], outputs: ["../etc"] });
    r.orders.set("c", { command: ["x"], secrets: { TOKEN: "s3cret" } });
    r.items.set("d", item("d"));
    r.orders.set("d", { command: ["x"], comand: ["y"] } as never);
    for (const id of ["a", "b", "c", "d"]) await r.work.handle({ do: "start-item", id });
    expect(of(r, "item-start-failed").map((e) => e.id)).toEqual(["a", "b", "c", "d"]);
    expect(r.mac.argvs.some((a) => a[0] === HOST_CLIENT)).toBe(false);
  });

  test("secrets reach the command on stdin, never its arguments, unless the box takes none", async () => {
    const r = rig();
    r.items.set("s", item("s"));
    r.orders.set("s", { command: ["x"], secrets: { TOKEN: "s3cret" } });
    await r.work.handle({ do: "start-item", id: "s" });
    const c = job(r)!;
    expect(c.o.stdin).toContain("TOKEN='s3cret'");
    expect(c.o.argv.join(" ")).not.toContain("s3cret");
    const n = rig();
    n.noSecrets.on = true;
    n.items.set("s", item("s"));
    n.orders.set("s", { command: ["x"], secrets: { TOKEN: "s3cret" } });
    await n.work.handle({ do: "start-item", id: "s" });
    expect(types(n)).toEqual(["item-start-failed"]);
  });

  test("over its declared memory a host job is ended as memory; with none declared, at 24 GB", async () => {
    const r = rig();
    r.items.set("m", item("m", { memoryGB: 0 }));
    r.orders.set("m", { command: ["big"] });
    r.mac.commands.set("big", (_a, c) => c.line(STARTED));
    await r.work.handle({ do: "start-item", id: "m" });
    r.mac.hostRssKB = 20_000_000;
    await r.mac.advance(15_000);
    expect(types(r)).not.toContain("item-over-limit");
    r.mac.hostRssKB = 30_000_000;
    await r.mac.advance(15_000);
    expect(of(r, "item-over-limit")).toEqual([{ type: "item-over-limit", id: "m", reason: "memory" }]);
    await r.work.handle({ do: "clean-up", id: "m" });
    expect(job(r)!.killed[0]).toBe("TERM");
    expect(types(r)).not.toContain("item-finished");
    expect(types(r).at(-1)).toBe("cleaned-up");
  });

  test("a host command ended by a signal taskbox didn't send is lost, never Done", async () => {
    const r = rig();
    r.items.set("k", item("k"));
    r.orders.set("k", { command: ["long"] });
    r.mac.commands.set("long", (_a, c) => c.line(STARTED));
    await r.work.handle({ do: "start-item", id: "k" });
    job(r)!.exit({ signal: "KILL" });
    await r.mac.advance(0);
    expect(of(r, "item-lost")).toEqual([{ type: "item-lost", id: "k", reason: "process" }]);
    expect(types(r)).not.toContain("item-finished");
  });

  test("the lease renews each minute, and stops at the ceiling so the engine times it out", async () => {
    const r = rig();
    r.items.set("w", item("w"));
    r.orders.set("w", { command: ["sleep"], maxMinutes: 3 });
    r.mac.commands.set("sleep", (_a, c) => c.line(STARTED));
    await r.work.handle({ do: "start-item", id: "w" });
    await r.mac.advance(10 * 60_000);
    const beats = of(r, "item-beat");
    expect(beats.length).toBe(3);
    expect(Math.max(...beats.map((b) => b.until))).toBe(1_800_000_000_000 + 3 * 60_000);
  });

  test("a whole-Mac workspace with no command is up at once, needs no helper, and cleanup ends it", async () => {
    const r = rig();
    r.mac.helper = "unreachable";
    r.items.set("ws", item("ws", { shape: "workspace", wholeMac: true }));
    r.orders.set("ws", { command: [] });
    await r.work.handle({ do: "start-item", id: "ws" });
    expect(types(r)).toEqual(["item-up", "item-beat"]);
    await r.work.handle({ do: "clean-up", id: "ws" });
    expect(types(r).at(-1)).toBe("cleaned-up");
    expect(r.mac.argvs.some((a) => a[0] === HOST_CLIENT && a[1] === "run")).toBe(false);
  });

  test("halt kills a running command's client, so the helper ends its group, and reports nothing", async () => {
    const r = rig();
    r.items.set("h3", item("h3"));
    r.orders.set("h3", { command: ["long"] });
    r.mac.commands.set("long", (_a, c) => c.line(STARTED));
    await r.work.handle({ do: "start-item", id: "h3" });
    await r.mac.advance(0);
    const before = r.events.length;
    await r.work.host.halt();
    await r.mac.advance(0);
    expect(job(r)!.killed).toEqual(["KILL"]);
    expect(r.events.length).toBe(before);
  });

  test("after a restart, the first ask ends every host-work process and empties its home; with no helper, nothing", async () => {
    const r = rig();
    expect(await r.work.alive()).toEqual([]);
    expect(steps(r).map((a) => a[0] === "/bin/sh" && a[2] === EMPTY ? "EMPTY" : a.join(" "))).toEqual(["/bin/kill -9 -1", "EMPTY"]);
    expect(await r.work.alive()).toEqual([]);
    expect(steps(r)).toHaveLength(2);
    const n = rig();
    n.mac.helper = "unreachable";
    expect(await n.work.alive()).toEqual([]);
    expect(steps(n)).toEqual([]);
  });
});

describe("VM jobs", () => {
  test("a Linux job: clone, size, boot behind Softnet, seal, code in, run, exit, outputs out, stop, delete", async () => {
    const r = rig();
    r.items.set("j1", item("j1", { kind: "linux", memoryGB: 4 }));
    r.orders.set("j1", { image: "ghcr.io/cirruslabs/ubuntu@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", source: sent(r.root, "j1"), command: ["make", "test"], outputs: ["dist"], cpus: 2 });
    r.mac.guestAnswersAfter = 2;
    r.mac.commands.set("make", (_a, c) => {
      c.line(STARTED);
      c.line("ok 1");
      c.exit({ code: 0 });
    });
    const started = r.work.handle({ do: "start-item", id: "j1", vm: "tb-j1" });
    await r.mac.advance(10_000);
    await started;
    await r.mac.advance(0);
    expect(types(r)).toEqual(["item-up", "item-beat", "item-finished"]);
    expect(of(r, "item-finished")[0]!.result).toBe("exit 0");
    expect(r.mac.tartArgvs("clone")[0]).toEqual([TART, "clone", "ghcr.io/cirruslabs/ubuntu@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "tb-j1"]);
    expect(r.mac.tartArgvs("set")[0]).toEqual([TART, "set", "tb-j1", "--memory", "4096", "--cpu", "2"]);
    const run = r.mac.tartArgvs("run")[0]!;
    expect(run).toContain("--net-softnet");
    expect(run.find((a) => a.startsWith("--net-softnet-block="))).toContain("@host");
    const boot = r.mac.children.find((c) => c.o.argv[1] === "run")!;
    expect(boot.o.env.PATH!.split(":")[0]).toBe("/Library/Application Support/Taskbox/network");
    expect(r.mac.tartArgvs("exec").some((a) => a.includes("/usr/sbin/chpasswd"))).toBe(true);
    expect(r.mac.tartArgvs("exec").some((a) => a.includes(LINUX_DNS) && a.slice(-PUBLIC_DNS.length).join() === PUBLIC_DNS.join())).toBe(true);
    await r.work.handle({ do: "clean-up", id: "j1" });
    expect(types(r).at(-1)).toBe("cleaned-up");
    expect(r.work.outputs("j1")).toBeDefined();
    expect(r.mac.tartArgvs("stop").length).toBe(1);
    expect(r.mac.vms.has("tb-j1")).toBe(false);
    // The box log's last word on the VM is that it went.
    expect(r.logs.filter((l) => l.startsWith("tb-j1: ")).at(-1)).toBe("tb-j1: deleted");
    expect(await r.work.alive()).toEqual([]);
  });

  test("a clone that fails is Failed vm; cleanup then removes whatever is left", async () => {
    const r = rig();
    r.items.set("j2", item("j2", { kind: "linux" }));
    r.orders.set("j2", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["x"] });
    r.mac.tartFails.set("clone", "no such image");
    await r.work.handle({ do: "start-item", id: "j2", vm: "tb-j2" });
    expect(of(r, "item-start-failed")).toEqual([{ type: "item-start-failed", id: "j2", reason: "vm", why: expect.stringMatching(/^the Linux image \(ghcr.io\/cirruslabs\/ubuntu:latest\) is on this Mac but couldn't be copied into a VM: Tart ended with exit 1: no such image\. Check the Mac has free space/) }]);
    await r.work.handle({ do: "clean-up", id: "j2" });
    expect(types(r).at(-1)).toBe("cleaned-up");
  });

  test("a VM that stops by itself mid-job is lost at once, never Done, and its lease stops", async () => {
    const r = rig();
    r.items.set("j3", item("j3", { kind: "linux" }));
    r.orders.set("j3", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["long"] });
    r.mac.commands.set("long", (_a, c) => c.line(STARTED));
    await r.work.handle({ do: "start-item", id: "j3", vm: "tb-j3" });
    r.items.get("j3")!.state = "running";
    r.mac.vms.get("tb-j3")!.child!.exit({ signal: "KILL" });
    await r.mac.advance(0);
    expect(of(r, "item-lost")).toEqual([{ type: "item-lost", id: "j3", reason: "vm" }]);
    await r.mac.advance(5 * 60_000);
    expect(types(r)).not.toContain("item-finished");
    expect(of(r, "item-beat").length).toBe(1);
    expect(r.logs.join("\n")).toContain("the VM stopped by itself");
  });

  test("a sandbox VM is up once sealed, and stays until cleanup", async () => {
    const r = rig();
    r.items.set("sb", item("sb", { kind: "macos", shape: "workspace" }));
    r.orders.set("sb", { image: "ghcr.io/cirruslabs/macos-tahoe-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", command: [] });
    await r.work.handle({ do: "start-item", id: "sb", vm: "tb-sb" });
    expect(types(r)).toEqual(["item-up", "item-beat"]);
    expect(r.mac.tartArgvs("exec").some((a) => a.includes("system/com.openssh.sshd"))).toBe(true);
    expect(await r.work.alive()).toEqual(["sb", "tb-sb"]);
    await r.mac.advance(3 * 60_000);
    expect(of(r, "item-beat").length).toBe(4);
    await r.work.handle({ do: "clean-up", id: "sb" });
    expect(r.mac.vms.size).toBe(0);
  });

  test("halt kills a VM and deletes it, reporting nothing", async () => {
    const r = rig();
    r.items.set("sb2", item("sb2", { kind: "macos", shape: "workspace" }));
    r.orders.set("sb2", { image: "ghcr.io/cirruslabs/macos-tahoe-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", command: [] });
    await r.work.handle({ do: "start-item", id: "sb2", vm: "tb-sb2" });
    const before = r.events.length;
    await r.work.vm.halt();
    await r.mac.advance(0);
    expect(r.mac.vms.size).toBe(0);
    expect(r.events.length).toBe(before);
  });

  test("cancelled while starting: the start stops where it is, and cleanup deletes the clone", async () => {
    const r = rig();
    r.items.set("c1", item("c1", { kind: "linux" }));
    r.orders.set("c1", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["x"] });
    r.mac.guestAnswersAfter = 100;
    const s = r.work.handle({ do: "start-item", id: "c1", vm: "tb-c1" });
    await r.mac.advance(5_000);
    const c = r.work.handle({ do: "clean-up", id: "c1" });
    await r.mac.advance(10_000);
    await Promise.all([s, c]);
    expect(types(r)).toEqual(["cleaned-up"]);
    expect(r.mac.vms.size).toBe(0);
  });
});

describe("the shared guard", () => {
  test("two macOS VMs already running, one of them the person's own: a macOS start goes back to Waiting", async () => {
    const r = rig();
    r.mac.foreign.push({ name: "my-own-vm", uid: UID });
    r.items.set("a", item("a", { kind: "macos", shape: "workspace" }));
    r.orders.set("a", { image: "ghcr.io/cirruslabs/macos-tahoe-base:latest", command: [] });
    await r.work.handle({ do: "start-item", id: "a", vm: "tb-a" });
    r.items.set("b", item("b", { kind: "macos" }));
    r.orders.set("b", { image: "ghcr.io/cirruslabs/macos-tahoe-base:latest", command: ["x"] });
    await r.work.handle({ do: "start-item", id: "b", vm: "tb-b" });
    expect(of(r, "item-no-room")).toEqual([{ type: "item-no-room", id: "b", why: "macOS full: 2 macOS VMs run, Apple's limit" }]);
    expect(r.mac.vms.has("tb-b")).toBe(false);
    r.items.set("l", item("l", { kind: "linux" }));
    r.orders.set("l", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: [] });
    await r.work.handle({ do: "start-item", id: "l", vm: "tb-l" });
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["a", "l"]);
  });

  test("two macOS starts at once with one slot left: one starts, one waits", async () => {
    const r = rig();
    r.mac.foreign.push({ name: "other", uid: 502 });
    for (const id of ["p", "q"]) {
      r.items.set(id, item(id, { kind: "macos", shape: "workspace" }));
      r.orders.set(id, { image: "ghcr.io/cirruslabs/macos-tahoe-base:latest", command: [] });
    }
    await Promise.all([r.work.handle({ do: "start-item", id: "p", vm: "tb-p" }), r.work.handle({ do: "start-item", id: "q", vm: "tb-q" })]);
    expect(of(r, "item-up").length).toBe(1);
    expect(of(r, "item-no-room").length).toBe(1);
  });

  // Memory: a budget of the Mac's RAM less the host's reserve (a quarter, at least 4 GB), by each VM's configured
  // size, and macOS's memory pressure. Never a snapshot of free pages: guests don't commit their RAM up front.
  const linux = (r: ReturnType<typeof rig>, id: string, memoryGB: number) => {
    r.items.set(id, item(id, { kind: "linux", shape: "workspace", memoryGB }));
    r.orders.set(id, { image: "ghcr.io/cirruslabs/ubuntu:latest", command: [] });
    return r.work.handle({ do: "start-item", id, vm: `tb-${id}` });
  };

  test("an idle Mac with a large app open: three 16 GB VMs start on 64 GB, whatever free pages say", async () => {
    const r = rig();
    for (const id of ["a", "b", "c"]) await linux(r, id, 16);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(r.mac.argvs.some((a) => a[0] === "/usr/bin/vm_stat")).toBe(false);
  });

  test("the VM budget full: a start goes back to Waiting and says how much the running VMs use", async () => {
    const r = rig();
    for (const id of ["a", "b"]) await linux(r, id, 16);
    await linux(r, "c", 24);
    expect(of(r, "item-no-room")).toEqual([{ type: "item-no-room", id: "c", why: say("guard.budget-full", { used: 32, total: 48 }) }]);
    expect(r.mac.vms.has("tb-c")).toBe(false);
    // Host work counts against the same budget while it runs.
    r.items.set("h", item("h", { memoryGB: 20 }));
    r.orders.set("h", { command: ["x"] });
    await r.work.handle({ do: "start-item", id: "h" });
    expect(of(r, "item-no-room").at(-1)).toEqual({ type: "item-no-room", id: "h", why: say("guard.budget-full", { used: 32, total: 48 }) });
  });

  test("the person's own VMs count by their size; another account's can't be sized and count as nothing", async () => {
    const r = rig();
    r.mac.vms.set("persons-vm", new FakeVm("linux", 40 * 1024));
    r.mac.start({ argv: [TART, "run", "persons-vm"], env: {} });
    await linux(r, "a", 16);
    expect(of(r, "item-no-room")).toEqual([{ type: "item-no-room", id: "a", why: say("guard.budget-full", { used: 40, total: 48 }) }]);
  });

  test("macOS under memory pressure (warning or critical): a start waits, and starts once it's normal", async () => {
    const r = rig();
    r.mac.pressure = "2";
    await linux(r, "a", 4);
    r.mac.pressure = "4";
    await linux(r, "b", 4);
    expect(of(r, "item-no-room")).toEqual([
      { type: "item-no-room", id: "a", why: say("guard.pressure", { level: "warning" }) },
      { type: "item-no-room", id: "b", why: say("guard.pressure", { level: "critical" }) },
    ]);
    r.mac.pressure = "1";
    await linux(r, "a", 4);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["a"]);
  });

  test("fails closed: RAM or pressure that can't be read, or a level macOS doesn't name, is no room", async () => {
    const r = rig();
    r.mac.unreadable.add("kern.memorystatus_vm_pressure_level");
    await linux(r, "a", 4);
    r.mac.unreadable.clear();
    r.mac.pressure = "3";
    await linux(r, "b", 4);
    expect(of(r, "item-no-room").map((e) => e.why)).toEqual([say("guard.pressure-unread"), say("guard.pressure-unread")]);
    const fresh = rig(); // the RAM is read once, at the first start
    fresh.mac.unreadable.add("hw.memsize");
    await linux(fresh, "c", 4);
    expect(of(fresh, "item-no-room").map((e) => e.why)).toEqual([say("guard.memory-unread")]);
    expect([...of(r, "item-up"), ...of(fresh, "item-up")]).toEqual([]);
  });

  test("two starts at once with room for one in the budget: one starts, one waits", async () => {
    const r = rig();
    await linux(r, "a", 32);
    await Promise.all([linux(r, "p", 16), linux(r, "q", 16)]);
    expect(of(r, "item-up").map((e) => e.id)).toEqual(["a", "p"]);
    expect(of(r, "item-no-room")).toEqual([{ type: "item-no-room", id: "q", why: say("guard.budget-full", { used: 48, total: 48 }) }]);
  });

  test("observations: every running VM by its process, taskbox's marked, others counted; stopped clones go", async () => {
    const r = rig();
    r.items.set("a", item("a", { kind: "linux", shape: "workspace" }));
    r.orders.set("a", { image: "ghcr.io/cirruslabs/ubuntu:latest", command: [] });
    await r.work.handle({ do: "start-item", id: "a", vm: "tb-a" });
    r.mac.foreign.push({ name: "persons-vm", uid: UID }, { name: "tb-other-account", uid: 502 });
    r.mac.vms.set("tb-stopped", new FakeVm("linux"));
    const o = await r.work.observe();
    expect(o.vms).toEqual([
      { name: "tb-a", os: "linux", taskbox: true, memoryGB: 8 },
      { name: "persons-vm", os: "macos", taskbox: false, memoryGB: 0 },
      { name: "tb-other-account", os: "macos", taskbox: false, memoryGB: 0 },
    ]);
    expect(r.mac.vms.has("tb-stopped")).toBe(false);
    await r.work.observe();
    expect(r.logs.filter((l) => l.includes("outside taskbox")).length).toBe(2);
  });

  test("ps runs only while a VM runs or starts: at the first look, while one is seen, once after the last goes, then none", async () => {
    const r = rig();
    const ps = () => r.mac.argvs.filter((a) => a[0] === "/bin/ps").length;
    const look = async () => {
      const o = await r.work.observe();
      await r.mac.advance(5_000);
      return o;
    };
    expect((await look()).vms).toEqual([]); // the first look reads, so the start's sweep sees any leak
    for (let i = 0; i < 12; i++) expect(await look()).toEqual({});
    expect(ps()).toBe(1);
    await linux(r, "a", 8);
    expect((await look()).vms?.map((v) => v.name)).toEqual(["tb-a"]);
    await r.work.handle({ do: "clean-up", id: "a" });
    expect((await look()).vms).toEqual([]); // the last reading had a VM: read once more, to see it gone
    const after = ps();
    for (let i = 0; i < 12; i++) expect(await look()).toEqual({});
    expect(ps()).toBe(after);
    // Another account's VM is seen by ps once something here looks again; this account's, by the minute's tart list.
    r.mac.foreign.push({ name: "persons-vm", uid: UID + 1 });
    for (let i = 0; i < 12; i++) await look();
    expect(ps()).toBe(after);
    const own = new FakeVm("macos");
    r.mac.vms.set("my-vm", own);
    own.child = { done: false, pid: 4242 } as never;
    let seen: string[] | undefined;
    for (let i = 0; i < 12 && !seen; i++) seen = (await look()).vms?.map((v) => v.name);
    expect(seen?.sort()).toEqual(["my-vm", "persons-vm"]);
    expect(ps()).toBe(after + 1);
  });

  test("stop-vm stops a leaked taskbox VM and never one that isn't taskbox's", async () => {
    const r = rig();
    await r.work.handle({ do: "stop-vm", vm: "my-vm", why: "leak" });
    await r.work.handle({ do: "stop-vm", vm: "tb-leak", why: "leak: no item owns it" });
    expect(r.mac.tartArgvs("stop").map((a) => a[2])).toEqual(["tb-leak"]);
  });
});

describe("warm runner VMs", () => {
  test("a warm VM gets a one-job runner; GitHub's job becomes an item, its result the result", async () => {
    const r = rig();
    writeFileSync(r.hub.tarball("linux"), "tgz");
    await r.work.handle({ do: "start-warm", vm: "tb-warm-1", kind: "linux" });
    expect(r.hub.jits).toEqual(["tb-warm-1"]);
    const runner = r.mac.runnerChild!;
    expect(runner.o.stdin).toBe("JITCONFIG\n");
    expect(runner.o.argv.join(" ")).not.toContain("JITCONFIG");
    runner.line("2026-12-04 10:00:00Z: Running job: build");
    expect(of(r, "warm-took-job")[0]).toMatchObject({ vm: "tb-warm-1", item: { id: "gh-warm-1", kind: "linux", github: true } });
    runner.line("2026-12-04 10:05:00Z: Job build completed with result: Failed");
    runner.exit({ code: 0 });
    await r.mac.advance(0);
    expect(of(r, "item-finished")).toEqual([{ type: "item-finished", id: "gh-warm-1", result: "failed" }]);
    await r.work.handle({ do: "clean-up", id: "gh-warm-1" });
    expect(r.hub.deleted).toEqual([77]);
    expect(r.mac.vms.size).toBe(0);
    expect(types(r).at(-1)).toBe("cleaned-up");
  });

  test("a runner that ends with its job and no result loses the job at once", async () => {
    const r = rig();
    writeFileSync(r.hub.tarball("linux"), "tgz");
    await r.work.handle({ do: "start-warm", vm: "tb-warm-3", kind: "linux" });
    const runner = r.mac.runnerChild!;
    runner.line("2026-12-04 10:00:00Z: Running job: build");
    r.items.set("gh-warm-3", item("gh-warm-3", { kind: "linux", state: "running", vm: "tb-warm-3" }));
    runner.exit({ code: 1 });
    await r.mac.advance(0);
    expect(of(r, "item-lost")).toEqual([{ type: "item-lost", id: "gh-warm-3", reason: "runner" }]);
  });

  test("stopped with no job: runner and VM deleted, and warm-gone once", async () => {
    const r = rig();
    writeFileSync(r.hub.tarball("macos"), "tgz");
    await r.work.handle({ do: "start-warm", vm: "tb-warm-2", kind: "macos" });
    await r.work.handle({ do: "stop-vm", vm: "tb-warm-2", why: "paused" });
    await r.mac.advance(0);
    expect(of(r, "warm-gone")).toEqual([{ type: "warm-gone", vm: "tb-warm-2" }]);
    expect(r.hub.deleted).toEqual([77]);
    expect(r.mac.vms.size).toBe(0);
  });

  test("delete-stale-runners deletes runners whose VM this agent no longer runs", async () => {
    const r = rig();
    mkdirSync(join(r.root, "state"));
    writeFileSync(join(r.root, "state", "runners.json"), JSON.stringify({ "tb-warm-old": 12 }));
    await r.work.handle({ do: "delete-stale-runners" });
    expect(r.hub.deleted).toEqual([12]);
    expect(JSON.parse(readFileSync(join(r.root, "state", "runners.json"), "utf8"))).toEqual({});
  });
});

describe("with the engine", () => {
  test("a host job placed by a peer runs to Done through the engine's effects and the executor's events", async () => {
    const b = installed({ vm: true, host: true, github: false, noSecrets: false });
    const r = rig();
    let effects = b.submit({ id: "e1", kind: "host", memoryGB: 4 }).effects;
    effects = [...effects, ...b.tick().effects];
    r.orders.set("e1", { command: ["echo", "hi"] });
    const pump = async () => {
      for (let i = 0; i < 10; i++) {
        const now = effects.filter((e): e is WorkEffect => (WORK_EFFECTS as readonly string[]).includes(e.do));
        effects = [];
        for (const e of now) {
          r.items.set("e1", b.item("e1"));
          await r.work.handle(e);
        }
        await r.mac.advance(0);
        for (const e of r.events.splice(0)) effects.push(...b.at(1).ok(e).effects);
        if (!effects.length) break;
      }
    };
    await pump();
    expect(b.item("e1").state).toBe("done");
    expect(b.item("e1").reason).toBe("exit 0");
  });
});

describe("in the shell's agent", () => {
  test("a host job and a Linux job, submitted with their payloads, run to Done through the real agent and these executors", async () => {
    const clock = new FakeClock();
    const r = rig();
    const dir = tmp("work-agent-");
    const paths = pathsFor(dir, join(dir, "state"));
    const agent = new Agent({
      paths, clock, self: { id: "machine_" + "0".repeat(32), name: "box", uid: 501 }, version: "4.0.0", key: testKey(), person: personDep(), host: new FakeHost(), transport: new Net().transportFor("box"),
      executors: [r.work.host, r.work.vm], lifecycle: lifecycle({ paths, unregister: async () => {}, log: () => {}, notify: () => {} }), notify: () => {}, log: (l) => r.logs.push(l), stats: fakeStats,
    });
    await agent.start();
    installShell(agent);
    r.mac.commands.set("render", (_a, c) => {
      c.line(STARTED);
      c.exit({ code: 2 });
    });
    expect(agent.local({ type: "submit", item: { id: "h", kind: "host", shape: "job", memoryGB: 4 } }, undefined, { command: ["render"] }).ok).toBe(true);
    expect(agent.local({ type: "submit", item: { id: "l", kind: "linux", shape: "job", memoryGB: 4 } }, undefined, { image: "ghcr.io/cirruslabs/ubuntu:latest", command: ["make"] }).ok).toBe(true);
    for (let i = 0; i < 5; i++) {
      await r.mac.advance(5_000);
      await clock.advance(5_000);
    }
    expect([agent.model.items.h!.state, agent.model.items.h!.reason]).toEqual(["done", "exit 2"]);
    expect([agent.model.items.l!.state, agent.model.items.l!.reason]).toEqual(["done", "exit 0"]);
    expect(r.mac.vms.size).toBe(0);
    agent.stop();
  });
});

describe("pieces", () => {
  test("orders: commands as words, outputs inside the folder, an image for a VM", () => {
    expect(orderProblem({ command: ["a"] }, false)).toBeUndefined();
    expect(orderProblem({ command: ["a"] }, true)).toMatch(/image/);
    expect(orderProblem({ command: ["a"], outputs: ["/etc/passwd"] }, false)).toMatch(/inside/);
    expect(orderProblem({ command: ["a"], env: { "A-B": "x" } }, false)).toMatch(/variable/);
  });

  test("ps lines: a Tart run by any path, and nothing else", () => {
    expect(tartRun("/opt/x/tart run tb-1 --no-graphics")).toBe("tb-1");
    expect(tartRun("tart run --no-graphics vm2")).toBe("vm2");
    expect(tartRun("/usr/bin/tart-helper run x")).toBeUndefined();
    expect(tartRun("/bin/zsh -c tart run x")).toBeUndefined();
  });

  test("Softnet: the box's addresses, the tailnet and the box itself blocked, its DNS included; nothing let through", () => {
    const a = netArgs({ bin: TART, home: "/h", softnet: SOFTNET }, ["192.168.1.20/32"]);
    expect(a).toEqual(["--net-softnet", "--net-softnet-block=192.168.1.20/32,100.64.0.0/10,@host"]);
    expect(netArgs({ bin: TART, home: "/h", softnet: null })).toEqual([]);
  });

  // The guest's DNS steps, run here with their system paths moved into a temp folder and the system tools stubbed.
  const guestSh = (script: string, moves: Record<string, string>, path: string) => {
    for (const [from, to] of Object.entries(moves)) script = script.replaceAll(from, to);
    return spawnSync("/bin/sh", ["-c", script.replace("PATH=/usr/sbin:/usr/bin:/sbin:/bin", `PATH=${path}:/usr/bin:/bin`), "sh", ...PUBLIC_DNS], { encoding: "utf8" });
  };
  const stub = (dir: string, name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };

  test("a macOS guest: every network service, a disabled one too, asks the public resolvers", () => {
    const d = tmp("tb-dns-");
    stub(d, "networksetup", `if [ "$1" = -listallnetworkservices ]; then printf 'An asterisk (*) denotes that a network service is disabled.\\nEthernet\\n*Wi-Fi\\n'; else echo "$@" >> ${d}/set; fi`);
    const r = guestSh(MACOS_DNS, { "/usr/sbin/networksetup": join(d, "networksetup") }, d);
    expect(r.status).toBe(0);
    expect(readFileSync(join(d, "set"), "utf8")).toBe(`-setdnsservers Ethernet ${PUBLIC_DNS.join(" ")}\n-setdnsservers Wi-Fi ${PUBLIC_DNS.join(" ")}\n`);
  });

  test("a macOS guest that can't set a service's DNS fails its seal", () => {
    const d = tmp("tb-dns-");
    stub(d, "networksetup", `if [ "$1" = -listallnetworkservices ]; then printf 'header\\nEthernet\\n'; else exit 4; fi`);
    expect(guestSh(MACOS_DNS, { "/usr/sbin/networksetup": join(d, "networksetup") }, d).status).not.toBe(0);
  });

  test("a Linux guest: systemd-resolved asks the public resolvers for every name, and restarts", () => {
    const d = tmp("tb-dns-");
    mkdirSync(join(d, "run/systemd/resolve"), { recursive: true });
    stub(d, "systemctl", `echo "$@" >> ${d}/systemctl.log`);
    const r = guestSh(LINUX_DNS, { "/run/": `${d}/run/`, "/etc/": `${d}/etc/` }, d);
    expect(r.status).toBe(0);
    expect(readFileSync(join(d, "etc/systemd/resolved.conf.d/taskbox.conf"), "utf8")).toBe(`[Resolve]\nDNS=${PUBLIC_DNS.join(" ")}\nDomains=~.\n`);
    expect(readFileSync(join(d, "systemctl.log"), "utf8")).toBe("restart systemd-resolved\n");
  });

  test("a Linux guest without systemd-resolved gets a plain resolv.conf", () => {
    const d = tmp("tb-dns-");
    mkdirSync(join(d, "etc"));
    writeFileSync(join(d, "etc/resolv.conf"), "nameserver 192.168.64.1\n");
    const r = guestSh(LINUX_DNS, { "/run/": `${d}/run/`, "/etc/": `${d}/etc/` }, d);
    expect(r.status).toBe(0);
    expect(readFileSync(join(d, "etc/resolv.conf"), "utf8")).toBe(PUBLIC_DNS.map((s) => `nameserver ${s}\n`).join(""));
  });
});
