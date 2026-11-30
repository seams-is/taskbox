// tailscaled's log, kept safe by the guard (tslog.ts): only admins read it, a sign-in link's code is
// blanked, it stays under 4 MB, and a log every user could read goes aside. With it, the guard keeping
// tailscaled loaded, and the install, undo and remove steps for its LaunchDaemon and log. Every
// address here is made up.
import { describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tailscaledWatch } from "../src/guard.ts";
import { paths, TAILSCALED_LABEL } from "../src/config.ts";
import { BOOTOUT_WAIT_S, dropReloadJob } from "../src/install.ts";
import { ADMIN_GID, logMovedAt, placeTailscaledLog, TailscaledLogKeeper } from "../src/tslog.ts";
import { type OpsDeps, RELOAD_JOB, reloadPlistPath, reloadToken, remove, restartServices } from "../src/ops.ts";
import { oneShotPlist, oneShotScript } from "../src/core/child.ts";

const reloadScript = (label: string, plist: string, token: string, self: string) => oneShotScript({ job: RELOAD_JOB, target: label, plist, token, self, waitS: BOOTOUT_WAIT_S });
const reloadPlist = (script: string) => oneShotPlist(RELOAD_JOB, script);
import { FakeSys } from "./fake.ts";
import { quietBox, servicesObey, tempRoot, testBox } from "./helpers.ts";

const repo = join(import.meta.dir, "..");
const me = process.getuid!();
const LINES = [
  "2026/11/20 14:03:05 ssh-conn-20261120T140305-a1b2c3d4e5: handling conn: 100.101.102.103:50022->pat@100.64.0.1:22",
  "2026/11/20 14:03:47 ssh-conn-20261120T140305-a1b2c3d4e5: starting session: sess-20261120T140347-00aa11bb22",
].join("\n") + "\n";
const CODE = "a1B2c3D4e5F6";
const LINK = `2026/11/20 14:05:00 To authenticate, visit:\n\n\thttps://login.tailscale.com/a/${CODE}\n`;

// A box for the guard's pass: a log, and launchctl as taskbox's services answer.
function box(log?: string) {
  const p = paths(tempRoot(), testBox());
  mkdirSync(dirname(p.tailscaledLog), { recursive: true });
  if (log !== undefined) writeFileSync(p.tailscaledLog, log, { mode: 0o640 });
  const sys = new FakeSys();
  quietBox(sys);
  servicesObey(sys);
  sys.responders.unshift((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "print" ? { code: args[1] === `system/${TAILSCALED_LABEL}` ? 0 : 113, stdout: "", stderr: "" } : undefined));
  return { p, sys, keeper: new TailscaledLogKeeper(sys, p, me) };
}

describe("the guard's pass over tailscaled's log", () => {
  test("a sign-in link's code is blanked in place, byte for byte; the rest of the log stays", async () => {
    const b = box(LINES + LINK + LINES);
    const before = readFileSync(b.p.tailscaledLog, "utf8");
    await b.keeper.pass();
    const after = readFileSync(b.p.tailscaledLog, "utf8");
    expect(after.length).toBe(before.length);
    expect(after).not.toContain(CODE);
    expect(after).toBe(before.replace(CODE, "x".repeat(CODE.length)));
  });

  test("reads only what the log grew by", async () => {
    const b = box(LINES);
    await b.keeper.pass();
    expect(b.keeper.growth()).toBe(0);
    appendFileSync(b.p.tailscaledLog, LINK);
    expect(b.keeper.growth()).toBe(LINK.length);
    await b.keeper.pass();
    expect(readFileSync(b.p.tailscaledLog, "utf8")).not.toContain(CODE);
    expect(b.keeper.growth()).toBe(0);
  });

  test("past its limit, the log is emptied in place at once and its last part written to .0, blanked", async () => {
    const b = box(LINES.repeat(30) + LINK);
    const ino = statSync(b.p.tailscaledLog).ino;
    const k = new TailscaledLogKeeper(b.sys, b.p, me, 3000);
    expect(await k.pass()).toContain("moved tailscaled's log to taskbox-tailscaled.log.0");
    expect([statSync(b.p.tailscaledLog).size, statSync(b.p.tailscaledLog).ino]).toEqual([0, ino]);
    expect(statSync(`${b.p.tailscaledLog}.0`).mode & 0o777).toBe(0o640);
    const kept = readFileSync(`${b.p.tailscaledLog}.0`, "utf8");
    expect(kept.length).toBeLessThanOrEqual(3000);
    expect(kept).not.toContain(CODE);
  });

  test("a log every user could read is moved aside for root only, a new one made, and tailscaled restarted", async () => {
    const b = box(LINES);
    chmodSync(b.p.tailscaledLog, 0o644);
    expect(await b.keeper.pass()).toContain("moved to taskbox-tailscaled.log.old for root only, and a new one made; tailscaled restarted to open it");
    expect(statSync(`${b.p.tailscaledLog}.old`).mode & 0o777).toBe(0o600);
    expect([statSync(b.p.tailscaledLog).mode & 0o777, statSync(b.p.tailscaledLog).size]).toEqual([0o640, 0]);
    expect(b.sys.calls.some((c) => c.cmd === "/bin/launchctl" && c.args.join(" ") === `kickstart -k system/${TAILSCALED_LABEL}`)).toBe(true);
    // check says when it was moved, from the aside file.
    expect(logMovedAt(b.p)).toBeGreaterThan(0);
  });

  test("the log is read a part at a time", async () => {
    const b = box(LINES + LINK);
    const k = new TailscaledLogKeeper(b.sys, b.p, me, 2_000_000, 97);
    await k.pass();
    expect(k.largestRead).toBe(97);
  });

  test("never follows a link in place of the log", async () => {
    const b = box();
    const elsewhere = join(dirname(b.p.tailscaledLog), "elsewhere");
    writeFileSync(elsewhere, LINES + LINK, { mode: 0o644 });
    symlinkSync(elsewhere, b.p.tailscaledLog);
    await b.keeper.pass();
    expect([statSync(elsewhere).mode & 0o777, readFileSync(elsewhere, "utf8")]).toEqual([0o644, LINES + LINK]);
  });
});

