// The upgrade test (release/selftest-upgrade.sh and .ts): the parts that run without a VM. The old release is the
// newest published one that carries an app release's files; the script checks what it's given and says its plan.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { checkedFrom, newestAppRelease } from "../release/selftest-upgrade.ts";

const SCRIPT = join(import.meta.dir, "..", "release", "selftest-upgrade.sh");
const sh = (...args: string[]) => spawnSync("/bin/sh", [SCRIPT, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME!, TART: "/nonexistent/tart" } });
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
});
