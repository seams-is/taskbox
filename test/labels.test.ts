// taskbox's launchd labels, and a box installed under an earlier prefix moving to them: the update
// retires the old guard and tailscaled, the loop moves itself between jobs, and stop, start and remove
// know both names while the old loop may still run. Also the settings that make the code general.
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AGENT_LABEL, assetUrl, boxNames, GUARD_LABEL, LABEL_PREFIX, loadConfig, paths, previousLabels, OLD_TAILSCALE_SOCKET, TAILSCALE_SOCKET, TAILSCALED_LABEL } from "../src/config.ts";
import { BOOTOUT_WAIT_S, retirePrevious, Stop } from "../src/install.ts";
import { reloadToken, remove, restartServices } from "../src/ops.ts";
import { FakeSys } from "./fake.ts";
import { CFG, quietBox, servicesObey, tempRoot, testBox } from "./helpers.ts";

const OLD = "org.example.taskbox";
const old = previousLabels(OLD);
const repo = join(import.meta.dir, "..");

// A fake launchd. Each loaded service has a pid, or 0 when loaded but not running. bootstrap loads a
// plist under its file's name and starts it; bootout unloads.
// lingers: how many prints a service still answers after its bootout, as tailscaled does for about
// 3 s while its process exits (ran in a Tart test Mac).
function launchd(sys: FakeSys, loaded: Record<string, number>, opts: { bootstrapFails?: boolean; bootoutFails?: string[]; lingers?: Record<string, number> } = {}) {
  let next = 9000;
  const leaving: Record<string, number> = {};
  sys.responders.push((cmd, args) => {
    if (cmd !== "/bin/launchctl") return undefined;
    const [verb, a, b] = args;
    if (verb === "print") {
      if (leaving[a!]) {
        leaving[a!]!--;
        return { code: 0, stdout: "\tstate = exiting\n", stderr: "" };
      }
      if (!(a! in loaded)) return { code: 113, stdout: "", stderr: "Could not find service" };
      const pid = loaded[a!]!;
      return { code: 0, stdout: pid ? `\tstate = running\n\tpid = ${pid}\n` : "\tstate = not running\n", stderr: "" };
    }
    if (verb === "bootout") {
      if (opts.bootoutFails?.includes(a!)) return { code: 5, stdout: "", stderr: "Boot-out failed: 5" };
      const had = a! in loaded;
      delete loaded[a!];
      if (had && opts.lingers?.[a!]) leaving[a!] = opts.lingers[a!]!;
      return { code: had ? 0 : 3, stdout: "", stderr: had ? "" : "No such process" };
    }
    if (verb === "bootstrap") {
      if (opts.bootstrapFails) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5" };
      if (Object.values(leaving).some((n) => n > 0)) return { code: 37, stdout: "", stderr: "Bootstrap failed: 37: Operation already in progress" };
      loaded[`${a}/${basename(b!, ".plist")}`] = next++;
      return { code: 0, stdout: "", stderr: "" };
    }
    return undefined;
  });
  return loaded;
}

describe("the labels", () => {
  test("are neutral and match each plist's own Label and file name", () => {
    // The labels name no org, project or box, so any copy of taskbox can use them.
    const c = JSON.parse(readFileSync(join(repo, "test/fixtures/box.json"), "utf8"));
    for (const word of [c.org, c.project, c.runnerNamePrefix]) expect(LABEL_PREFIX.split(".")).not.toContain(word);
    for (const label of [AGENT_LABEL, GUARD_LABEL, TAILSCALED_LABEL]) expect(label.startsWith(`${LABEL_PREFIX}.`)).toBe(true);
    for (const label of [AGENT_LABEL, GUARD_LABEL, TAILSCALED_LABEL]) {
      const text = readFileSync(join(repo, "launchd", `${label}.plist`), "utf8");
      expect(text).toContain(`<key>Label</key>\n  <string>${label}</string>`);
    }
  });

});

