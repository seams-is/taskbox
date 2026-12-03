// The guard puts the GitHub key keeper's daemon back while the box holds App keys: a box an older undo left
// with no keeper, as taskbox-1 after its rollback at 16:33, has its GitHub calls going through the keeper again.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paths } from "../src/config.ts";
import { BROKER_LABEL, watchPaths } from "../src/guardwatch.ts";
import { githubReach, keeperBack } from "../src/keeperback.ts";
import { brokerPathsOf } from "../src/keys.ts";
import { FakeSys } from "./fake.ts";
import { fakeLaunchd, tempRoot, testBox } from "./helpers.ts";

const me = process.getuid!();

function box(o: { keys?: boolean; account?: boolean } = {}) {
  const p = paths(tempRoot(), testBox());
  mkdirSync(join(p.app, "launchd"), { recursive: true });
  copyFileSync(join(import.meta.dir, "../launchd", `${BROKER_LABEL}.plist`), join(p.app, "launchd", `${BROKER_LABEL}.plist`));
  mkdirSync(dirname(p.guardPlist), { recursive: true });
  if (o.keys !== false) {
    mkdirSync(brokerPathsOf(p).keys, { recursive: true });
    writeFileSync(join(brokerPathsOf(p).keys, "runner-1234.pem"), "held");
  }
  const sys = new FakeSys();
  const loaded = fakeLaunchd(sys);
  sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/id" && args.join(" ") === "-u _taskboxgh" ? (o.account === false ? { code: 1, stdout: "", stderr: "id: _taskboxgh: no such user\n" } : { code: 0, stdout: "480\n", stderr: "" }) : undefined));
  return { p, sys, loaded, plist: watchPaths(p).brokerPlist };
}

describe("the guard puts the key keeper back", () => {
  test("gone with its plist, as an older undo left it: put back from this release and loaded", async () => {
    const b = box();
    expect(await keeperBack({ sys: b.sys, p: b.p, rootUid: me })).toEqual({ did: "keeping: put the GitHub key keeper's daemon back, so GitHub calls go through it again" });
    expect(readFileSync(b.plist, "utf8")).toBe(readFileSync(join(b.p.app, "launchd", `${BROKER_LABEL}.plist`), "utf8"));
    expect(b.loaded.has(BROKER_LABEL)).toBe(true);
    // Running: nothing more.
    b.sys.calls.length = 0;
    expect(await keeperBack({ sys: b.sys, p: b.p, rootUid: me })).toEqual({});
    expect(b.sys.calls.filter((c) => c.args[0] === "bootstrap")).toEqual([]);
  });

  test("a plist there but not loaded waits one pass, so an update's own reload is never raced", async () => {
    const b = box();
    writeFileSync(b.plist, "x");
    expect(await keeperBack({ sys: b.sys, p: b.p, rootUid: me })).toEqual({ unloaded: true });
    expect(b.loaded.has(BROKER_LABEL)).toBe(false);
    expect((await keeperBack({ sys: b.sys, p: b.p, rootUid: me }, true)).did).toBeDefined();
    expect(b.loaded.has(BROKER_LABEL)).toBe(true);
  });

  test("a box with no App keys has no keeper to put back", async () => {
    const b = box({ keys: false });
    expect(await keeperBack({ sys: b.sys, p: b.p, rootUid: me })).toEqual({});
    expect(existsSync(b.plist)).toBe(false);
  });

  test("with no keeper account it says what to do, and places nothing", async () => {
    const b = box({ account: false });
    const r = await keeperBack({ sys: b.sys, p: b.p, rootUid: me });
    expect(r.problem).toContain("taskbox update");
    expect(existsSync(b.plist)).toBe(false);
  });

  test("GitHub's reach: a refusal is an answer; only network and timeout aren't", async () => {
    const b = box();
    const reach = (a: () => Promise<{ ok: false; why: string; class: "network" | "refused" }>) => githubReach({ sys: b.sys, p: b.p, here: () => true, ask: a, waitMs: 6_000 });
    expect(await reach(async () => ({ ok: false, why: "runner group taskbox must list one repo", class: "refused" }))).toEqual({ ok: true });
    expect(await reach(async () => ({ ok: false, why: "the GitHub key keeper isn't running", class: "network" }))).toEqual({ ok: false, why: "the GitHub key keeper isn't running" });
    rmSync(brokerPathsOf(b.p).keys, { recursive: true });
    expect(await reach(async () => ({ ok: false, why: "x", class: "network" }))).toBeUndefined();
  });
});
