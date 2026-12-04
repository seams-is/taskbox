// The updater (src/shell/update/) on real bundles and pkgs built with Apple's tools in temp folders: a release
// is checked and staged, the swap waits for work, the new version proves itself or is swapped back, a version
// that can't start is put back by its own first act, and anything root's needs an admin. The machine's own
// Taskbox.app, launchd and taskbox install are never touched: the app, "/" and the agent's folder are temp.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRelease, buildApp } from "../release/appkit.ts";
import { realRun } from "../src/shell/run.ts";
import { RELEASE_APP } from "../src/release.ts";
import { Agent } from "../src/shell/agent.ts";
import { lifecycle } from "../src/shell/lifecycle.ts";
import { fileBinding, parseBinding, readMachineBinding } from "../src/shell/setup/binding.ts";
import { pathsFor } from "../src/shell/store.ts";
import { copies, versionIn } from "../src/shell/update/app.ts";
import { firstAct, MAX_LAUNCHES, readMarker, writeMarker } from "../src/shell/update/marker.ts";
import { rescue, Updater } from "../src/shell/update/updater.ts";
import { FakeClock, FakeExecutor, FakeHost, installed, Net, testKey } from "./shell-kit.ts";
import { keyPair } from "./sshsig.ts";

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

function world() {
  const dir = mkdtempSync(join(tmpdir(), "taskbox-update-"));
  const root = join(dir, "root"); // stands in for "/": the CLI link the installed pkg placed
  mkdirSync(join(root, "usr", "local", "bin"), { recursive: true });
  symlinkSync("/Applications/Taskbox.app/Contents/Helpers/taskbox", join(root, "usr", "local", "bin", "taskbox"));
  const app = buildApp(join(dir, "installed"), "/bin/echo", "4.0.0");
  const key = keyPair({ app: RELEASE_APP });
  const paths = pathsFor(join(dir, "home"), join(dir, "home", "support"));
  const clock = new FakeClock();
  const key2 = testKey();
  const net = new Net();
  const log: string[] = [];
  let restarts = 0;
  let probe: string | undefined;
  let agent: Agent | undefined;
  // One start of the agent at version: what launchd does after each restart.
  const start = async (version: string) => {
    const u = new Updater({
      run: realRun, fetch: async () => new Response("", { status: 404 }), clock, app, store: join(paths.dir, "app"), marker: paths.marker, version, pinned: key.line, root,
      log: (l) => void log.push(l), notify: (l) => void log.push(`notice: ${l}`), restart: () => (restarts++, agent!.stop()), probe: async () => probe,
      model: () => agent!.model, fact: (f) => void agent!.fact(f),
    });
    agent = new Agent({
      paths, clock, self: { name: "box", uid: 501 }, version, key: key2, host: new FakeHost(), transport: net.transportFor("box"), executors: [new FakeExecutor()],
      lifecycle: lifecycle({ paths, unregister: async () => {}, log: (l) => void log.push(l), notify: (l) => void log.push(l), updater: u }), notify: (l) => void log.push(l), log: (l) => void log.push(l),
      vet: (c) => u.vet(c),
    });
    await u.init();
    await agent.start({ loop: false });
    u.afterStart();
    return { agent, u };
  };
  const release = (version: string) => appRelease(key, "/bin/echo", version, join(dir, `release-${version}`));
  return { dir, app, root, paths, key, log, start, release, restarts: () => restarts, setProbe: (p?: string) => void (probe = p), installedVersion: () => versionIn(realRun, join(app, "Contents")) };
}

