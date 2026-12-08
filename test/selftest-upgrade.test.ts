// The upgrade test (release/selftest-upgrade.sh and .ts): the parts that run without a VM. The old release is the
// newest published one that carries an app release's files; the script checks what it's given and says its plan.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedFrom, newestAppRelease } from "../release/selftest-upgrade.ts";

const SCRIPT = join(import.meta.dir, "..", "release", "selftest-upgrade.sh");
// A home of its own: a run's lock and logs go under HOME/Library/Logs/taskbox-selftest.
const HOME = mkdtempSync(join(tmpdir(), "taskbox-upgrade-home-"));
const ROOT = join(HOME, "Library", "Logs", "taskbox-selftest");
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const sh = (...args: string[]) => spawnSync("/bin/sh", [SCRIPT, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME, TART: "/nonexistent/tart" } });
const app = (v: string) => ["statement.json", "statement.json.sig", "signers-revokes.json", `Taskbox-v${v}.pkg`].map((name) => ({ name }));

describe("the old release", () => {
  test("is the newest published release with an app release's four files", () => {
    const listed = [
      { tag_name: "v4.0.0-rc.4", draft: true, assets: app("4.0.0-rc.4") },
      { tag_name: "v4.0.0-rc.3", draft: false, assets: app("4.0.0-rc.3") },
      { tag_name: "v4.0.0-rc.2", draft: false, assets: app("4.0.0-rc.2") },
      { tag_name: "v4.0.0-rc.10", draft: false, assets: app("4.0.0-rc.9") }, // its pkg isn't its own
      { tag_name: "v3.0.0-rc.10", draft: false, assets: [{ name: "statement.json" }, { name: "taskbox-v3.0.0-rc.10.tar.gz" }] },
      { tag_name: "junk", draft: false, assets: app("junk") },
    ];
    expect(newestAppRelease(listed)).toBe("4.0.0-rc.3");
    expect(newestAppRelease(listed.slice(4))).toBeUndefined();
  });

  test("is checked as an update from the oldest release it takes", () => {
    expect(checkedFrom({ version: "4.0.0-rc.3", minFrom: "4.0.0-rc.1" })).toBe("4.0.0-rc.1");
    expect(checkedFrom({ version: "4.0.0-rc.3", minFrom: "4.0.0-rc.3" })).toBeUndefined();
    expect(checkedFrom(undefined)).toBeUndefined();
  });
});

describe("the script", () => {
  test("parses", () => {
    expect(spawnSync("/bin/sh", ["-n", SCRIPT]).status).toBe(0);
  });

  test("--dry-run says the plan and starts nothing", () => {
    const r = sh("--dry-run", "--old", "4.0.0-rc.3");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("old:   v4.0.0-rc.3, downloaded from GitHub and checked as the updater checks it");
    expect(r.stdout).toContain("VM taskbox-upgrade-running");
    expect(r.stdout).toContain("3 self-update: skipped");
    expect(r.stdout).toContain("dry run: nothing was downloaded, built or started");
    expect(existsSync(ROOT)).toBe(false); // no lock, no log folder
  });

  test("rc.N to rc.N+1 with no pkg built: the self-update release's pkg is the new one, downloaded like the old", () => {
    const r = sh("--dry-run", "--old", "4.0.0-rc.4", "--self-update", "4.0.0-rc.5");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("new:   the --self-update release's pkg");
    expect(r.stdout).toContain("3 self-update: VM taskbox-upgrade-self: old set up, a host job running, it updates itself to v4.0.0-rc.5, downloaded from GitHub");
    const dir = mkdtempSync(join(tmpdir(), "taskbox-selfdir-"));
    for (const f of ["statement.json", "statement.json.sig", "signers-revokes.json", "Taskbox-v4.0.0-rc.5.pkg"]) writeFileSync(join(dir, f), "");
    const d = sh("--dry-run", "--self-update", dir);
    expect(d.status).toBe(0);
    expect(d.stdout).toContain(`it updates itself to the release in ${dir}`);
    rmSync(join(dir, "signers-revokes.json"));
    expect(sh("--dry-run", "--self-update", dir).stdout).toContain("not a release folder (it has no signers-revokes.json)");
    expect(sh("--self-update", "latest").stdout).toContain("--self-update takes a release folder or a version");
  });

  test("refuses what it can't use, before anything starts", () => {
    expect(sh("--old", "latest").stdout).toContain("--old takes a pkg or a version");
    expect(sh("--old", "/nonexistent/old.pkg").stdout).toContain("there's no such pkg");
    expect(sh("--new", "/nonexistent/new.pkg").stdout).toContain("there's no such pkg");
    expect(sh("--self-update", "/").stdout).toContain("not a release folder");
    expect(sh("--frobnicate").status).toBe(2);
    // Without Tart nothing starts, and it says how to give it.
    const r = sh();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("--tart PATH");
  });

  test("one at a time: a second run refuses, naming the first's pid, and leaves its lock alone", () => {
    const lock = join(ROOT, "upgrade.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), `${process.pid}\n`);
    writeFileSync(join(lock, "output"), "/first/output.log\n");
    const r = sh();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`another upgrade test is running on this Mac (pid ${process.pid}; it writes to /first/output.log)`);
    expect(readFileSync(join(lock, "pid"), "utf8").trim()).toBe(String(process.pid));
    // A lock with no pid yet: one is starting, or stopped before it could say; it isn't taken.
    rmSync(join(lock, "pid"));
    expect(sh().stdout).toContain("another upgrade test is starting on this Mac");
    rmSync(ROOT, { recursive: true, force: true });
  });

  test("a lock left by a run that's gone is taken over, and the run's output is kept in its log folder", () => {
    const lock = join(ROOT, "upgrade.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), "99999999\n"); // no such process
    const r = sh();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("--tart PATH");
    expect(existsSync(lock)).toBe(false); // released on exit
    const runs = readdirSync(ROOT).filter((d) => d.startsWith("upgrade-"));
    expect(runs).toHaveLength(1);
    const out = readFileSync(join(ROOT, runs[0]!, "output.log"), "utf8");
    expect(out).toContain("taskbox's upgrade test");
    expect(out).toContain("--tart PATH");
    expect(out).toContain(`The logs: ${join(ROOT, runs[0]!)}`);
    expect(readdirSync(join(ROOT, runs[0]!))).toEqual(["output.log"]);
    rmSync(ROOT, { recursive: true, force: true });
  });
});