describe("an update on a box installed under the old labels", () => {
  function box(loaded: Record<string, number>) {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    const l = launchd(sys, loaded);
    const p = paths(tempRoot(), testBox());
    for (const f of [p.agentPlist, p.guardPlist]) mkdirSync(join(f, ".."), { recursive: true });
    const files = [join(p.agentPlist, "..", `${old.loop}.plist`), join(p.guardPlist, "..", `${old.guard}.plist`), join(p.guardPlist, "..", `${old.tailscaled}.plist`)];
    for (const f of files) writeFileSync(f, "<plist/>");
    const said: string[] = [];
    return { sys, l, p, files, said, d: { sys, paths: p, say: (s: string) => said.push(s) } };
  }

  test("boots out the old guard and tailscaled, and removes all three old files", async () => {
    const b = box({ [`system/${old.guard}`]: 100, [`system/${old.tailscaled}`]: 101, [`gui/502/${old.loop}`]: 102 });
    await retirePrevious(b.d, OLD);
    expect(b.l[`system/${old.guard}`]).toBeUndefined();
    expect(b.l[`system/${old.tailscaled}`]).toBeUndefined();
    for (const f of b.files) expect(existsSync(f)).toBe(false);
    // The loop in ci's session is left running, so a job isn't cut: it moves itself later.
    expect(b.l[`gui/502/${old.loop}`]).toBe(102);
    expect(b.sys.calls.some((c) => c.args[0] === "bootout" && c.args[1]!.startsWith("gui/"))).toBe(false);
    expect(b.said).toEqual([]);
  });

  test("an old tailscaled that won't stop loads nothing new, puts the guard back, keeps every old file and stops the update", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    const l = launchd(sys, { [`system/${old.guard}`]: 100, [`system/${old.tailscaled}`]: 101 }, { bootoutFails: [`system/${old.tailscaled}`] });
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.guardPlist, ".."), { recursive: true });
    mkdirSync(join(p.agentPlist, ".."), { recursive: true });
    const files = [join(p.agentPlist, "..", `${old.loop}.plist`), join(p.guardPlist, "..", `${old.guard}.plist`), join(p.guardPlist, "..", `${old.tailscaled}.plist`)];
    for (const f of files) writeFileSync(f, "<plist/>");
    await expect(retirePrevious({ sys, paths: p, say: () => {} }, OLD)).rejects.toThrow("tailscaled under the old name didn't stop, so the services keep their old names and nothing new was loaded. Type taskbox update again; if it says this twice, restart the Mac, then type taskbox update.");
    // The old guard, booted out, is loaded again from its file, so Screen Sharing stays guarded.
    expect(l[`system/${old.guard}`]).toBeGreaterThan(0);
    expect(l[`system/${old.tailscaled}`]).toBe(101);
    for (const f of files) expect(existsSync(f)).toBe(true);
    expect(Object.keys(l).some((k) => k.includes(LABEL_PREFIX))).toBe(false);
  });

  test("a box already moved, or never under the old names, is left as it is", async () => {
    const b = box({ [`system/${GUARD_LABEL}`]: 200 });
    await retirePrevious(b.d, OLD);
    expect(b.l).toEqual({ [`system/${GUARD_LABEL}`]: 200 });
    expect(b.said).toEqual([]);
  });

});