describe("the updater", () => {
  test.serial("a checked release waits for work, swaps in one step, proves itself, and rolls back", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    const s = await u.stage(w.release("4.1.0"));
    expect(s).toEqual({ ok: true, version: "4.1.0" });
    // A running job holds the update back: invariant 5.
    expect(agent.local({ type: "submit", item: { id: "j1", kind: "linux", shape: "job", memoryGB: 1 } }, true).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }, true).ok).toBe(true);
    expect(agent.model.install.updating?.phase).toBe("waiting-for-work");
    expect(await w.installedVersion()).toBe("4.0.0");
    agent.fact({ type: "item-finished", id: "j1", result: "exit 0" });
    agent.fact({ type: "cleaned-up", id: "j1" });
    agent.fact({ type: "tick" });
    await until("the swap", async () => w.restarts() === 1);
    expect(await w.installedVersion()).toBe("4.1.0");
    expect(readMarker(w.paths.marker)).toMatchObject({ to: "4.1.0", from: "4.0.0" });
    // launchd starts the new version: it proves itself and keeps one copy to go back to.
    ({ agent, u } = await w.start("4.1.0"));
    await until("the proof", () => agent.model.install.state === "installed");
    expect(agent.model.install.version).toBe("4.1.0");
    await until("the marker gone", () => !existsSync(w.paths.marker));
    await until("the prune", async () => (await copies(realRun, join(w.paths.dir, "app"))).map((c) => c.version).join() === "4.0.0");
    // Rollback to the kept copy.
    expect(agent.local({ type: "update-now", version: "4.0.0", verified: false, rollback: true }, true).ok).toBe(true);
    await until("the swap back", async () => w.restarts() === 2);
    ({ agent, u } = await w.start("4.0.0"));
    await until("the rollback's proof", () => agent.model.install.state === "installed");
    expect(agent.model.install.version).toBe("4.0.0");
    expect(await w.installedVersion()).toBe("4.0.0");
  }, 60_000);

  test.serial("a new version that fails its proof is swapped back and marked bad", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    expect((await u.stage(w.release("4.1.0"))).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }, true).ok).toBe(true);
    await until("the swap", async () => w.restarts() === 1);
    // No kept copy looks like an app to macOS, or SMAppService could start the agent from it.
    const kept = join(w.paths.dir, "app");
    for (const n of readdirSync(kept)) expect([n, existsSync(join(kept, n, "Contents"))]).toEqual([n, false]);
    w.setProbe("Tart: it doesn't run");
    ({ agent, u } = await w.start("4.1.0"));
    await until("the swap back", async () => w.restarts() === 2);
    expect(await w.installedVersion()).toBe("4.0.0");
    w.setProbe(undefined);
    ({ agent, u } = await w.start("4.0.0"));
    await until("back on 4.0.0", () => agent.model.install.state === "installed");
    expect(agent.model.install.version).toBe("4.0.0");
    expect(agent.model.install.bad).toContain("4.1.0");
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: true }, true).ok).toBe(false);
  }, 60_000);

  test.serial("a power cut after the swap, and a new version that can't start: its own first act puts the old one back", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    expect((await u.stage(w.release("4.1.0"))).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }, true).ok).toBe(true);
    await until("the swap", async () => w.restarts() === 1);
    // The new version starts and dies before it reads its state, again and again.
    const store = join(w.paths.dir, "app");
    const now = readMarker(w.paths.marker)!.since + 1000;
    for (let i = 0; i < MAX_LAUNCHES; i++) expect(await rescue({ run: realRun, app: w.app, store, marker: w.paths.marker, version: "4.1.0", now })).toBe("go");
    expect(await rescue({ run: realRun, app: w.app, store, marker: w.paths.marker, version: "4.1.0", now })).toBe("restart");
    expect(await w.installedVersion()).toBe("4.0.0");
    // The old version starts with the engine still at "replacing", and finishes the swap back.
    ({ agent, u } = await w.start("4.0.0"));
    await until("back on 4.0.0", () => agent.model.install.state === "installed");
    expect(agent.model.install.bad).toContain("4.1.0");
    expect(await w.installedVersion()).toBe("4.0.0");
    await until("the marker gone", () => !existsSync(w.paths.marker));
  }, 60_000);

  test.serial("a release that changes root's parts waits for an admin; one signed by another key is refused", async () => {
    const w = world();
    const { agent, u } = await w.start("4.0.0");
    installed(agent);
    const rel = w.release("4.1.0");
    // The installed pkg placed the link elsewhere: the new one would change it, and that is root's.
    const { rmSync } = await import("node:fs");
    rmSync(join(w.root, "usr", "local", "bin", "taskbox"));
    const s = await u.stage(rel);
    expect(s.ok).toBe(false);
    expect(s.ok ? "" : s.why).toContain("/usr/local/bin/taskbox");
    expect(u.failing()).toEqual(["admin"]);
    const r = agent.local({ type: "update-now", version: "4.1.0", verified: true }, true);
    expect(r.ok ? "" : r.why).toContain("an admin must approve");
    // Another key.
    const other = appRelease(keyPair({ app: RELEASE_APP }), "/bin/echo", "4.2.0", join(w.dir, "other"));
    const o = await u.stage(other);
    expect(o.ok ? "" : o.why).toContain("isn't signed by taskbox's release key");
    expect(agent.local({ type: "update-now", version: "4.2.0", verified: true }, true).ok).toBe(false);
  }, 60_000);
});

