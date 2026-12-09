// The updater (src/shell/update/) on real bundles and pkgs built with Apple's tools in temp folders: a release
// is checked and staged, the swap waits for work, the new version proves itself or is swapped back, a version
// that can't start is put back by its own first act, and anything root's needs an admin. The machine's own
// Taskbox.app, launchd and taskbox install are never touched: the app, "/" and the agent's folder are temp.
import { BUG } from "../src/shell/report.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRelease, buildApp, type Pin, signRelease } from "../release/appkit.ts";
import { type Runner, realRun } from "../src/shell/run.ts";
import { NAMESPACE, RELEASE_APP, signerFingerprint, signerLines } from "../src/release.ts";
import { REVOKES } from "../src/release/revokes.ts";
import { CHANGE_WAIT_MS, shaOf } from "../src/release/signers.ts";
import { download, pkgName, rateLimited, RELEASES_REPO } from "../src/shell/update/release.ts";
import type { Fetch } from "../src/shell/fetch.ts";
import { SIGNATURE, STATEMENT } from "../src/release.ts";
import { localHandler as handler, updateHere } from "../src/shell/service.ts";
import { Agent } from "../src/shell/agent.ts";
import { main } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { lifecycle } from "../src/shell/lifecycle.ts";
import { fileBinding, parseBinding, readMachineBinding } from "../src/shell/setup/binding.ts";
import { pathsFor } from "../src/shell/store.ts";
import { copies, versionIn } from "../src/shell/update/app.ts";
import { firstAct, MAX_LAUNCHES, readMarker, writeMarker } from "../src/shell/update/marker.ts";
import { CHECK_EVERY_MS, CHECK_GAP_MS, checkOnSchedule, FIRST_CHECK_MS, rescue, TICK_MS, Updater } from "../src/shell/update/updater.ts";
import { hhmm } from "../src/shell/clock.ts";
import { FakeClock, FakeExecutor, FakeHost, installed, Net, testKey } from "./shell-kit.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

// What Apple's tools say of a Developer ID build, which a test can't make: the app as signed by app's team ("" ad
// hoc), the pkg by pkg's, and Gatekeeper's verdict. codesign still checks the seal for real.
interface Signing {
  app: string;
  pkg: string;
  gatekeeper: boolean;
}
const TEAM = "TEAM123456";
function signedAs(s: Signing): Runner {
  const ok = { code: 0, stdout: "", stderr: "", timedOut: false, tooBig: false };
  return async (argv, o) => {
    if (argv[0] === "/usr/bin/codesign" && argv.includes("-R")) {
      const req = argv[argv.indexOf("-R") + 1]!;
      const seal = await realRun(argv.filter((a) => a !== "-R" && a !== req), o);
      return seal.code === 0 && s.app && req.includes(`leaf[subject.OU] = "${s.app}"`) ? ok : { ...ok, code: 3, stderr: "test-requirement: code failed to satisfy specified code requirement(s)" };
    }
    if (argv[0] === "/usr/sbin/spctl") return s.gatekeeper && s.app ? ok : { ...ok, code: 3, stderr: `${argv.at(-1)}: rejected` };
    if (argv[0] === "/usr/sbin/pkgutil" && argv[1] === "--check-signature") return s.pkg ? { ...ok, stdout: `   Status: signed by a developer certificate issued by Apple for distribution\n   1. Developer ID Installer: Test (${s.pkg})\n` } : { ...ok, code: 1, stdout: "   Status: no signature\n" };
    return realRun(argv, o);
  };
}