describe("the settings that make the code general", () => {
  const dir = mkdtempSync(join(tmpdir(), "taskbox-cfg-"));
  const base = JSON.parse(readFileSync(join(repo, "test/fixtures/box.json"), "utf8"));
  const load = (v: Record<string, unknown>) => (writeFileSync(join(dir, "taskbox.json"), JSON.stringify({ ...base, ...v })), () => loadConfig(dir));

  test("the example loads, with made-up names only", () => {
    writeFileSync(join(dir, "taskbox.json"), JSON.stringify(base));
    const c = loadConfig(dir);
    expect([c.org, c.jobsFrom, c.project, c.appId]).toEqual(["example-org", "example-org/app", "app", 123456]);
  });

  test("project, org, repo and jobsFrom are checked", () => {
    for (const bad of [undefined, "", "App", "../x", "a b", 7]) expect(load({ project: bad })).toThrow("project");
    for (const bad of [undefined, "", "a/b", "-x"]) expect(load({ org: bad })).toThrow("org");
    for (const bad of [undefined, "", "a/b"]) expect(load({ repo: bad })).toThrow("repo");
    for (const bad of [undefined, "app", "a/b/c", "a b/c"]) expect(load({ jobsFrom: bad })).toThrow("jobsFrom");
  });

  test("accounts.people names the box's own users, and no user is built in", () => {
    expect(load({ accounts: { service: "taskbox", people: [] } })().accounts.people).toEqual([]);
    expect(load({ accounts: { service: "taskbox", people: ["pat"] } })().accounts.people).toEqual(["pat"]);
    for (const bad of [["root"], "pat", [7]]) expect(load({ accounts: { service: "taskbox", people: bad } })).toThrow("accounts.people");
    expect(load({ accounts: { service: "taskbox" } })().accounts).toEqual({ service: "taskbox", people: [] });
  });

  test("previousLabelPrefix is an earlier prefix, never the current one", () => {
    expect(load({ previousLabelPrefix: OLD })().previousLabelPrefix).toBe(OLD);
    for (const bad of [LABEL_PREFIX, "nodots", "a..b", "a.b/c", 7]) expect(load({ previousLabelPrefix: bad })).toThrow("previousLabelPrefix");
  });

  test("boxNames reads the project and prefix from settings that may not be complete", () => {
    const accounts = { service: "taskbox", agent: "taskbox-agent" };
    writeFileSync(join(dir, "taskbox.json"), JSON.stringify({ project: "app", accounts }));
    expect(boxNames(dir)).toEqual({ project: "app", service: "taskbox", agent: "taskbox-agent" });
    writeFileSync(join(dir, "taskbox.json"), JSON.stringify({ project: "app" }));
    expect(() => boxNames(dir)).toThrow("taskbox.json has no accounts.service");
    writeFileSync(join(dir, "taskbox.json"), JSON.stringify({}));
    expect(() => boxNames(dir)).toThrow("taskbox.json has no project");
    expect(() => boxNames(join(dir, "none"))).toThrow("taskbox.json can't be read");
  });

  test("a release asset's address comes from org and repo", () => {
    expect(assetUrl(CFG, 123)).toBe("https://api.github.com/repos/example-org/taskbox/releases/assets/123");
  });
});

describe("time limits", () => {
  test("every launchctl call has a time limit", () => {
    for (const f of readdirSync(join(repo, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(repo, "src", f), "utf8");
      for (const m of text.matchAll(/run\("\/bin\/launchctl", \[[^\]]*\]\)/g)) throw new Error(`${f}: ${m[0]} has no time limit`);
    }
  });
});

describe("the old tailscaled at the second update", () => {
  test("the second update waits for the old tailscaled to finish exiting, then retires it", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    sys.sleep = async () => {};
    const l = launchd(sys, { [`system/${old.guard}`]: 100, [`system/${old.tailscaled}`]: 101 }, { lingers: { [`system/${old.tailscaled}`]: 3 } });
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.guardPlist, ".."), { recursive: true });
    mkdirSync(join(p.agentPlist, ".."), { recursive: true });
    await retirePrevious({ sys, paths: p, say: () => {} }, OLD);
    expect(l).toEqual({});
    expect(existsSync(join(p.guardPlist, "..", `${old.tailscaled}.plist`))).toBe(false);
  });

  test("one that never goes is stuck only after the wait", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    let slept = 0;
    sys.sleep = async () => void slept++;
    launchd(sys, { [`system/${old.tailscaled}`]: 101 }, { lingers: { [`system/${old.tailscaled}`]: 999 } });
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.guardPlist, ".."), { recursive: true });
    await expect(retirePrevious({ sys, paths: p, say: () => {} }, OLD)).rejects.toThrow("tailscaled under the old name didn't stop");
    expect(slept).toBe(BOOTOUT_WAIT_S);
  });

  test("remove stops tailscaled under either name and removes its files, state and socket", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    sys.sleep = async () => {};
    const l = launchd(sys, { [`system/${TAILSCALED_LABEL}`]: 11, [`system/${GUARD_LABEL}`]: 13 }, { lingers: { [`system/${TAILSCALED_LABEL}`]: 2 } });
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.guardPlist, ".."), { recursive: true });
    const files = [p.tailscaledPlist, p.tailscaleSocket, p.oldTailscaleSocket];
    for (const f of files) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "x");
    }
    mkdirSync(join(p.tailscaleState, "x"), { recursive: true });
    const said: string[] = [];
    await remove({ sys, paths: p, uid: 0, say: (s) => said.push(s), ask: async () => "yes" }, { serviceUid: 502 });
    expect(l).toEqual({});
    for (const f of [...files, p.tailscaleState, p.tailscaleSocketDir]) expect(existsSync(f)).toBe(false);
    expect(said.join("\n")).toContain("stopped taskbox's Tailscale");
    expect(said.join("\n")).toContain("removed Tailscale's socket under its old name");
  });

  test("remove keeps tailscaled's files when it won't stop, and says so", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    sys.sleep = async () => {};
    launchd(sys, { [`system/${TAILSCALED_LABEL}`]: 11 }, { bootoutFails: [`system/${TAILSCALED_LABEL}`] });
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.tailscaleState, "x"), { recursive: true });
    const said: string[] = [];
    expect(await remove({ sys, paths: p, uid: 0, say: (s) => said.push(s), ask: async () => "yes" }, { serviceUid: 502 })).toBe(1);
    expect(existsSync(p.tailscaleState)).toBe(true);
    expect(said.join("\n")).toContain("taskbox's Tailscale, which didn't stop");
  });
});

