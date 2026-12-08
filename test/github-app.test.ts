// The GitHub App setup makes: its name and manifest, the page that hands the manifest to GitHub, GitHub's
// answers checked, and the listener on 127.0.0.1.
import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectGithub } from "../src/shell/setup/github.ts";
import { appJwt, appName, conversionProblem, hookProblem, installationProblem, installationsOf, manifestFor, publicProblem, startPage } from "../src/shell/setup/github-app.ts";
import { type ListenEvent, serveOnce, setupProblem } from "../src/shell/setup/listen.ts";
import { FakeClock } from "./shell-kit.ts";

const newKey = () => generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const PEMS = [newKey().privateKey];
const RUNNER_RIGHTS = { organization_self_hosted_runners: "write", contents: "read", metadata: "read" };
const SOURCE_RIGHTS = { actions: "read", metadata: "read" };
const T64 = "a".repeat(64);
const SINCE = 1_800_000_000_000;

describe("the manifests and the page", () => {
  test("each App's name carries the org, the box, its role and 4 hex, in 34 characters", () => {
    expect(appName("example-org", "taskbox-1", "runner", "1f2e")).toBe("example-org-taskbox-1-runners-1f2e");
    expect(appName("example-org", "taskbox-1", "source", "1f2e")).toBe("example-org-taskbox-1-jobs-1f2e");
    expect(appName("Example_Org", "a".repeat(40), "runner", "0000").length).toBe(34);
    expect(appName("Example_Org", "a".repeat(40), "runner", "0000").endsWith("-runners-0000")).toBe(true);
    expect(() => appName("o", "b", "runner", "xyz")).toThrow();
  });

  test.each([["runner", RUNNER_RIGHTS], ["source", SOURCE_RIGHTS]] as const)("the %s App's manifest, exactly", (role, rights) => {
    const m = { name: "n", url: "https://github.com/example-org", hook_attributes: { url: "https://github.com/example-org", active: false }, redirect_url: "http://127.0.0.1:50123/done", public: false, default_permissions: rights, default_events: [] };
    expect(JSON.stringify(manifestFor(role, "example-org", "n", 50123))).toBe(JSON.stringify(m));
  });

  test("the page posts to the org's new-App page with the state, and escapes what it carries", () => {
    const page = startPage("example-org", T64, manifestFor("source", "example-org", 'x"><script>', 1), "source");
    expect(page).toContain(`action="https://github.com/organizations/example-org/settings/apps/new?state=${T64}"`);
    expect(page).not.toContain('x"><script>');
  });

});

