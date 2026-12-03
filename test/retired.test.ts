// What a removed feature (network capture, logins display) left on a box goes, once.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readRecord, writeRecord } from "../src/accounts.ts";
import { paths } from "../src/config.ts";
import { NETWATCH_LABEL, retiredPaths, tidyRetired } from "../src/retired.ts";
import { rollbackWatchPaths } from "../src/hop.ts";
import { FakeSys } from "./fake.ts";
import { Dir } from "./fake-dir.ts";

// A box an older release left with network capture running on one bridge.
function oldBox(sys = new FakeSys()) {
  const root = mkdtempSync(join(tmpdir(), "taskbox-retired-"));
  const p = paths(root, { service: "taskbox", project: "app" } as never);
  const r = retiredPaths(p);
  mkdirSync(join(root, "Library/LaunchDaemons"), { recursive: true });
  writeFileSync(r.plist, "netwatch");
  mkdirSync(r.jobs, { recursive: true });
  for (const n of [`${NETWATCH_LABEL}.bridge100.plist`, `${NETWATCH_LABEL}.bridge100.capture.plist`, "bridge100.fifo"]) writeFileSync(join(r.jobs, n), "x");
  writeFileSync(r.record, "{}");
  mkdirSync(join(r.rings, "bridge100"), { recursive: true });
  writeFileSync(join(r.rings, "bridge100", "now"), "ring");
  mkdirSync(r.details, { recursive: true });
  writeFileSync(join(r.details, "j_0123abcd.jsonl"), "{}");
  for (const f of [p.loginsRecord, p.loginsSeen]) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "{}");
  }
  writeFileSync(`${p.loginsSeen}.new`, "{");
  sys.responders.push((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "bootout" ? { code: 0, stdout: "", stderr: "" } : undefined));
  // Each account empties its own folder: the fake does what find -delete would.
  sys.responders.push((cmd, args) => {
    if (cmd !== "/usr/bin/sudo" || !args.includes("/usr/bin/find")) return undefined;
    const dir = args[args.indexOf("/usr/bin/find") + 1]!;
    for (const n of readdirSync(dir)) rmSync(join(dir, n), { recursive: true, force: true });
    return { code: 0, stdout: "", stderr: "" };
  });
  return { root, p, r, sys };
}