describe("the marker and the account record", () => {
  test("each start of the new version is counted, and the fourth goes back", () => {
    const p = join(mkdtempSync(join(tmpdir(), "taskbox-marker-")), "updating.json");
    expect(firstAct(p, "4.1.0", 0).go).toBe(true);
    writeMarker(p, { to: "4.1.0", from: "4.0.0", since: 0 });
    expect(firstAct(p, "4.0.0", 1).go).toBe(true);
    for (let i = 1; i <= MAX_LAUNCHES; i++) expect(firstAct(p, "4.1.0", 1)).toMatchObject({ go: true, marker: { launches: i } });
    expect(firstAct(p, "4.1.0", 1).go).toBe(false);
    writeMarker(p, { to: "4.1.0", from: "4.0.0", since: 0 });
    expect(firstAct(p, "4.1.0", 11 * 60_000).go).toBe(false);
  });

  test("the machine-wide record is believed only when no one but its owner can write it", () => {
    const d = mkdtempSync(join(tmpdir(), "taskbox-binding-"));
    const f = join(d, "binding.json");
    const me = process.getuid!();
    writeFileSync(f, '{"uid":501,"guid":"11111111-2222-3333-4444-555555555555","name":"ue"}\n', { mode: 0o644 });
    const { chmodSync } = require("node:fs") as typeof import("node:fs");
    chmodSync(d, 0o755);
    expect(readMachineBinding(f, me)).toEqual({ uid: 501, guid: "11111111-2222-3333-4444-555555555555", name: "ue" });
    expect(readMachineBinding(f, me + 1)).toBeUndefined(); // not root's (here: not this test's)
    chmodSync(f, 0o666);
    expect(readMachineBinding(f, me)).toBeUndefined();
    expect(parseBinding('{"uid":0,"guid":"x","name":"root"}')).toBeUndefined();
    // With the pkg's record there, setup never writes a stand-in.
    chmodSync(f, 0o644);
    const b = fileBinding(join(d, "user.json"), f, me);
    expect(b.machine()).toBe(true);
    b.write({ uid: 502, guid: "AAAAAAAA-2222-3333-4444-555555555555", name: "other" });
    expect(existsSync(join(d, "user.json"))).toBe(false);
  });

  test("the postinstall parses", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    expect(spawnSync("/bin/sh", ["-n", join(import.meta.dir, "..", "src/shell/setup/postinstall")]).status).toBe(0);
  });

  // Its Softnet step, run on its own with chown and chmod as recording stand-ins.
  test("the postinstall never makes a linked file root's and setuid: a symlink or hard link where softnet goes is refused", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const { linkSync, readFileSync } = require("node:fs") as typeof import("node:fs");
    const text = readFileSync(join(import.meta.dir, "..", "src/shell/setup/postinstall"), "utf8");
    const step = text.slice(text.indexOf("fi\n", text.indexOf("gave Taskbox.app")) + 3, text.indexOf("# Open the app"));
    const run = (plant: (sn: string) => void) => {
      const d = mkdtempSync(join(tmpdir(), "postinstall-"));
      mkdirSync(join(d, "softnet"));
      writeFileSync(join(d, "elsewhere"), "someone else's");
      plant(join(d, "softnet"));
      const log = join(d, "calls.log");
      for (const n of ["chown", "chmod"]) writeFileSync(join(d, n), `#!/bin/sh\necho "${n} $*" >> "${log}"\n`, { mode: 0o755 });
      const body = step.replaceAll("/usr/sbin/chown", join(d, "chown")).replaceAll("/bin/chmod", join(d, "chmod"));
      const r = spawnSync("/bin/sh", ["-c", `DIR='${d}' uid=501\nsay() { echo "$*"; }\n${body}`], { encoding: "utf8" });
      const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
      return { out: r.stdout, onSoftnet: calls.split("\n").filter((l) => l.endsWith("/softnet/softnet")), calls };
    };
    const real = run((sn) => writeFileSync(join(sn, "softnet"), "softnet"));
    expect(real.onSoftnet).toEqual([expect.stringMatching(/^chown -h root:wheel /), expect.stringMatching(/^chmod -h 4755 /)]);
    for (const plant of [(sn: string) => symlinkSync(join(sn, "..", "elsewhere"), join(sn, "softnet")), (sn: string) => linkSync(join(sn, "..", "elsewhere"), join(sn, "softnet"))]) {
      const r = run(plant);
      expect(r.onSoftnet).toEqual([]);
      expect(r.out).toContain("is a link, not the file taskbox installed");
      expect(r.calls).toMatch(/^chown -h root:wheel .*\/softnet$/m); // the folder taken back while it's checked
    }
  });
});