describe("GitHub's answers, checked", () => {
  // GitHub's own example answer, with this box's org, rights and time.
  const FIXTURE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/github/conversion.json"), "utf8"));
  const good = (role: "runner" | "source") => ({
    ...FIXTURE,
    id: 5150,
    slug: "example-org-box-jobs-1f2e",
    owner: { ...FIXTURE.owner, login: "Example-Org", type: "Organization" },
    permissions: role === "runner" ? RUNNER_RIGHTS : SOURCE_RIGHTS,
    events: [],
    pem: PEMS[0],
    created_at: new Date(SINCE).toISOString(),
  });
  const o = { org: "example-org", since: SINCE, other: 1234 };

  test("GitHub's example answer has no public field, so a real conversion isn't refused for it", () => {
    expect("public" in FIXTURE).toBe(false);
    expect(publicProblem(404)).toBeUndefined();
    for (const st of [500, 0, 200]) expect(publicProblem(st)).toBeDefined();
  });

  test("the App asked for is kept: its ID, slug and key, and never the secrets", () => {
    expect(conversionProblem(good("source"), { ...o, role: "source" })).toEqual({ id: 5150, slug: "example-org-box-jobs-1f2e", pem: PEMS[0]! });
    expect(conversionProblem(good("runner"), { ...o, role: "runner" })).toEqual({ id: 5150, slug: "example-org-box-jobs-1f2e", pem: PEMS[0]! });
  });

  test("anything else is refused, and names the App to delete", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ owner: { login: "someone-else", type: "Organization" } }, /belongs to someone-else/],
      [{ owner: { login: "example-org", type: "User" } }, /belongs to example-org/],
      [{ permissions: { actions: "read", metadata: "read", contents: "read" } }, /other rights/],
      [{ permissions: { actions: "write", metadata: "read" } }, /other rights/],
      [{ permissions: { actions: "read" } }, /other rights/],
      [{ events: ["workflow_job"] }, /subscribes to events/],
      [{ public: true }, /is public/],
      [{ created_at: new Date(SINCE - 120_000).toISOString() }, /wasn't made by this connect/],
      [{ id: 1234 }, /the box's other App/],
      [{ pem: "not a key" }, /no private key/],
      [{ pem: "x".repeat(30_000) }, /no private key/],
    ];
    for (const [change, why] of cases) {
      const r = conversionProblem({ ...good("source"), ...change }, { ...o, role: "source" });
      expect("why" in r && r.why).toMatch(why);
      expect("made" in r && r.made).toBe("example-org-box-jobs-1f2e");
    }
  });

  test("a webhook is refused unless it is absent, empty, or the manifest's inert address", () => {
    expect(hookProblem(404, {}, "example-org")).toBeUndefined();
    expect(hookProblem(200, { url: "" }, "example-org")).toBeUndefined();
    expect(hookProblem(200, { url: "https://github.com/example-org" }, "example-org")).toBeUndefined();
    expect(hookProblem(200, { url: "https://hooks.example.net/x" }, "example-org")).toBe("the App has a webhook");
    expect(hookProblem(500, {}, "example-org")).toBeDefined();
  });

  test("an installation: one, on the org, selected repositories, exactly its rights", () => {
    const one = (x: Record<string, unknown> = {}) => installationsOf([{ id: 9, account: { login: "example-org" }, target_type: "Organization", repository_selection: "selected", permissions: SOURCE_RIGHTS, ...x }])!;
    const src = { role: "source" as const, org: "example-org", slug: "the-app" };
    expect(installationProblem(one(), src)).toMatchObject({ id: 9 });
    expect(installationProblem([], src)).toMatchObject({ waiting: true, grew: false });
    expect(installationProblem(one({ repository_selection: "all" }), src)).toMatchObject({ grew: true, why: expect.stringMatching(/All repositories/) });
    expect(installationProblem(one({ account: { login: "other" } }), src)).toMatchObject({ grew: true });
    expect(installationProblem(one({ permissions: { actions: "write", metadata: "read" } }), src)).toMatchObject({ grew: true });
    expect(installationProblem(one({ permissions: { metadata: "read" } }), src)).toMatchObject({ grew: false, waiting: true });
    expect(installationProblem([...one(), ...one()], src)).toMatchObject({ grew: true });
  });

});