function world(o: { team?: string } = {}) {
  const signing: Signing = { app: o.team ?? "", pkg: o.team ?? "", gatekeeper: true };
  const run = o.team ? signedAs(signing) : realRun;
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
  let fetch: Fetch = async () => new Response("", { status: 404 });
  // One start of the agent at version: what launchd does after each restart.
  const start = async (version: string) => {
    const u = new Updater({
      run, fetch: (u, i) => fetch(u, i), clock, app, store: join(paths.dir, "app"), marker: paths.marker, version, pinned: key.line, team: o.team ?? "", root,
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
  const release = (version: string, r: { pin?: Pin; revokes?: string[]; name?: string } = {}) => appRelease(key, "/bin/echo", version, join(dir, r.name ?? `release-${version}`), r);
  return { dir, app, root, paths, key, log, clock, start, release, signing, restarts: () => restarts, setFetch: (f: Fetch) => void (fetch = f), setProbe: (p?: string) => void (probe = p), installedVersion: () => versionIn(realRun, join(app, "Contents")) };
}

// GitHub's list of releases and their files, as the updater reads them: each release's files from its folder,
// or a stand-in byte when it has none. A pre-release is marked so unless said otherwise.
function github(releases: { version: string; folder?: string; prerelease?: boolean; draft?: boolean }[]): Fetch {
  const names = (v: string) => [STATEMENT, SIGNATURE, REVOKES, pkgName(v)];
  return async (url) => {
    if (url === `https://api.github.com/repos/${RELEASES_REPO}/releases?per_page=50`)
      return Response.json(releases.map((r) => ({ tag_name: `v${r.version}`, draft: r.draft ?? false, prerelease: r.prerelease ?? r.version.includes("-rc."), assets: names(r.version).map((name) => ({ name, browser_download_url: `https://github.com/${RELEASES_REPO}/releases/download/v${r.version}/${name}` })) })));
    const m = /\/releases\/download\/v([^/]+)\/([^/]+)$/.exec(url);
    const r = m && releases.find((x) => x.version === m[1]);
    if (!m || !r) return new Response("", { status: 404 });
    return new Response(r.folder ? readFileSync(join(r.folder, m[2]!)) : "x");
  };
}

describe("pre-releases on GitHub", () => {
  const newest = async (installed: string, releases: Parameters<typeof github>[0]) => {
    const got = await download({ fetch: github(releases), work: mkdtempSync(join(tmpdir(), "taskbox-dl-")), installed });
    return got.ok ? got.version : got.why;
  };
  test("a release candidate takes the next candidate, rc.10 after rc.9, and then the final release", async () => {
    const list = [{ version: "3.0.0-rc.10" }, { version: "4.0.0-rc.9" }, { version: "4.0.0-rc.10" }, { version: "4.0.0-rc.2" }, { version: "4.0.0-rc.11", draft: true }, { version: "4.0.0-rc.12", prerelease: false }];
    expect(await newest("4.0.0-rc.9", list)).toBe("4.0.0-rc.10");
    expect(await newest("4.0.0-rc.10", list)).toBe("v4.0.0-rc.10 is the newest");
    expect(await newest("4.0.0-rc.10", [...list, { version: "4.0.0" }])).toBe("4.0.0");
  });
  test("a final release never takes a candidate, even of a later version", async () => {
    expect(await newest("4.0.0", [{ version: "4.0.0" }, { version: "4.1.0-rc.1" }])).toBe("v4.0.0 is the newest");
    expect(await newest("4.0.0", [{ version: "4.0.0" }, { version: "4.1.0-rc.1" }, { version: "4.0.1" }])).toBe("4.0.1");
  });
});

describe("the updater", () => {
  test.serial("a checked release waits for work, swaps in one step, proves itself, and rolls back", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    const s = await u.stage(w.release("4.1.0"));
    expect(s).toEqual({ ok: true, version: "4.1.0" });
    // A running job holds the update back: invariant 5.
    expect(agent.local({ type: "submit", item: { id: "j1", kind: "linux", shape: "job", memoryGB: 1 } }).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }).ok).toBe(true);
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
    expect(agent.local({ type: "update-now", version: "4.0.0", verified: false, rollback: true }).ok).toBe(true);
    await until("the swap back", async () => w.restarts() === 2);
    ({ agent, u } = await w.start("4.0.0"));
    await until("the rollback's proof", () => agent.model.install.state === "installed");
    expect(agent.model.install.version).toBe("4.0.0");
    expect(await w.installedVersion()).toBe("4.0.0");
  }, 60_000);

  test.serial("an install over a running agent: it restarts on the new app only once no work runs, never cutting a job", async () => {
    const w = world();
    const { agent, u } = await w.start("4.0.0");
    installed(agent);
    buildApp(join(w.dir, "installed"), "/bin/echo", "4.1.0"); // the pkg puts 4.1.0 in the app's place
    const view = localHandler(agent, {} as never, fileBinding(join(w.dir, "binding.json"), join(w.dir, "none")), "4.0.0", u);
    const ask = async () => {
      let got: Record<string, unknown> = {};
      await view({ op: "view" }, (v) => void (got = v as Record<string, unknown>), () => {}, () => {});
      return got;
    };
    expect(agent.local({ type: "submit", item: { id: "j1", kind: "linux", shape: "job", memoryGB: 1 } }).ok).toBe(true);
    await u.replaced();
    expect(w.restarts()).toBe(0);
    expect(u.restartDue()).toBe("4.1.0");
    expect(await ask()).toMatchObject({ agent: "4.0.0", restartDue: "4.1.0" });
    // The CLI says when it restarts.
    const out: string[] = [];
    await main(["status"], { call: ask, stream: async () => {}, out: (l) => void out.push(l), tty: false, prompt: async () => "", sleep: async () => {}, version: "4.1.0" }, () => agent.now);
    expect(out[0]).toBe("taskbox's background process is still 4.0.0: it restarts on 4.1.0 when the running work ends.");
    // The job ends: the next turn restarts it, from the app here.
    agent.fact({ type: "item-finished", id: "j1", result: "exit 0" });
    agent.fact({ type: "cleaned-up", id: "j1" });
    await u.replaced();
    expect(w.restarts()).toBe(1);
    expect(w.log).toContainEqual("the app here is v4.1.0 now, installed over v4.0.0; restarting on it");
  }, 60_000);

  test.serial("partway through setup, an install of the pkg restarts it on the new app once no setup step is being done", async () => {
    const w = world();
    const { agent, u } = await w.start("4.0.0");
    expect(agent.fact({ type: "pkg-installed", version: "4.0.0", macos: 26 }).ok).toBe(true);
    expect(agent.model.install.state).toBe("setting-up");
    buildApp(join(w.dir, "installed"), "/bin/echo", "4.1.0");
    expect(agent.fact({ type: "setup-step", step: "tailscale", state: "doing" }).ok).toBe(true);
    await u.replaced();
    expect([w.restarts(), u.restartDue()]).toEqual([0, "4.1.0"]);
    expect(agent.fact({ type: "setup-step", step: "tailscale", state: "waiting-on-you" }).ok).toBe(true);
    await u.replaced();
    expect(w.restarts()).toBe(1);
  }, 60_000);

  test.serial("partway through setup, taskbox update installs a checked release itself, and setup carries on", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    expect(agent.fact({ type: "pkg-installed", version: "4.0.0", macos: 26 }).ok).toBe(true);
    expect(agent.local({ type: "set-offers", offers: { vm: false, host: true, github: false, noSecrets: false, ask: false } }).ok).toBe(true);
    const offers = agent.model.install.setup.offers.state;
    const h = handler(agent, {} as never, fileBinding(join(w.dir, "binding.json"), join(w.dir, "none")), "4.0.0", u);
    const ask = async (req: Record<string, unknown>) => {
      let got: Record<string, unknown> = {};
      await h(req, (v) => void (got = v as Record<string, unknown>), () => {}, () => {});
      return got;
    };
    const folder = w.release("4.1.0");
    const out: string[] = [];
    expect(await main(["update", "--from", folder], { call: ask, stream: async () => {}, out: (l) => void out.push(l), tty: false, prompt: async () => "", sleep: async () => {}, version: "4.0.0" }, () => agent.now)).toBe(0);
    expect(out.at(-1)).toBe("Updating to v4.1.0: the app is swapped and taskbox restarts on it once no setup step is running; setup carries on where it was.");
    await u.replaced();
    expect(w.restarts()).toBe(1);
    expect(await w.installedVersion()).toBe("4.1.0");
    expect(readMarker(w.paths.marker)).toMatchObject({ to: "4.1.0", from: "4.0.0" });
    ({ agent, u } = await w.start("4.1.0"));
    expect(agent.model.install.state).toBe("setting-up");
    expect(agent.model.install.version).toBe("4.1.0");
    expect(agent.model.install.setup.offers.state).toBe(offers);
    expect(existsSync(w.paths.marker)).toBe(false);
    // The hourly check finds nothing newer.
    w.setFetch(github([{ version: "4.1.0" }]));
    expect(await u.check()).toEqual({ ok: true, none: "v4.1.0 is the newest" });
  }, 60_000);

  test.serial("partway through setup, the hourly check installs the newest release; one that can't start is put back and not taken again", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    expect(agent.fact({ type: "pkg-installed", version: "4.0.0", macos: 26 }).ok).toBe(true);
    const gh = github([{ version: "4.0.0" }, { version: "4.1.0", folder: w.release("4.1.0") }]);
    let reads = 0;
    w.setFetch((url, i) => (url.includes("api.github.com") && reads++, gh(url, i)));
    // Asked twice at once (the hour's check and a paired Mac's): one download, one answer.
    expect(await Promise.all([u.check(), u.check()])).toEqual([{ ok: true, version: "4.1.0" }, { ok: true, version: "4.1.0" }]);
    expect(reads).toBe(1);
    await u.replaced();
    expect([w.restarts(), await w.installedVersion()]).toEqual([1, "4.1.0"]);
    // 4.1.0 dies before it reads its state, again and again: its first act puts 4.0.0 back.
    const store = join(w.paths.dir, "app");
    const now = readMarker(w.paths.marker)!.since + 1000;
    for (let i = 0; i < MAX_LAUNCHES; i++) expect(await rescue({ run: realRun, app: w.app, store, marker: w.paths.marker, version: "4.1.0", now })).toBe("go");
    expect(await rescue({ run: realRun, app: w.app, store, marker: w.paths.marker, version: "4.1.0", now })).toBe("restart");
    ({ agent, u } = await w.start("4.0.0"));
    expect(await w.installedVersion()).toBe("4.0.0");
    expect(w.log).toContainEqual(`notice: v4.1.0 couldn't start here, so taskbox is back on v4.0.0. This is ${BUG}.`);
    expect(await u.check()).toEqual({ ok: true, none: "v4.1.0 failed its check here before" });
    await u.replaced();
    expect(w.restarts()).toBe(1);
  }, 60_000);

  test.serial("updateHere says plainly when this taskbox doesn't update itself", async () => {
    const w = world();
    const { agent } = await w.start("4.0.0");
    expect(await updateHere(agent, undefined)).toEqual({ ok: false, why: "taskbox on box isn't running from its installed app, so it doesn't update itself. Install it from its pkg" });
  }, 60_000);

  test.serial("an agent never restarts for the app here when it didn't start from it, or the app is its own", async () => {
    // The app's own version; and a build run from elsewhere, another version than the app here from its start.
    for (const version of ["4.0.0", "9.9.9"]) {
      const w = world();
      const { agent, u } = await w.start(version);
      installed(agent);
      await u.replaced();
      expect([w.restarts(), u.restartDue()]).toEqual([0, undefined]);
    }
  }, 60_000);

  test.serial("a new version that fails its proof is swapped back and marked bad", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    expect((await u.stage(w.release("4.1.0"))).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }).ok).toBe(true);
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
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: true }).ok).toBe(false);
  }, 60_000);

  test.serial("a power cut after the swap, and a new version that can't start: its own first act puts the old one back", async () => {
    const w = world();
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    expect((await u.stage(w.release("4.1.0"))).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }).ok).toBe(true);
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
    const r = agent.local({ type: "update-now", version: "4.1.0", verified: true });
    expect(r.ok ? "" : r.why).toContain("an admin must approve");
    // Another key.
    const other = appRelease(keyPair({ app: RELEASE_APP }), "/bin/echo", "4.2.0", join(w.dir, "other"));
    const o = await u.stage(other);
    expect(o.ok ? "" : o.why).toContain("isn't signed by taskbox's release key");
    expect(agent.local({ type: "update-now", version: "4.2.0", verified: true }).ok).toBe(false);
  }, 60_000);

  test.serial("a release is taken only when its app and pkg are the pinned team's and Gatekeeper accepts the app", async () => {
    const w = world({ team: TEAM });
    const { agent, u } = await w.start("4.0.0");
    installed(agent);
    const rel = w.release("4.1.0");
    const why = async () => {
      const s = await u.stage(rel);
      return s.ok ? "" : s.why;
    };
    w.signing.pkg = "OTHER12345";
    expect(await why()).toBe(`${pkgName("4.1.0")} is signed by team OTHER12345, not by taskbox's team ${TEAM}, so nothing was installed. This is ${BUG}.`);
    w.signing.pkg = TEAM;
    // The team is pinned, never read from an app: another team's app, or an ad hoc one, is refused.
    for (const team of ["OTHER12345", ""]) {
      w.signing.app = team;
      expect(await why()).toContain(`isn't taskbox's: its signature isn't sound, or isn't taskbox's Developer ID (team ${TEAM})`);
    }
    w.signing.app = TEAM;
    w.signing.gatekeeper = false;
    expect(await why()).toContain("isn't taskbox's: Gatekeeper refuses it");
    w.signing.gatekeeper = true;
    expect(await u.stage(rel)).toEqual({ ok: true, version: "4.1.0" });
  }, 60_000);

  test.serial("a new version whose app is signed ad hoc fails its proof and is swapped back", async () => {
    const w = world({ team: TEAM });
    let { agent, u } = await w.start("4.0.0");
    installed(agent);
    expect((await u.stage(w.release("4.1.0"))).ok).toBe(true);
    expect(agent.local({ type: "update-now", version: "4.1.0", verified: false }).ok).toBe(true);
    await until("the swap", async () => w.restarts() === 1);
    w.signing.app = "";
    ({ agent, u } = await w.start("4.1.0"));
    await until("the swap back", async () => w.restarts() === 2);
    expect(w.log).toContain(`v4.1.0 failed its proof: the app isn't taskbox's: its signature isn't sound, or isn't taskbox's Developer ID (team ${TEAM})`);
    expect(await w.installedVersion()).toBe("4.0.0");
    w.signing.app = TEAM;
    ({ agent, u } = await w.start("4.0.0"));
    await until("back on 4.0.0", () => agent.model.install.state === "installed");
    expect(agent.model.install.bad).toContain("4.1.0");
  }, 60_000);

  test.serial("the revoke list is required, and the release keys change only by a change every pinned key signed that isn't revoked", async () => {
    const w = world();
    const { agent, u } = await w.start("4.0.0");
    installed(agent);
    const why = async (folder: string) => {
      const s = await u.stage(folder);
      return s.ok ? "" : s.why;
    };
    // A statement that names no revoke list, and a list that isn't the one named.
    const none = w.release("4.1.0", { name: "none" });
    const pkg = join(none, pkgName("4.1.0"));
    signRelease(w.key, "4.1.0", pkg, { assets: { [pkgName("4.1.0")]: new Bun.CryptoHasher("sha256").update(readFileSync(pkg)).digest("hex") } });
    expect(await why(none)).toBe(`4.1.0's statement names no revoke list, so nothing was installed. Download it again; if it stays, this is ${BUG}.`);
    const other = w.release("4.1.0", { name: "other" });
    writeFileSync(join(other, REVOKES), '{"transitions":[],"type":"revokes","v":1}\n ');
    expect(await why(other)).toStartWith("4.1.0's revoke list isn't the one its statement names");
    // The app pins another key: only with a change the pinned key signed.
    const key2 = keyPair({ app: RELEASE_APP });
    const signers = `${w.key.line}${key2.line}`;
    const transition = `${JSON.stringify({ v: 1, type: "signers", old: [signerFingerprint(w.key.line)], new: signerLines(signers), fromVersion: "4.1.0" })}\n`;
    const sign = (k: typeof key2) => sshsig(k, new TextEncoder().encode(transition), { namespace: NAMESPACE, flags: 0x05 });
    expect(await why(w.release("4.1.0", { name: "bare", pin: { signers: key2.line } }))).toContain("changes taskbox's release keys without a change signed by the keys this version pins");
    expect(await why(w.release("4.1.0", { name: "thief", pin: { signers, transition, sig: sign(key2) } }))).toContain("the change isn't signed by every key this version pins");
    expect(await why(w.release("4.1.0", { name: "revoked", pin: { signers, transition, sig: sign(w.key) }, revokes: [shaOf(transition)] }))).toContain("changes taskbox's release keys with a change that was revoked");
    expect(await why(w.release("4.1.0", { name: "mismatch", pin: { signers: key2.line, transition, sig: sign(w.key) } }))).toContain("pins release keys other than the ones its signed change names");
    // Signed and not revoked: taken 7 days after this Mac first saw it (test/security-updates.test.ts).
    const signed = w.release("4.1.0", { name: "signed", pin: { signers, transition, sig: sign(w.key) } });
    expect(await why(signed)).toContain("7 days to go here");
    w.clock.t += CHANGE_WAIT_MS;
    expect(await u.stage(signed)).toEqual({ ok: true, version: "4.1.0" });
  }, 120_000);
});