describe("what network capture and the logins display left", () => {
  test("goes: the daemon and each bridge job booted out, every file and folder gone", async () => {
    const { p, r, sys } = oldBox();
    const done = await tidyRetired({ sys, paths: p });
    expect(done).toEqual(["network capture's daemon", "network capture's bridge jobs", "network capture's record", "the record of Tailscale SSH logins", "network capture's rings", "jobs' network records"]);
    for (const f of [r.plist, r.jobs, r.record, r.rings, r.details, ...r.logins]) expect({ f, there: existsSync(f) }).toEqual({ f, there: false });
    const boots = sys.calls.filter((c) => c.cmd === "/bin/launchctl").map((c) => c.args.join(" "));
    expect(boots.sort()).toEqual([`bootout system/${NETWATCH_LABEL}`, `bootout system/${NETWATCH_LABEL}.bridge100`, `bootout system/${NETWATCH_LABEL}.bridge100.capture`].sort());
    // root never walks a folder another account owns: _taskboxnet and the service empty their own.
    const asOthers = sys.calls.filter((c) => c.cmd === "/usr/bin/sudo").map((c) => c.args.slice(0, 5).join(" "));
    expect(asOthers).toEqual(["-n -u _taskboxnet -- /usr/bin/find", "-n -u taskbox -- /usr/bin/find"]);
  });

  test("a clean box: nothing runs and nothing is said", async () => {
    const { p, sys } = oldBox();
    await tidyRetired({ sys, paths: p });
    sys.calls.length = 0;
    expect(await tidyRetired({ sys, paths: p })).toEqual([]);
    expect(sys.calls).toEqual([]);
  });

  test("a folder its account couldn't empty is left for the next time, and the rest still goes", async () => {
    const { p, r, sys } = oldBox();
    sys.responders.unshift((cmd) => (cmd === "/usr/bin/sudo" ? { code: 1, stdout: "", stderr: "sudo: unknown user" } : undefined));
    const done = await tidyRetired({ sys, paths: p });
    expect(done).toEqual(["network capture's daemon", "network capture's bridge jobs", "network capture's record", "the record of Tailscale SSH logins"]);
    expect(existsSync(r.rings)).toBe(true);
  });

  test("after an update, the new guard's keeping pass takes it away once, and logs it", async () => {
    const { p, r, sys } = oldBox();
    sys.responders.push((cmd) => (cmd === "/usr/sbin/sysctl" ? { code: 1, stdout: "", stderr: "" } : undefined));
    const lines: string[] = [];
    const c = { sys, cfg: {}, p, log: { write: (l: string) => lines.push(l) }, writer: true, rootUid: process.getuid!() } as never;
    // The guard's pass list first, as the guard loads it.
    await import("../src/passes/index.ts");
    const { keepingPass } = await import("../src/passes/keeping.ts");
    const pass = keepingPass.make(c)!;
    await pass.start!(sys.now())!();
    expect(existsSync(r.plist)).toBe(false);
    expect(lines.filter((l) => l.includes("no longer has")).length).toBe(6);
    // Once each start: a plist put back later waits for the next start.
    writeFileSync(r.plist, "netwatch");
    await pass.next!(sys.now() + 61_000, false)!();
    expect(existsSync(r.plist)).toBe(true);
  });

  // A release that can still roll back keeps what the release it goes back to may need: the tidy waits for the proof.
  test("while a rollback watch is placed and unproved, the keeping pass deletes nothing; once proved, it tidies", async () => {
    const { p, r, sys } = oldBox();
    sys.responders.push((cmd) => (cmd === "/usr/sbin/sysctl" ? { code: 1, stdout: "", stderr: "" } : undefined));
    const watch = rollbackWatchPaths(p).file;
    mkdirSync(dirname(watch), { recursive: true });
    writeFileSync(watch, JSON.stringify({ v: 1, tag: "v3.0.0-rc.8", to: "/a", back: "/b", placedAt: sys.now(), deadline: sys.now() + 70 * 60_000 }));
    const c = { sys, cfg: {}, p, log: { write: () => {} }, writer: true, rootUid: process.getuid!() } as never;
    await import("../src/passes/index.ts");
    const { keepingPass } = await import("../src/passes/keeping.ts");
    const pass = keepingPass.make(c)!;
    await pass.start!(sys.now())!();
    expect(existsSync(r.plist)).toBe(true);
    writeFileSync(watch, JSON.stringify({ ...JSON.parse(readFileSync(watch, "utf8")), proved: true }));
    await pass.next!(sys.now() + 61_000, false)!();
    expect(existsSync(r.plist)).toBe(false);
  });

  test("_taskboxnet and its group go once nothing runs as it, and leave the accounts record", async () => {
    const dir = new Dir().user("_taskboxnet", { uid: 480, attrs: { PrimaryGroupID: "481" } }).group("_taskboxnet", 481);
    const { p, sys } = oldBox(dir.sys());
    const own = { chown: () => {}, rootUid: process.getuid!() };
    writeRecord(own, p.accountsRecord, { made: { _taskboxnet: { role: "net", uid: 480 }, _taskboxgh: { role: "gh", uid: 482 } }, groups: { _taskboxnet: { gid: 481 }, _taskboxgh: { gid: 483 } } });
    // A process still runs as it: the account waits for the next time.
    dir.procs[480] = { left: 1, signals: [] };
    expect(await tidyRetired({ sys, paths: p, ...own })).not.toContain("the account _taskboxnet");
    expect(dir.users._taskboxnet).toBeDefined();
    dir.procs[480] = { left: 0, signals: [] };
    expect(await tidyRetired({ sys, paths: p, ...own })).toEqual(["the account _taskboxnet", "the group _taskboxnet"]);
    expect([dir.users._taskboxnet, dir.groups._taskboxnet]).toEqual([undefined, undefined]);
    const rec = readRecord(p.accountsRecord);
    expect([Object.keys(rec.made), Object.keys(rec.groups ?? {})]).toEqual([["_taskboxgh"], ["_taskboxgh"]]);
    expect(await tidyRetired({ sys, paths: p, ...own })).toEqual([]);
  });

  test("an account by that name taskbox didn't make is left alone", async () => {
    const dir = new Dir().user("_taskboxnet", { uid: 490, attrs: {} });
    const { p, sys } = oldBox(dir.sys());
    const own = { chown: () => {}, rootUid: process.getuid!() };
    writeRecord(own, p.accountsRecord, { made: { _taskboxnet: { role: "net", uid: 480 } } });
    expect(await tidyRetired({ sys, paths: p, ...own })).not.toContain("the account _taskboxnet");
    expect(dir.users._taskboxnet).toBeDefined();
    expect(Object.keys(readRecord(p.accountsRecord).made)).toEqual(["_taskboxnet"]);
  });
});