describe("undo restarts the root services on the code it went back to", () => {
  const installs = (sameTailscaled: boolean) => {
    const root = tempRoot();
    const now = join(root, "opt/taskbox-now");
    const was = join(root, "opt/taskbox-was");
    for (const [dir, bytes] of [[now, "tailscaled A"], [was, sameTailscaled ? "tailscaled A" : "tailscaled B"]] as const) {
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "bin/tailscaled"), bytes);
    }
    return { now, was };
  };
  const kicks = (sys: FakeSys) => sys.calls.filter((c) => c.args[0] === "kickstart").map((c) => c.args.join(" "));

  test("tailscaled's LaunchDaemon goes back to the kept install's, such as one with the old socket name, and is loaded again", async () => {
    // As logins.test.ts has it: the plist is written back, and a one-shot LaunchDaemon loads it again.
    const box = () => {
      const x = new FakeSys();
      x.sleep = async () => {};
      servicesObey(x);
      launchd(x, { [`system/${GUARD_LABEL}`]: 1, [`system/${TAILSCALED_LABEL}`]: 2 });
      return x;
    };
    const sys = box();
    const { now, was } = installs(true);
    const d = { sys, paths: paths(tempRoot(), testBox()), uid: 0, say: () => {}, ask: async () => "yes", rootUid: process.getuid!() };
    const oldPlist = readFileSync(join(import.meta.dir, "../launchd/local.taskbox.tailscaled.plist"), "utf8").replace(TAILSCALE_SOCKET, OLD_TAILSCALE_SOCKET);
    mkdirSync(join(now, "app/launchd"), { recursive: true });
    writeFileSync(join(now, "app/launchd", `${TAILSCALED_LABEL}.plist`), oldPlist);
    mkdirSync(dirname(d.paths.tailscaledPlist), { recursive: true });
    writeFileSync(d.paths.tailscaledPlist, readFileSync(join(import.meta.dir, "../launchd/local.taskbox.tailscaled.plist")));
    for (const f of [d.paths.tailscaledLog, reloadToken(d.paths)]) mkdirSync(dirname(f), { recursive: true });
    const noChown = () => {};
    expect(await restartServices(d, now, was, noChown)).toContain("tailscaled loads again from this install's plist within a minute");
    expect(readFileSync(d.paths.tailscaledPlist, "utf8")).toBe(oldPlist);
    const verbs = sys.calls.filter((c) => c.cmd === "/bin/launchctl" && c.args.join(" ").includes("tailscale")).map((c) => c.args[0]);
    expect(verbs).toEqual(["print", "bootout", "bootstrap"]);
    // With a pool account, undo says the socket is back where other accounts can reach it.
    mkdirSync(dirname(d.paths.poolRecord), { recursive: true });
    writeFileSync(d.paths.poolRecord, "{}");
    writeFileSync(d.paths.tailscaledPlist, readFileSync(join(import.meta.dir, "../launchd/local.taskbox.tailscaled.plist")));
    expect(await restartServices({ ...d, sys: box() }, now, was, noChown)).toContain(`The older install puts tailscaled's socket back at its old path, ${OLD_TAILSCALE_SOCKET}, where other accounts on the box, the workspace account included, can reach it. Type taskbox update to move it back.`);
    rmSync(d.paths.poolRecord);
    // The same plist: nothing is reloaded.
    const again = box();
    await restartServices({ ...d, sys: again }, now, was, noChown);
    expect(again.calls.some((c) => c.args[0] === "bootout")).toBe(false);
  });

  test("the guard restarts under the name it runs under; tailscaled only when its binary differs", async () => {
    for (const [loaded, guard, ts] of [
      [{ [`system/${GUARD_LABEL}`]: 1, [`system/${TAILSCALED_LABEL}`]: 2 }, GUARD_LABEL, TAILSCALED_LABEL],
    ] as const) {
      for (const same of [true, false]) {
        const sys = new FakeSys();
        servicesObey(sys);
        quietBox(sys);
        launchd(sys, { ...loaded });
        const { now, was } = installs(same);
        const d = { sys, paths: paths(tempRoot(), testBox()), uid: 0, say: () => {}, ask: async () => "yes" };
        expect(await restartServices(d, now, was)).toBeUndefined();
        expect(kicks(sys)).toEqual([`kickstart -k system/${guard}`, ...(same ? [] : [`kickstart -k system/${ts}`])]);
      }
    }
  });

  test("a restart that fails is said, with what it means", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    launchd(sys, { [`system/${GUARD_LABEL}`]: 1 });
    sys.responders.unshift((cmd, args) => (cmd === "/bin/launchctl" && args[0] === "kickstart" ? { code: 5, stdout: "", stderr: "" } : undefined));
    const { now, was } = installs(true);
    const d = { sys, paths: paths(tempRoot(), testBox()), uid: 0, say: () => {}, ask: async () => "yes" };
    expect(await restartServices(d, now, was)).toBe("the guard didn't restart, so it runs the newer code until the Mac restarts.");
  });

});