describe("the listener, a real Bun.serve", () => {
  const setup = (x: Record<string, unknown> = {}) => ({ role: "source" as const, org: "example-org", appName: "example-org-box-jobs-1f2e", state: T64, pageToken: "b".repeat(64), minutes: 60, watch: 4242, ...x });
  const get = (port: number, path: string, host = `127.0.0.1:${port}`) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { host } });

  test("a setup out of shape is refused before it listens", () => {
    expect(setupProblem(setup())).toBeUndefined();
    for (const x of [{ role: "admin" }, { state: "x" }, { minutes: 0 }, { minutes: 61 }, { org: "a/b" }, { appName: "A b" }, { watch: undefined }, { watch: 1 }]) expect(setupProblem(setup(x))).toBeDefined();
    expect(() => serveOnce(setup({ state: "short" }), () => {})).toThrow();
  });

  test("two answers at most; a wrong host, path, token, state or code is 404 and doesn't count", async () => {
    const events: ListenEvent[] = [];
    const s = serveOnce(setup(), (e) => events.push(e));
    try {
      expect(events[0]).toEqual({ port: s.port });
      expect((await get(s.port, `/start/${"b".repeat(64)}`, "localhost")).status).toBe(404);
      expect((await get(s.port, `/start/${"c".repeat(64)}`)).status).toBe(404);
      expect((await get(s.port, `/done?code=abc&state=${T64}`)).status).toBe(404);
      const page = await get(s.port, `/start/${"b".repeat(64)}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      expect(page.headers.get("content-security-policy")).toContain("form-action https://github.com");
      expect(await page.text()).toContain("&#34;actions&#34;");
      expect((await get(s.port, `/start/${"b".repeat(64)}`)).status).toBe(404);
      expect((await get(s.port, `/done?code=abc&state=${"d".repeat(64)}`)).status).toBe(404);
      expect((await get(s.port, `/done?code=a%20b&state=${T64}`)).status).toBe(404);
      expect((await get(s.port, `/done?code=the-code&state=${T64}`)).status).toBe(200);
      expect(events.at(-1)).toEqual({ code: "the-code", state: T64 });
      expect((await get(s.port, `/done?code=again&state=${T64}`).catch(() => ({ status: 0 }))).status).not.toBe(200);
    } finally {
      s.stop();
    }
  });

  test("it ends at its time, on the fake clock", async () => {
    const sys = new FakeClock();
    const events: ListenEvent[] = [];
    const s = serveOnce(setup({ minutes: 1 }), (e) => events.push(e), { clock: sys });
    await sys.advance(61_000);
    expect(events.at(-1)).toEqual({ timeout: true });
    s.stop();
  });

  test("it ends within a second of its parent's exit", async () => {
    const sys = new FakeClock();
    const events: ListenEvent[] = [];
    let alive = true;
    const s = serveOnce(setup(), (e) => events.push(e), { clock: sys, parentAlive: () => alive });
    await sys.advance(1500);
    expect(events.length).toBe(1);
    alive = false;
    await sys.advance(1000);
    expect(events.at(-1)).toEqual({ parent: true });
    s.stop();
  });
});

describe("the App's JWT", () => {
  test("is RS256 over GitHub's PKCS#1 key, issued by the App ID, short-lived", () => {
    const k = newKey();
    const jwt = appJwt(1234, k.privateKey, 1_800_000_000_000);
    const [h, b, s] = jwt.split(".");
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${b}`);
    expect(v.verify(k.publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    const body = JSON.parse(Buffer.from(b!, "base64url").toString());
    expect(body.iss).toBe("1234");
    expect(body.exp - body.iat).toBeLessThanOrEqual(600);
  });
});

describe("taskbox connect github", () => {
  test("the start page's token goes to the browser in a private file, never on open's command line", async () => {
    const support = mkdtempSync(join(tmpdir(), "connect-"));
    const opened: string[] = [];
    let got: (f: string) => void = () => {};
    const first = new Promise<string>((r) => (got = r));
    const sys = { now: () => SINCE, sleep: async () => {}, timeout: () => AbortSignal.timeout(1000), fetch: async () => new Response("", { status: 500 }) };
    const done = connectGithub({ sys, support, mac: "taskbox-1", say: () => {}, open: (u) => (opened.push(u), got(u)) }, "example-org");
    const file = await first;
    const url = /url=([^"]+)"/.exec(readFileSync(file, "utf8"))![1]!;
    const token = url.split("/start/")[1]!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(opened.join(" ")).not.toContain(token);
    // The page works, and GitHub's answer ends the wait.
    const page = await (await fetch(url)).text();
    const state = /state=([0-9a-f]{64})/.exec(page)![1]!;
    await fetch(`${new URL(url).origin}/done?code=abc&state=${state}`);
    expect(await done).toBe(false);
    rmSync(support, { recursive: true, force: true });
  });
});