describe("setup's Tools step", () => {
  test.serial("Tart is downloaded once, checked by hash, kept by version, and run by its full path", async () => {
    const { ensureTart, tartPath } = await import("../src/shell/setup/tart.ts");
    const { createHash } = await import("node:crypto");
    const { readFileSync, chmodSync } = await import("node:fs");
    const src = mkdtempSync(join(tmpdir(), "taskbox-tart-src-"));
    mkdirSync(join(src, "tart.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(src, "tart.app", "Contents", "MacOS", "tart"), "#!/bin/sh\necho 9.9.9\n");
    chmodSync(join(src, "tart.app", "Contents", "MacOS", "tart"), 0o755);
    const tgz = join(src, "tart.tar.gz");
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync("/usr/bin/tar", ["-czf", tgz, "-C", src, "tart.app"]).status).toBe(0);
    const bytes = new Uint8Array(readFileSync(tgz));
    const pin = { version: "9.9.9", url: "https://example.invalid/tart.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex") };
    let fetched = 0;
    const fetch = async () => (fetched++, new Response(bytes, { status: 200 }));
    const support = mkdtempSync(join(tmpdir(), "taskbox-support-"));
    const r = await ensureTart({ run: realRun, fetch, support, pin });
    expect(r).toEqual({ ok: true, path: tartPath(support, pin), fetched: true });
    expect(await ensureTart({ run: realRun, fetch, support, pin })).toMatchObject({ ok: true, fetched: false });
    expect(fetched).toBe(1);
    const bad = await ensureTart({ run: realRun, fetch, support: mkdtempSync(join(tmpdir(), "taskbox-support-")), pin: { ...pin, sha256: "0".repeat(64) } });
    expect(bad.ok ? "" : bad.why).toContain("isn't the one taskbox pins");
  }, 30_000);
});