describe("the guard keeps tailscaled loaded", () => {
  function watched(loaded: () => boolean, bootstrapCode = 0) {
    const sys = new FakeSys();
    quietBox(sys);
    servicesObey(sys);
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.tailscaledPlist), { recursive: true });
    writeFileSync(p.tailscaledPlist, "<plist/>");
    sys.responders.unshift((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "print" ? { code: loaded() ? 0 : 113, stdout: "", stderr: "" } : cmd === "/bin/launchctl" && args[0] === "bootstrap" ? { code: bootstrapCode, stdout: "", stderr: "" } : undefined));
    const said: string[] = [];
    const tick = tailscaledWatch(sys, p, { write: (l: string) => said.push(l) });
    const boots = () => sys.calls.filter((c) => c.args[0] === "bootstrap").length;
    return { sys, p, said, tick, boots };
  }

  test("a plist on disk but not loaded for 30 s is loaded, said, and tried again with a wait that doubles", async () => {
    const w = watched(() => false, 5);
    for (let s = 0; s < 28; s += 2) {
      await w.tick();
      w.sys.clock += 2000;
    }
    expect(w.boots()).toBe(0);
    await w.tick();
    w.sys.clock += 2000;
    await w.tick();
    expect(w.boots()).toBe(1);
    expect(w.said[0]).toContain("tailscaled's LaunchDaemon was on disk but not loaded for 30 s, so the guard loaded it: launchctl exit 5, trying again in 10 s.");
    for (let s = 0; s < 10; s += 2) {
      w.sys.clock += 2000;
      await w.tick();
    }
    expect(w.boots()).toBe(2);
    for (let s = 0; s < 18; s += 2) {
      w.sys.clock += 2000;
      await w.tick();
    }
    expect(w.boots()).toBe(2);
    w.sys.clock += 2000;
    await w.tick();
    expect(w.boots()).toBe(3);
  });

  test("a loaded tailscaled is left alone, and a load that worked is said once", async () => {
    let up = true;
    const w = watched(() => up);
    for (let i = 0; i < 30; i++) {
      await w.tick();
      w.sys.clock += 2000;
    }
    expect(w.boots()).toBe(0);
    up = false;
    for (let i = 0; i < 17; i++) {
      await w.tick();
      w.sys.clock += 2000;
    }
    expect(w.boots()).toBe(1);
    up = true;
    await w.tick();
    expect(w.said.at(-1)).toBe("tailscaled is loaded again.");
  });

  test("with no tailscaled plist on disk, nothing is loaded", async () => {
    const w = watched(() => false);
    rmSync(w.p.tailscaledPlist);
    for (let i = 0; i < 40; i++) {
      await w.tick();
      w.sys.clock += 2000;
    }
    expect(w.boots()).toBe(0);
  });
});