describe("between the two updates that move the names: what the owner is told", () => {
  test("a daemon that won't stop is an owner step, and says what is true", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    sys.sleep = async () => {};
    launchd(sys, { [`system/${old.tailscaled}`]: 101 }, { lingers: { [`system/${old.tailscaled}`]: 999 } });
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.guardPlist, ".."), { recursive: true });
    const e = await retirePrevious({ sys, paths: p, say: () => {} }, OLD).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Stop);
    expect((e as Stop).owner).toBe(true);
    expect((e as Stop).message).not.toContain("runs as before");
  });

  test("each new plist is written before its old one goes, so a power cut never leaves neither", async () => {
    const sys = new FakeSys();
    servicesObey(sys);
    quietBox(sys);
    launchd(sys, { [`system/${old.guard}`]: 1, [`system/${old.tailscaled}`]: 2 });
    const p = paths(tempRoot(), testBox());
    const app = join(p.app, "launchd");
    mkdirSync(app, { recursive: true });
    for (const l of [AGENT_LABEL, GUARD_LABEL, TAILSCALED_LABEL]) writeFileSync(join(app, `${l}.plist`), `<plist>${l}</plist>`);
    for (const f of [p.guardPlist, p.agentPlist]) mkdirSync(join(f, ".."), { recursive: true });
    for (const [f, l] of [[p.guardPlist, old.guard], [p.tailscaledPlist, old.tailscaled], [p.agentPlist, old.loop]] as const) writeFileSync(join(f, "..", `${l}.plist`), "<plist>old</plist>");
    // What reaches the disk, in order.
    const order: string[] = [];
    const [write, rm] = [fs.writeFileSync, fs.rmSync] as unknown as ((...a: unknown[]) => void)[];
    const w = spyOn(fs, "writeFileSync").mockImplementation(((...a: unknown[]) => (order.push(`write ${basename(String(a[0]))}`), write!(...a))) as never);
    const r = spyOn(fs, "rmSync").mockImplementation(((...a: unknown[]) => (order.push(`rm ${basename(String(a[0]))}`), rm!(...a))) as never);
    try {
      await retirePrevious({ sys, paths: p, say: () => {} }, OLD);
    } finally {
      w.mockRestore();
      r.mockRestore();
    }
    for (const [f, l] of [[p.guardPlist, GUARD_LABEL], [p.tailscaledPlist, TAILSCALED_LABEL], [p.agentPlist, AGENT_LABEL]] as const) expect(readFileSync(f, "utf8")).toBe(`<plist>${l}</plist>`);
    for (const [now, then] of [[GUARD_LABEL, old.guard], [TAILSCALED_LABEL, old.tailscaled], [AGENT_LABEL, old.loop]]) {
      expect(order.indexOf(`write ${now}.plist`)).toBeGreaterThan(-1);
      expect(order.indexOf(`write ${now}.plist`)).toBeLessThan(order.indexOf(`rm ${then}.plist`));
    }
  });
});