describe("when this Mac checks for a new release", () => {
  // A Mac partway through setup on v4.0.0, with nothing newer published; reads counts GitHub's list being asked.
  const checking = async () => {
    const w = world();
    const { agent, u } = await w.start("4.0.0");
    expect(agent.fact({ type: "pkg-installed", version: "4.0.0", macos: 26 }).ok).toBe(true);
    const gh = github([{ version: "4.0.0" }]);
    let reads = 0;
    let answer: (() => Response) | undefined;
    w.setFetch(async (url, i) => (url.includes("api.github.com") && reads++, answer ? answer() : gh(url, i)));
    const stop = checkOnSchedule(u, w.clock, (l) => void w.log.push(l));
    return { w, u, stop, reads: () => reads, answer: (f?: () => Response) => void (answer = f) };
  };

  test.serial("soon after the agent starts, then each hour", async () => {
    const c = await checking();
    await c.w.clock.advance(FIRST_CHECK_MS - TICK_MS);
    expect(c.reads()).toBe(0);
    await c.w.clock.advance(TICK_MS);
    expect(c.reads()).toBe(1);
    await c.w.clock.advance(CHECK_EVERY_MS - TICK_MS);
    expect(c.reads()).toBe(1);
    await c.w.clock.advance(TICK_MS);
    expect(c.reads()).toBe(2);
    c.stop();
  }, 60_000);

  test.serial("soon after the Mac wakes; a person's taskbox update asks at once, and the schedule never checks within a few minutes of it", async () => {
    const c = await checking();
    await c.w.clock.advance(FIRST_CHECK_MS);
    expect(c.reads()).toBe(1);
    // Asleep 8 hours: the first tick after waking sees the gap, and the tick after checks, with the network back.
    c.w.clock.sleepFor(8 * 60 * 60_000);
    await c.w.clock.advance(TICK_MS);
    expect(c.reads()).toBe(1);
    await c.w.clock.advance(TICK_MS);
    expect(c.reads()).toBe(2);
    // A person asks a minute before the hour's check: GitHub is asked at once, and the hour's check waits out the gap.
    await c.w.clock.advance(CHECK_EVERY_MS - TICK_MS);
    await c.u.check();
    expect(c.reads()).toBe(3);
    await c.w.clock.advance(TICK_MS);
    expect(c.reads()).toBe(3);
    await c.w.clock.advance(CHECK_GAP_MS - TICK_MS);
    expect(c.reads()).toBe(4);
    // The hour then runs from that check.
    await c.w.clock.advance(CHECK_EVERY_MS - TICK_MS);
    expect(c.reads()).toBe(4);
    await c.w.clock.advance(TICK_MS);
    expect(c.reads()).toBe(5);
    c.stop();
  }, 60_000);

  test.serial("GitHub's rate limit is kept: no check until the time it gives, with a clear log line", async () => {
    const c = await checking();
    const reset = c.w.clock.now() + FIRST_CHECK_MS + 30 * 60_000;
    c.answer(() => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(reset / 1000)) } }));
    await c.w.clock.advance(FIRST_CHECK_MS);
    expect(c.reads()).toBe(1);
    const why = `GitHub is limiting requests from this network, so taskbox checks for a new release again after ${hhmm(Math.ceil(reset / 1000) * 1000)}`;
    expect(c.w.log).toContainEqual(`update check: ${why}`);
    // Not a wake, not an hour, not a person makes it ask before then.
    expect(await c.u.check()).toEqual({ ok: false, why });
    c.w.clock.sleepFor(10 * 60_000);
    await c.w.clock.advance(5 * TICK_MS);
    expect(c.reads()).toBe(1);
    c.answer();
    await c.w.clock.advance(30 * 60_000);
    expect(c.reads()).toBe(2);
    c.stop();
  }, 60_000);

  test("GitHub's answers that limit requests", () => {
    const at = (status: number, headers: Record<string, string>) => rateLimited(new Response("", { status, headers }), 1_000_000);
    expect(at(200, {})).toBeUndefined();
    expect(at(403, {})).toBeUndefined(); // refused for another reason
    expect(at(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "2000" })).toBe(2_000_000);
    expect(at(403, { "x-ratelimit-remaining": "0" })).toBe(1_000_000 + 60 * 60_000);
    expect(at(429, { "retry-after": "90" })).toBe(1_090_000);
    expect(at(429, {})).toBe(1_060_000);
  });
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
    const step = text.slice(text.indexOf("fi\n", text.indexOf("gave Taskbox.app")) + 3, text.indexOf("# Over a taskbox already running"));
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

  // Its restart step, run on its own with launchctl, pkill, pgrep and sleep as recording stand-ins: never the real ones.
  test("the postinstall quits the old app and never restarts the background process, so no running work is cut", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const text = readFileSync(join(import.meta.dir, "..", "src/shell/setup/postinstall"), "utf8");
    expect(text).not.toMatch(/kickstart|launchctl (kill|bootout|stop)/);
    const step = text.slice(text.indexOf("# Over a taskbox already running"), text.indexOf("# Open the app"));
    const run = (o: { volume?: string; app: boolean }) => {
      const d = mkdtempSync(join(tmpdir(), "postinstall-"));
      const log = join(d, "calls.log");
      const stub = (n: string, body: string) => writeFileSync(join(d, n), `#!/bin/sh\necho "${n} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
      stub("pkill", `exit ${o.app ? 0 : 1}`);
      stub("pgrep", "exit 1");
      stub("sleep", "");
      const body = step.replaceAll("/usr/bin/pkill", join(d, "pkill")).replaceAll("/usr/bin/pgrep", join(d, "pgrep")).replaceAll("/bin/sleep", join(d, "sleep"));
      for (const real of ["/usr/bin/pkill", "/usr/bin/pgrep", "/bin/sleep", "launchctl"]) expect(body).not.toContain(real);
      const r = spawnSync("/bin/sh", ["-c", `VOLUME='${o.volume ?? ""}' uid=501\nsay() { echo "$*"; }\n${body}`], { encoding: "utf8" });
      return { out: r.stdout, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
    };
    const over = run({ app: true });
    expect(over.calls).toEqual(["pkill -U 501 -x Taskbox", "pgrep -U 501 -x Taskbox"]);
    expect(over.out).toContain("taskbox restarts on the new version once no work runs");
    expect(run({ app: false })).toEqual({ out: "", calls: ["pkill -U 501 -x Taskbox"] });
    // Onto another volume: that Mac's processes aren't this one's.
    expect(run({ volume: "/Volumes/Other", app: true }).calls).toEqual([]);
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
