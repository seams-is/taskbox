// The guard puts the GitHub key keeper's daemon back while the box holds App keys: a box an older undo left
// with no keeper, as taskbox-1 after its rollback at 16:33, has its GitHub calls going through the keeper again.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paths } from "../src/config.ts";
import { BROKER_LABEL, watchPaths } from "../src/guardwatch.ts";
import { githubReach, keeperBack } from "../src/keeperback.ts";
import { askBroker } from "../src/broker.ts";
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
  sys.responders.push((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "print-disabled" ? { code: 0, stdout: "disabled services = {\n}\n", stderr: "" } : undefined));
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

  // taskbox-1: rc.7 installed over rc.5, rolled back at 16:33 by an undo that booted the keeper out and removed its
  // plist. A restart at 16:58 started no keeper, so the loop's next GitHub calls failed as network. rc.8's guard puts it back.
  test("taskbox-1's state: the loop's GitHub call fails as network with no keeper, and rc.8's keeping pass puts the keeper back", async () => {
    const b = box();
    const gone = await askBroker(join(mkdtempSync("/tmp/tb-"), "broker.sock"), { ask: "group-state" }, 2_000);
    expect(gone).toEqual({ ok: false, why: "the GitHub key keeper isn't running", class: "network", down: true });
    expect(existsSync(b.plist)).toBe(false);
    const lines: string[] = [];
    b.sys.responders.push((cmd) => (cmd === "/usr/sbin/sysctl" ? { code: 1, stdout: "", stderr: "" } : undefined));
    await import("../src/passes/index.ts");
    const { keepingPass } = await import("../src/passes/keeping.ts");
    await keepingPass.make({ sys: b.sys, cfg: {}, p: b.p, log: { write: (l: string) => void lines.push(l) }, writer: true, rootUid: me } as never)!.start!(b.sys.now())!();
    expect(lines).toContain("keeping: put the GitHub key keeper's daemon back, so GitHub calls go through it again");
    expect(b.loaded.has(BROKER_LABEL)).toBe(true);
  });
});

describe("the keeper's absence has its own reason", () => {
  test("a GitHub call that never reached the keeper is counted as the keeper's, and status says so with its fix", async () => {
    const { BrokerGitHub } = await import("../src/broker.ts");
    const { RunnerChain, githubState } = await import("../src/ghfail.ts");
    const { Log } = await import("../src/log.ts");
    const { CFG } = await import("./helpers.ts");
    const sock = join(mkdtempSync("/tmp/tb-"), "broker.sock");
    const gh = new BrokerGitHub(new FakeSys(), CFG, new Log(), (a) => askBroker(sock, a, 2_000));
    const chain = new RunnerChain(3);
    let now = 1_800_000_000_000;
    for (let i = 0; i < 3; i++, now += 61_000) await chain.run(() => now, () => gh.runnerGroupId("x")).catch(() => undefined);
    const st = githubState(chain.record(now), now)!;
    expect(st.word).toBe("Failing");
    expect(st.detail).toStartWith("the GitHub key keeper isn't running");
    expect(st.detail).not.toContain("network");
    expect(st.next).toContain("The guard puts the key keeper back");
  });
});

describe("the guard's start, as on taskbox-1 after the restart", () => {
  test("the keeper's plist removed and its label disabled: the first keeping pass enables, writes and bootstraps it", async () => {
    const b = box();
    let disabled = true;
    const order: string[] = [];
    b.sys.responders.unshift((cmd, args) => {
      if (cmd !== "/bin/launchctl") return undefined;
      if (args[0] === "print-disabled") return { code: 0, stdout: `disabled services = {\n\t"${BROKER_LABEL}" => disabled\n}\n`.replace("disabled\n}", disabled ? "disabled\n}" : "enabled\n}"), stderr: "" };
      if (args[0] === "enable") return (order.push("enable"), (disabled = false), { code: 0, stdout: "", stderr: "" });
      if (args[0] === "bootstrap") {
        order.push("bootstrap");
        if (disabled) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" };
      }
      return undefined;
    });
    b.sys.responders.push((cmd) => (cmd === "/usr/sbin/sysctl" ? { code: 1, stdout: "", stderr: "" } : undefined));
    const lines: string[] = [];
    await import("../src/passes/index.ts");
    const { keepingPass } = await import("../src/passes/keeping.ts");
    await keepingPass.make({ sys: b.sys, cfg: {}, p: b.p, log: { write: (l: string) => void lines.push(l) }, writer: true, rootUid: me } as never)!.start!(b.sys.now())!();
    expect(order).toEqual(["enable", "bootstrap"]);
    expect(b.loaded.has(BROKER_LABEL)).toBe(true);
    expect(existsSync(b.plist)).toBe(true);
    expect(lines).toContain("keeping: put the GitHub key keeper's daemon back, so GitHub calls go through it again");
  });

  test("its plist there but the label disabled: not left for a pass, enabled and loaded at once", async () => {
    const b = box();
    writeFileSync(b.plist, readFileSync(join(b.p.app, "launchd", `${BROKER_LABEL}.plist`), "utf8"));
    b.sys.responders.unshift((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "print-disabled" ? { code: 0, stdout: `\t"${BROKER_LABEL}" => true\n`, stderr: "" } : cmd === "/bin/launchctl" && args[0] === "enable" ? { code: 0, stdout: "", stderr: "" } : undefined));
    expect((await keeperBack({ sys: b.sys, p: b.p, rootUid: me })).did).toBeDefined();
    expect(b.sys.calls.some((c) => c.args.join(" ") === `enable system/${BROKER_LABEL}`)).toBe(true);
    expect(b.loaded.has(BROKER_LABEL)).toBe(true);
  });
});