describe("tailscaled's LaunchDaemon and its log", () => {
  test("both plists send tailscaled's output to the log taskbox reads, never to /dev/null", () => {
    const want = paths("/", testBox()).tailscaledLog;
    expect(want).toBe("/private/var/log/taskbox-tailscaled.log");
    for (const f of readdirSync(join(repo, "launchd")).filter((n) => n.endsWith(".tailscaled.plist"))) {
      const text = readFileSync(join(repo, "launchd", f), "utf8");
      expect(text).toContain(`<key>StandardOutPath</key>\n  <string>${want}</string>`);
      expect(text).toContain(`<key>StandardErrorPath</key>\n  <string>${want}</string>`);
      expect(text).not.toContain("/dev/null");
    }
  });

  test("the log is made 640 and group admin, and a link in its place is moved aside", () => {
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.tailscaledLog), { recursive: true });
    const elsewhere = join(dirname(p.tailscaledLog), "elsewhere");
    writeFileSync(elsewhere, "x", { mode: 0o644 });
    symlinkSync(elsewhere, p.tailscaledLog);
    const owned: [string, number, number][] = [];
    placeTailscaledLog(p, (path, uid, gid) => owned.push([path, uid, gid]));
    expect(lstatSync(p.tailscaledLog).isFile()).toBe(true);
    expect(statSync(p.tailscaledLog).mode & 0o777).toBe(0o640);
    expect(owned).toEqual([[p.tailscaledLog, 0, ADMIN_GID]]);
    expect(readFileSync(elsewhere, "utf8")).toBe("x");
  });

  test("the install makes the log before any plist that names it, and carries on if it can't", () => {
    const src = readFileSync(join(repo, "src/install.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function install("));
    const at = fn.indexOf("placeTailscaledLog(");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(fn.indexOf("writeFileSync(d.paths.agentPlist"));
    expect(at).toBeLessThan(fn.indexOf("await loadDaemon(d, TAILSCALED_LABEL"));
    expect(fn.slice(at - 20, at)).toMatch(/try \{\s*$/);
  });

  function undoBox(logDir = true) {
    const sys = new FakeSys();
    quietBox(sys);
    servicesObey(sys);
    sys.responders.unshift((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "print" ? { code: 0, stdout: "state = running\n", stderr: "" } : undefined));
    const p = paths(tempRoot(), testBox());
    const now = join(dirname(p.opt), "taskbox-now");
    const was = join(dirname(p.opt), "taskbox-was");
    for (const dir of [now, was]) mkdirSync(join(dir, "app/launchd"), { recursive: true });
    const daemon = readFileSync(join(repo, "launchd", `${TAILSCALED_LABEL}.plist`), "utf8");
    writeFileSync(join(now, "app/launchd", `${TAILSCALED_LABEL}.plist`), daemon);
    mkdirSync(dirname(p.tailscaledPlist), { recursive: true });
    mkdirSync(dirname(p.tailscaleSocket), { recursive: true });
    writeFileSync(p.tailscaledPlist, daemon.replaceAll("/private/var/log/taskbox-tailscaled.log", "/dev/null"));
    if (logDir) mkdirSync(dirname(p.tailscaledLog), { recursive: true });
    // The one-shot is written only in folders that are root's alone: here, the tester's.
    const d: OpsDeps = { sys, paths: p, uid: 0, say: () => {}, ask: async () => "yes", rootUid: process.getuid!() };
    return { sys, p, now, was, daemon, d };
  }

  test("undo to another tailscaled plist writes it, makes the log, and leaves the reload to a one-shot LaunchDaemon", async () => {
    const { sys, p, now, was, daemon, d } = undoBox();
    const owned: string[] = [];
    expect(await restartServices(d, now, was, (path) => owned.push(path))).toContain("tailscaled loads again from this install's plist within a minute");
    expect(readFileSync(p.tailscaledPlist, "utf8")).toBe(daemon);
    const job = reloadPlistPath(p);
    // The token and the one-shot are each given to root on their new names, before the rename.
    expect(owned.map((o) => o.replace(/\.new\.\d+\.[0-9a-f]{16}$/, ""))).toEqual([p.tailscaledLog, reloadToken(p), job]);
    expect(existsSync(reloadToken(p))).toBe(true);
    expect(statSync(job).mode & 0o777).toBe(0o644);
    expect(readFileSync(job, "utf8")).toBe(reloadPlist(reloadScript(TAILSCALED_LABEL, p.tailscaledPlist, reloadToken(p), job)));
    const verbs = sys.calls.filter((c) => c.cmd === "/bin/launchctl" && c.args[0] !== "print").map((c) => c.args.join(" "));
    // This process never boots tailscaled out: over Tailscale SSH, that would end it halfway.
    expect(verbs).toEqual(["kickstart -k system/local.taskbox.guard", `bootout system/${RELOAD_JOB}`, `bootstrap system ${job}`]);
  });

  test("the reload job runs once, waits for tailscaled to go between bootout and bootstrap, then deletes its plist and boots itself out", () => {
    const s = reloadScript(TAILSCALED_LABEL, "/Library/LaunchDaemons/x.plist", "/var/run/tok", "/Library/LaunchDaemons/r.plist").split("\n");
    const end = `/bin/rm -f '/Library/LaunchDaemons/r.plist'; exec /bin/launchctl bootout system/${RELOAD_JOB}`;
    // With no token, it loads tailscaled only if it isn't, then removes itself.
    expect(s[0]).toBe(`[ -f '/var/run/tok' ] || { /bin/launchctl print system/${TAILSCALED_LABEL} >/dev/null 2>&1 || /bin/launchctl bootstrap system '/Library/LaunchDaemons/x.plist'; ${end}; }`);
    expect(s[1]).toBe("/bin/rm -f '/var/run/tok'");
    expect(s[2]).toBe(`/bin/launchctl bootout system/${TAILSCALED_LABEL}`);
    expect(s[3]).toContain(`while /bin/launchctl print system/${TAILSCALED_LABEL} >/dev/null 2>&1 && [ $i -lt ${BOOTOUT_WAIT_S} ]`);
    expect(s[4]).toContain("/bin/launchctl bootstrap system '/Library/LaunchDaemons/x.plist' && break");
    expect(s.at(-1)).toBe(end);
  });

  test("the reload plist runs at load, is never kept alive, and carries the script as it is", () => {
    const script = reloadScript(TAILSCALED_LABEL, "/Library/LaunchDaemons/x.plist", "/var/run/tok", "/Library/LaunchDaemons/r.plist");
    const xml = reloadPlist(script);
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).not.toContain("KeepAlive");
    expect(xml).toContain(`<string>${RELOAD_JOB}</string>`);
    if (!existsSync("/usr/bin/plutil")) return;
    const f = join(tempRoot(), "r.plist");
    writeFileSync(f, xml);
    expect(Bun.spawnSync(["/usr/bin/plutil", "-lint", f]).exitCode).toBe(0);
    expect(Bun.spawnSync(["/usr/bin/plutil", "-extract", "ProgramArguments.2", "raw", "-o", "-", f]).stdout.toString().replace(/\n$/, "")).toBe(script);
  });

  test("remove and the next install delete a reload LaunchDaemon an undo left", async () => {
    const src = readFileSync(join(repo, "src/install.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function install("));
    expect(fn.indexOf("await dropReloadJob(d.sys, d.paths)")).toBeGreaterThan(0);
    expect(fn.indexOf("await dropReloadJob(d.sys, d.paths)")).toBeLessThan(fn.indexOf("await loadDaemon(d, TAILSCALED_LABEL"));
    const sys = new FakeSys();
    quietBox(sys);
    servicesObey(sys);
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.tailscaledPlist), { recursive: true });
    writeFileSync(reloadPlistPath(p), "<plist/>");
    expect(await dropReloadJob(sys, p)).toBe(true);
    expect(existsSync(reloadPlistPath(p))).toBe(false);
    expect(sys.calls.map((c) => c.args.join(" "))).toEqual([`bootout system/${RELOAD_JOB}`]);
    expect(await dropReloadJob(sys, p)).toBe(false);
  });

  test("undo carries on when the log can't be made, and says so", async () => {
    const { sys, now, was, d } = undoBox(false);
    expect(await restartServices(d, now, was, () => {})).toContain("tailscaled's log couldn't be made first");
    expect(sys.calls.some((c) => c.args[0] === "bootstrap" && c.args[2] === reloadPlistPath(d.paths))).toBe(true);
  });

  test("remove takes the log, .0, .old, undo's token and its reload LaunchDaemon away", async () => {
    const sys = new FakeSys();
    quietBox(sys);
    servicesObey(sys);
    sys.responders.unshift((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "print" ? { code: 113, stdout: "", stderr: "" } : undefined));
    const p = paths(tempRoot(), testBox());
    for (const f of [p.tailscaledLog, p.tailscaleSocket, p.tailscaledPlist]) mkdirSync(dirname(f), { recursive: true });
    const files = [p.tailscaledLog, `${p.tailscaledLog}.0`, `${p.tailscaledLog}.0.new`, `${p.tailscaledLog}.old`, reloadToken(p), reloadPlistPath(p)];
    for (const f of files) writeFileSync(f, "x");
    const answers = ["yes", "no"];
    await remove({ sys, paths: p, uid: 0, say: () => {}, ask: async () => answers.shift() ?? "no" }, { serviceUid: 502 });
    for (const f of files) expect({ f, there: existsSync(f) }).toEqual({ f, there: false });
  });
});
