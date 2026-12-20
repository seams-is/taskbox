// GitHub jobs end to end against a fake GitHub: a local HTTP server stands in for api.github.com, checking the
// App's JWT and the installation token. The real agent and engine, the real VM executor and hub, on a fake Mac.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { progressText, status } from "../src/engine/index.ts";
import { Agent } from "../src/shell/agent.ts";
import { ensureRunners, GithubHub, keepWarm, LABEL, NO_SECRETS_LABEL, PROBE_EVERY_MS, runnerTarball, WARM_AGAIN_MS } from "../src/shell/hub.ts";
import { lifecycle } from "../src/shell/lifecycle.ts";
import { API, PERMISSIONS } from "../src/shell/setup/github-app.ts";
import { pathsFor } from "../src/shell/store.ts";
import { Guard } from "../src/shell/work/guard.ts";
import { HostWork } from "../src/shell/work/hostwork.ts";
import { GITHUB_MAX_MINUTES, jobHasSecrets, RUNNER_POLL_MS, VmExecutor } from "../src/shell/work/vm.ts";
import { Tart } from "../src/shell/work/tart.ts";
import { FakeClock, FakeHost, fakeStats, installed, memoryKey, Net, OFFERS, personDep, testKey } from "./shell-kit.ts";
import { FakeMac, HOST_CLIENT, SOFTNET, TART, UID } from "./work-fake.ts";
import { tmp } from "./tmpclean.ts";

const APP_ID = 4242;
const ORG = "acme";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = keys.privateKey.export({ type: "pkcs1", format: "pem" }) as string;

// api.github.com, for one App installed once on ORG.
class FakeGithub {
  calls: { method: string; path: string; body?: unknown }[] = [];
  refuseKey = false;
  nextRunner = 100;
  runners = new Set<number>();
  // The org's runner groups: only the Default one at first. A free plan can't make another.
  groups: { id: number; name: string; default: boolean; allows_public_repositories: boolean }[] = [{ id: 1, name: "Default", default: true, allows_public_repositories: false }];
  plan: "team" | "free" = "team";
  offline = false; // GitHub sees the runners offline
  server = Bun.serve({ port: 0, fetch: (r) => this.answer(r) });
  url = `http://127.0.0.1:${this.server.port}`;

  private jwtOk(auth: string | null): boolean {
    const [h, b, s] = (auth ?? "").replace(/^Bearer /, "").split(".");
    if (!h || !b || !s) return false;
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${b}`);
    return v.verify(keys.publicKey, Buffer.from(s, "base64url")) && JSON.parse(Buffer.from(b, "base64url").toString()).iss === String(APP_ID);
  }

  private async answer(r: Request): Promise<Response> {
    const path = new URL(r.url).pathname;
    const body = r.method === "POST" ? await r.json().catch(() => undefined) : undefined;
    this.calls.push({ method: r.method, path, ...(body ? { body } : {}) });
    const auth = r.headers.get("authorization");
    if (path === "/app/installations") {
      if (this.refuseKey || !this.jwtOk(auth)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json([{ id: 9, account: { login: ORG, type: "Organization" }, target_type: "Organization", repository_selection: "selected", permissions: PERMISSIONS }]);
    }
    if (path === "/app/installations/9/access_tokens") {
      if (!this.jwtOk(auth)) return Response.json({}, { status: 401 });
      return Response.json({ token: "ghs_installation", expires_at: new Date(Date.UTC(2030, 0, 1)).toISOString() }, { status: 201 });
    }
    if (auth !== "Bearer ghs_installation") return Response.json({}, { status: 401 });
    if (path === `/orgs/${ORG}/actions/runners/generate-jitconfig`) {
      const id = this.nextRunner++;
      this.runners.add(id);
      return Response.json({ runner: { id }, encoded_jit_config: `JIT-${id}` }, { status: 201 });
    }
    if (path === `/orgs/${ORG}/actions/runner-groups` && r.method === "GET") return Response.json({ runner_groups: this.groups });
    if (path === `/orgs/${ORG}/actions/runner-groups` && r.method === "POST") {
      const g = { id: 7, name: (body as { name: string }).name, default: false, allows_public_repositories: (body as { allows_public_repositories: boolean }).allows_public_repositories };
      if (this.plan === "free") return Response.json({ message: "Upgrade" }, { status: 403 });
      this.groups.push(g);
      return Response.json(g, { status: 201 });
    }
    const del = /^\/orgs\/acme\/actions\/runners\/(\d+)$/.exec(path);
    if (del && r.method === "DELETE") return new Response(null, { status: this.runners.delete(Number(del[1])) ? 204 : 404 });
    if (del && r.method === "GET") return this.runners.has(Number(del[1])) ? Response.json({ id: Number(del[1]), status: this.offline ? "offline" : "online", busy: true }) : Response.json({}, { status: 404 });
    return Response.json({}, { status: 404 });
  }
}

// Each test's own fake GitHub, all stopped once the file is done: tests run at once, so none stops another's.
const servers = new Set<FakeGithub>();
afterAll(() => {
  for (const g of servers) g.server.stop(true);
});

async function box(o: { noSecrets?: boolean } = {}) {
  const g = new FakeGithub();
  servers.add(g);
  const clock = new FakeClock();
  const mac = new FakeMac();
  const dir = tmp("ghjobs-");
  mkdirSync(join(dir, "github"), { recursive: true });
  writeFileSync(join(dir, "github", "app.json"), JSON.stringify({ org: ORG, appId: APP_ID, slug: "acme-box-runners-0a1b" }));
  writeFileSync(join(dir, "github", "app.pem"), PEM);
  mkdirSync(join(dir, "tools"), { recursive: true });
  for (const k of ["linux", "macos"] as const) writeFileSync(runnerTarball(dir, k), "tgz");
  const logs: string[] = [];
  const hub = new GithubHub({ sys: { now: () => clock.now(), sleep: (ms) => clock.sleep(ms), timeout: (ms) => clock.timeout(ms), fetch: (u, i) => fetch(u.replace(API, g.url), i), key: memoryKey() }, support: dir, log: (l) => logs.push(l) });
  const tart = new Tart(mac, { bin: TART, home: "/Users/builder", softnet: SOFTNET });
  const offers = { ...OFFERS, github: true, noSecrets: !!o.noSecrets };
  const vm = new VmExecutor({ procs: mac, guard: new Guard({ procs: mac, tart, uid: UID }), tart, host: new HostWork(mac, HOST_CLIENT), state: join(dir, "work"), noSecrets: () => offers.noSecrets }, hub);
  const paths = pathsFor(dir, join(dir, "state"));
  const host = new FakeHost();
  const agent = new Agent({
    paths, clock, self: { id: "machine_" + "0".repeat(32), name: "the-box", uid: 501 }, version: "4.0.0", key: testKey(), person: personDep(), host, transport: new Net().transportFor("the-box"), executors: [vm],
    lifecycle: lifecycle({ paths, unregister: async () => {}, log: (l) => logs.push(l), notify: () => {} }), notify: () => {}, log: (l) => logs.push(l), stats: fakeStats,
  });
  await agent.start({ loop: false });
  installed(agent, offers);
  const settle = async () => {
    for (let i = 0; i < 5; i++) await mac.advance(0), await clock.advance(0), await new Promise((r) => setTimeout(r, 5));
  };
  const warm = async () => {
    await hub.probe();
    for (const f of keepWarm(agent.model, hub)) agent.fact(f);
    await settle();
  };
  const runner = (vm: string) => mac.children.find((c) => c.o.argv.includes(vm) && c.o.argv.join(" ").includes("--jitconfig"));
  return { gh: g, clock, mac, hub, agent, dir, logs, warm, settle, runner };
}

describe("GitHub jobs against a fake GitHub", () => {
  test("a warm VM registers a one-job runner, takes a job, and its runner and VM go once it ends", async () => {
    const b = await box();
    await b.warm();
    const warms = Object.values(b.agent.model.warm);
    expect(warms.map((w) => w.kind).sort()).toEqual(["linux", "macos"]);
    const jits = b.gh.calls.filter((c) => c.path.endsWith("generate-jitconfig"));
    expect(jits.map((c) => (c.body as { labels: string[] }).labels)).toContainEqual(["self-hosted", "Linux", "ARM64", LABEL]);
    const linux = warms.find((w) => w.kind === "linux")!.vm;
    const r = b.runner(linux)!;
    expect(r.o.argv.join(" ")).not.toContain("JIT-");
    expect(String(r.o.stdin)).toMatch(/^JIT-\d+\n$/);
    // Keeping warm asks for nothing more while both wait.
    expect(keepWarm(b.agent.model, b.hub)).toEqual([]);

    r.line("2026-12-04 10:00:00Z: Running job: build");
    await b.settle();
    const id = `gh-${linux.replace(/^tb-/, "")}`;
    expect(b.agent.model.items[id]).toMatchObject({ state: "running", github: true, kind: "linux", from: b.agent.model.self.id });
    expect(b.agent.model.warm[linux]).toBeUndefined();
    expect(keepWarm(b.agent.model, b.hub).map((f) => (f as { kind: string }).kind)).toEqual(["linux"]);

    r.line("2026-12-04 10:05:00Z: Job build completed with result: Succeeded");
    r.exit({ code: 0 });
    await b.settle();
    expect(b.agent.model.items[id]).toMatchObject({ state: "done", reason: "passed" });
    const runnerId = Number(String(r.o.stdin).slice(4));
    expect(b.gh.calls).toContainEqual({ method: "DELETE", path: `/orgs/${ORG}/actions/runners/${runnerId}` });
    expect(b.gh.runners.has(runnerId)).toBe(false);
    expect(b.mac.vms.has(linux)).toBe(false);
  });

  test("a job's steps come from its runner's Worker log while it runs, and the last of them as it ends", async () => {
    const b = await box();
    await b.warm();
    const linux = Object.values(b.agent.model.warm).find((w) => w.kind === "linux")!.vm;
    const id = `gh-${linux.replace(/^tb-/, "")}`;
    const log = readFileSync(join(import.meta.dir, "fixtures", "github", "worker-2.338.2-cancelled.log"), "utf8");
    const at = log.lastIndexOf("\n", log.indexOf("Step result: Canceled")) + 1; // up to the third step's end
    b.mac.diag = log.slice(0, at); // the job is in its third step
    b.runner(linux)!.line("2026-12-09 11:20:48Z: Running job: steps");
    await b.settle();
    expect(b.agent.model.items[id]?.progress).toBeUndefined();
    await b.mac.advance(5_000); // the first read
    await b.settle();
    await b.mac.advance(2_000); // at most one report every 2 s
    await b.settle();
    const shown = () => b.agent.model.items[id]!.progress!.steps.map((s) => `${s.name}: ${s.state}`);
    expect(shown()).toEqual(["Passing step: done", "Grouped output: done", "Slow step: doing"]);
    const it = status(b.agent.model, b.clock.now()).items.find((i) => i.id === id)!;
    expect(progressText(it)).toBe("step 3, Slow step");
    b.mac.diag = log;
    b.runner(linux)!.line("2026-12-09 11:21:29Z: Job steps completed with result: Canceled");
    b.runner(linux)!.exit({ code: 0 });
    await b.settle();
    expect(b.agent.model.items[id]).toMatchObject({ state: "done", reason: "cancelled" });
    expect(shown()).toEqual(["Passing step: done", "Grouped output: done", "Slow step: stopped", "Skipped step: skipped", "Allowed to fail: skipped", "Failing last step: skipped"]);
    expect(b.mac.vms.has(linux)).toBe(false);
  });

  test("a box that takes no secrets registers under its own label and stops a job GitHub gave secrets", async () => {
    const b = await box({ noSecrets: true });
    await b.warm();
    const jits = b.gh.calls.filter((c) => c.path.endsWith("generate-jitconfig")).map((c) => (c.body as { labels: string[] }).labels);
    expect(jits.every((l) => l.includes(NO_SECRETS_LABEL) && !l.includes(LABEL))).toBe(true);
    const linux = Object.values(b.agent.model.warm).find((w) => w.kind === "linux")!.vm;
    b.mac.diag = `[2026-12-04 10:00:01Z INFO Worker] Job message:\n {\n  "variables": {\n    "system.github.token": { "value": "***", "isSecret": true },\n    "DEPLOY_KEY": { "value": "***", "isSecret": true }\n  }\n}\n[2026-12-04 10:00:02Z INFO Worker] next`;
    b.runner(linux)!.line("2026-12-04 10:00:00Z: Running job: deploy");
    await b.settle();
    const id = `gh-${linux.replace(/^tb-/, "")}`;
    expect(b.agent.model.items[id]).toBeUndefined();
    expect(b.mac.vms.has(linux)).toBe(false);
    expect(b.gh.runners.size).toBe(1); // the macOS warm VM's runner is the only one left
    expect(b.logs.join("\n")).toMatch(/gave this job secrets, and this Mac takes none/);
    // The guest sent the job message once, not the whole log over and over.
    expect(b.mac.messageReads).toBe(1);
  });

  test("on a box that takes no secrets, a job with only its own GITHUB_TOKEN runs", async () => {
    const b = await box({ noSecrets: true });
    await b.warm();
    const linux = Object.values(b.agent.model.warm).find((w) => w.kind === "linux")!.vm;
    b.mac.diag = `[x INFO Worker] Job message:\n {"variables": {"system.github.token": {"value": "***", "isSecret": true}, "CI": {"value": "true"}}}`;
    b.runner(linux)!.line("2026-12-04 10:00:00Z: Running job: test");
    await b.settle();
    expect(b.agent.model.items[`gh-${linux.replace(/^tb-/, "")}`]?.state).toBe("running");
  });

  test("a refused App key raises the github check, and it clears once GitHub takes the key again", async () => {
    const b = await box();
    b.gh.refuseKey = true;
    await b.warm();
    expect(b.hub.failing()).toEqual(["github"]);
    expect(Object.keys(b.agent.model.warm)).toEqual([]);
    expect(keepWarm(b.agent.model, b.hub)).toEqual([]); // not asked again every turn
    b.clock.t += WARM_AGAIN_MS;
    expect(keepWarm(b.agent.model, b.hub).length).toBe(2);
    expect(b.logs.join("\n")).toMatch(/GitHub refuses acme-box-runners-0a1b's key: reconnect GitHub/);
    b.gh.refuseKey = false;
    await b.hub.probe();
    expect(b.hub.failing()).toEqual(["github"]); // asked again only after 5 min
    b.clock.t += PROBE_EVERY_MS - WARM_AGAIN_MS;
    await b.hub.probe();
    expect(b.hub.failing()).toEqual([]);
  });

  test("GitHub turned off while a warm VM's image is still cloning: the clone is ended, and nothing is left", async () => {
    const b = await box();
    b.mac.holdClones = true;
    await b.warm();
    const clones = b.mac.children.filter((c) => c.o.argv[1] === "clone");
    expect(clones.length).toBe(2);
    expect(b.agent.local({ type: "set-offers", offers: { ...OFFERS, github: false } }).ok).toBe(true);
    await b.settle();
    expect(clones.every((c) => c.killed.length > 0)).toBe(true);
    expect(b.agent.model.warm).toEqual({});
    expect([...b.mac.vms.keys()].filter((v) => v.startsWith("tb-warm-"))).toEqual([]);
    expect(b.agent.view().self.word).toBe("Ready");
  });

  test("keeping warm asks for nothing while GitHub's connection isn't proved", async () => {
    const b = await box();
    expect(b.agent.fact({ type: "requirement", need: "github", state: "doing" }).ok).toBe(true);
    expect(keepWarm(b.agent.model, b.hub)).toEqual([]);
  });

  test("nothing warms until GitHub is connected and both runners are downloaded", async () => {
    const b = await box();
    const { rmSync } = await import("node:fs");
    rmSync(runnerTarball(b.dir, "macos"));
    expect(keepWarm(b.agent.model, b.hub)).toEqual([]);
  });
});

describe("GitHub runners: their group, their time, and GitHub's word", () => {
  // A warm Linux VM that has taken a job: its item, its runner's id, and the runner.
  async function took(o: Parameters<typeof box>[0] = {}) {
    const b = await box(o);
    await b.warm();
    const linux = Object.values(b.agent.model.warm).find((w) => w.kind === "linux")!.vm;
    const r = b.runner(linux)!;
    r.line("2026-12-04 10:00:00Z: Running job: build");
    await b.settle();
    const id = `gh-${linux.replace(/^tb-/, "")}`;
    expect(b.agent.model.items[id]?.state).toBe("running");
    return { ...b, id, linux, r, runnerId: Number(String(r.o.stdin).slice(4)) };
  }

  test("runners join taskbox's own group, made with public repositories turned off", async () => {
    const b = await box();
    await b.warm();
    const made = b.gh.calls.find((c) => c.method === "POST" && c.path.endsWith("/runner-groups"));
    expect(made?.body).toEqual({ name: "taskbox", visibility: "all", allows_public_repositories: false });
    const jits = b.gh.calls.filter((c) => c.path.endsWith("generate-jitconfig"));
    expect(jits.length).toBe(2);
    expect(jits.every((c) => (c.body as { runner_group_id: number }).runner_group_id === 7)).toBe(true);
  });

  test("a plan with only the Default group uses it, but never one that lets public repositories in", async () => {
    const ok = await box();
    ok.gh.plan = "free";
    await ok.warm();
    expect(ok.gh.calls.filter((c) => c.path.endsWith("generate-jitconfig")).every((c) => (c.body as { runner_group_id: number }).runner_group_id === 1)).toBe(true);

    const open = await box();
    open.gh.plan = "free";
    open.gh.groups[0]!.allows_public_repositories = true;
    await open.warm();
    expect(open.gh.calls.filter((c) => c.path.endsWith("generate-jitconfig"))).toEqual([]);
    expect(open.hub.failing()).toEqual(["github"]);
    expect(open.logs.join("\n")).toContain("lets public repositories use its runners, so taskbox registers none there: turn off Allow public repositories at https://github.com/organizations/acme/settings/actions/runner-groups/1");
  });

  test("GitHub ends the job: once GitHub has let its runner go, two reads in a row, the job fails and its VM goes", async () => {
    const b = await took();
    b.gh.offline = true;
    await b.mac.advance(RUNNER_POLL_MS);
    await b.settle();
    // One read could be a blip: the job still runs.
    expect(b.agent.model.items[b.id]?.state).toBe("running");
    b.gh.offline = false;
    await b.mac.advance(RUNNER_POLL_MS);
    await b.settle();
    b.gh.offline = true;
    await b.mac.advance(RUNNER_POLL_MS);
    await b.settle();
    expect(b.agent.model.items[b.id]?.state).toBe("running");
    await b.mac.advance(RUNNER_POLL_MS);
    await b.settle();
    expect(["ending", "failed"]).toContain(b.agent.model.items[b.id]!.state);
    expect(b.agent.model.items[b.id]!.ending?.reason ?? b.agent.model.items[b.id]!.reason).toBe("lost: runner");
  });

  test("a runner GitHub deleted (404) counts as gone too", async () => {
    const b = await took();
    b.gh.runners.delete(b.runnerId);
    for (let i = 0; i < 2; i++) await b.mac.advance(RUNNER_POLL_MS), await b.settle();
    expect(["ending", "failed"]).toContain(b.agent.model.items[b.id]!.state);
  });

  test("a GitHub job holds its VM 6 h at most: its lease is never renewed past that", async () => {
    const b = await took();
    const start = b.mac.now();
    for (let h = 0; h < 7; h++) await b.mac.advance(60 * 60_000), await b.settle();
    expect(b.agent.model.items[b.id]!.lease!).toBeLessThanOrEqual(start + GITHUB_MAX_MINUTES * 60_000);
  });
});

describe("the job message", () => {
  test("secrets other than the job's own token count; an unreadable message is unknown", () => {
    expect(jobHasSecrets('Job message:\n {"variables": {"github_token": {"value": "***", "isSecret": true}}}')).toBe(false);
    expect(jobHasSecrets('Job message:\n {"variables": {"NPM_TOKEN": {"value": "***", "isSecret": true}, "x": {"value": "a } b"}}}')).toBe(true);
    expect(jobHasSecrets("Running job: build")).toBeUndefined();
    expect(jobHasSecrets('Job message:\n {"variables": ')).toBeUndefined();
  });
});

describe("the pinned runners", () => {
  test("downloaded by hash into the tools folder, kept when already there, refused when the hash differs", async () => {
    const dir = tmp("runners-");
    const body = Buffer.from("runner-bytes");
    const sha = createHash("sha256").update(body).digest("hex");
    const pins = { linux: { version: "1.0.0", url: "https://example.invalid/l.tgz", sha256: sha }, macos: { version: "1.0.0", url: "https://example.invalid/m.tgz", sha256: sha } };
    let fetched = 0;
    const fetchOk = (async () => (fetched++, new Response(body))) as never;
    expect(await ensureRunners({ fetch: fetchOk, support: dir, pins })).toEqual({ ok: true });
    expect(readFileSync(runnerTarball(dir, "linux", pins.linux), "utf8")).toBe("runner-bytes");
    expect(await ensureRunners({ fetch: fetchOk, support: dir, pins })).toEqual({ ok: true });
    expect(fetched).toBe(2);
    const bad = { ...pins, macos: { ...pins.macos, version: "2.0.0", sha256: "0".repeat(64) } };
    const r = await ensureRunners({ fetch: fetchOk, support: dir, pins: bad });
    expect(r.ok).toBe(false);
    expect(existsSync(runnerTarball(dir, "macos", bad.macos))).toBe(false);
  });
});
