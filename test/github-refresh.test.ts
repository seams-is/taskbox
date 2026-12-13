// GitHub's installation, read again: no webhook tells Workshop when the person changes the App's installation on
// GitHub (its repositories, uninstalled, suspended), so Workshop reads it each time the need is judged and when the
// person looks. What's shown is always the last read, with when; a failed read is an error, never the old answer.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Io, main } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding, GITHUB_BLIPS, resumeNeeds } from "../src/shell/setup.ts";
import type { SetupHost } from "../src/shell/host.ts";
import { githubConnector, proveGithub } from "../src/shell/setup/github.ts";
import { CONNECT_WAIT_MS, warmUnwanted } from "../src/engine/index.ts";
import { ACCOUNT, FakeClock, installed, mac, memoryKey, settle } from "./shell-kit.ts";
import { say } from "../src/copy/copy.ts";
import { installationProblem } from "../src/shell/setup/github-app.ts";
import { tmp } from "./tmpclean.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
const RIGHTS = { organization_self_hosted_runners: "write", metadata: "read" };
const SETTINGS = "https://github.com/organizations/an-org/settings/installations/9";

// GitHub as the App sees it, changed by the test as the person would change it on github.com.
class FakeGithub {
  selection = "selected";
  installed = true;
  suspended = false;
  repos = 2;
  reachable = true;
  publicGroup = false; // the Workshop runner group lets public repositories in
  reads = 0;
  gate?: Promise<void>; // GitHub slow to answer, until the test lets it
  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    await this.gate;
    if (!this.reachable) throw new TypeError("offline");
    const path = new URL(url).pathname;
    if (path === "/app/installations") {
      this.reads++;
      return Response.json(this.installed ? [{ id: 9, account: { login: "an-org", type: "Organization" }, target_type: "Organization", repository_selection: this.selection, permissions: RIGHTS, suspended_at: this.suspended ? "2026-12-08T10:00:00Z" : null }] : []);
    }
    if (path === "/app/installations/9/access_tokens" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ permissions: { metadata: "read", organization_self_hosted_runners: "write" } });
      return Response.json({ token: "ghs_test", expires_at: "2026-12-08T11:00:00Z" }, { status: 201 });
    }
    if (path === "/installation/repositories") return Response.json({ total_count: this.repos, repositories: [] });
    if (path === "/orgs/an-org/actions/runner-groups") return Response.json({ runner_groups: [{ id: 3, name: "workshop", default: false, allows_public_repositories: this.publicGroup }] });
    return new Response("", { status: 404 });
  };
}

function connected(): string {
  const support = tmp("gh-refresh-");
  mkdirSync(join(support, "github"), { mode: 0o700 });
  writeFileSync(join(support, "github", "app.pem"), PEM, { mode: 0o600 });
  writeFileSync(join(support, "github", "app.json"), JSON.stringify({ org: "an-org", appId: 7, slug: "the-app" }));
  return support;
}

// A Mac set up to offer GitHub jobs, whose GitHub need is read through proveGithub from the fake GitHub. connect:
// it connects GitHub with the agent's own connector, the browser being a list of what it opened; tty: a person at
// the command line, who answers its question with answer.
async function box(o: { connect?: boolean; tty?: boolean; answer?: string } = {}) {
  const clock = new FakeClock();
  const gh = new FakeGithub();
  const support = connected();
  const sys = { now: () => clock.now(), sleep: async () => {}, timeout: () => new AbortController().signal, fetch: gh.fetch, key: memoryKey() };
  const opened: string[] = [];
  const a = mac("box", { clock, ...(o.connect ? { connect: githubConnector({ sys, support, clock, open: (u) => void opened.push(u) }) } : {}) });
  await a.agent.start({ loop: false });
  installed(a.agent, { vm: false, host: false, github: true, noSecrets: false, ask: false });
  a.agent.fact({ type: "requirement", need: "github", state: "pending" });
  const h: SetupHost = {
    macos: async () => 26,
    account: async () => ({ ...ACCOUNT }),
    accountGone: async () => false,
    accounts: async () => [{ uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" }],
    openUsers: async () => {},
    checks: async () => ({ failed: [], shown: [] }),
    tailscale: async () => "up",
    tools: async () => ({ state: "done", detail: "Tart ready" }),
    github: async () => {
      const r = await proveGithub(sys, support);
      return { state: r.state, detail: r.detail, ...(r.blip ? { blip: true as const } : {}) };
    },
  };
  const dir = tmp("gh-bind-");
  const handle = localHandler(a.agent, h, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
  const out: string[] = [];
  const io: Io = {
    call: (req) => new Promise((res) => void handle(req, (v) => res(v as Record<string, unknown>), () => {}, () => {})),
    // The watch op, as the socket streams it: each change a line, until the CLI says it has seen enough.
    stream: (req, onLine) =>
      new Promise<void>((res) => {
        let over = false;
        let stop: (() => void) | void;
        void handle(req, (v) => {
          if (!over && onLine(v as Record<string, unknown>) === false) (over = true), stop?.(), res();
        }, () => void (over || ((over = true), res())), () => {}).then((u) => ((stop = u), over && u?.()));
      }),
    out: (l) => void out.push(l),
    tty: o.tty ?? false,
    prompt: async () => o.answer ?? "",
    sleep: async () => {},
  };
  const need = () => a.agent.model.settings.needs.github;
  const row = () => a.agent.view().offered.find((o) => o.type === "github")!;
  return { a, h, gh, clock, out, need, row, opened, support, go: (...argv: string[]) => main(argv, io, () => clock.now()) };
}

// Until what the agent does in the background has happened, in real milliseconds (the fake GitHub answers at once).
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(done()).toBe(true);
}

describe("GitHub's runner group and the App's rights, read with the installation", () => {
  test("a runner group that lets public repositories in waits on the person, with the page that turns it off", async () => {
    const x = await box();
    x.gh.publicGroup = true;
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    expect(x.need()).toMatchObject({ state: "waiting-on-you", detail: say("github.group-public", { group: "workshop", org: "an-org", url: "https://github.com/organizations/an-org/settings/actions/runner-groups/3" }) });
    x.gh.publicGroup = false;
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 15_000);
    expect(x.need().state).toBe("done");
  });

  test("an App made with Contents read by an earlier Workshop is replaced: connect makes a new one, and says where to delete the old", () => {
    const list = [{ id: 9, account: "an-org", accountType: "Organization", selection: "selected", permissions: { ...RIGHTS, contents: "read" }, suspended: false }];
    const p = installationProblem(list, { org: "an-org", slug: "the-app" });
    expect(p).toMatchObject({ remake: true, why: say("github.old-rights", { slug: "the-app", org: "an-org", url: "https://github.com/organizations/an-org/settings/apps/the-app/advanced" }) });
  });
});

describe("GitHub's installation, read again", () => {
  test("the stuck case: installed on All repositories, then changed to selected on GitHub: workshop status reads it again and shows Active", async () => {
    const x = await box();
    x.gh.selection = "all";
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    expect(x.need().state).toBe("waiting-on-you");
    // What to change and where: the installation's own settings page.
    expect(x.row().detail).toBe(`the-app: it can reach All repositories. Choose Only select repositories at ${SETTINGS}`);
    // The person changes it on GitHub and looks: no restart, no wait for a turn. status answers at once with the
    // last read and its time, while GitHub (slow here) is read again; what it says shows once it lands.
    x.gh.selection = "selected";
    let open = () => {};
    x.gh.gate = new Promise((r) => (open = r));
    const at = new Date(x.clock.now()).toTimeString().slice(0, 5);
    expect(await x.go("status")).toBe(0);
    expect(x.out.find((l) => l.includes("GitHub jobs"))).toBe(`  GitHub jobs: Waiting for setup, the-app: it can reach All repositories. Choose Only select repositories at ${SETTINGS}, checked ${at}  [workshop connect github]`);
    open();
    await settle();
    expect(x.need().state).toBe("done");
    expect(await x.go("status")).toBe(0);
    expect(x.out.filter((l) => l.includes("GitHub jobs")).at(-1)).toBe(`  GitHub jobs: Active, the-app on an-org, 2 repositories, checked ${at}`);
  });

  test("changed to selected: Active on the agent's own turn, without a restart", async () => {
    const x = await box();
    x.gh.selection = "all";
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    x.gh.selection = "selected";
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 15_000);
    expect(x.row()).toMatchObject({ state: "active", detail: "the-app on an-org, 2 repositories", checked: x.clock.now() });
  });

  test("after a restart, the stored answer isn't trusted: the first turn reads GitHub again, and only then may warm VMs start", async () => {
    const x = await box();
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    expect(x.need().state).toBe("done");
    x.gh.installed = false; // uninstalled on GitHub while Workshop wasn't running
    x.a.agent.apply({ type: "agent-started", version: "4.0.0", alive: [] });
    expect(x.need().state).toBe("doing");
    expect(warmUnwanted(x.a.agent.model)).toMatch(/waiting for setup/);
    // Read at once, not a minute after the last read before the restart.
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 1_000);
    expect(x.need().state).toBe("waiting-on-you");
    expect(warmUnwanted(x.a.agent.model)).toMatch(/waiting for setup/);
  });

  test("met, then the App is uninstalled or suspended on GitHub: Workshop notices within a minute and says what to do", async () => {
    const x = await box();
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    expect(x.row().state).toBe("active");
    x.gh.installed = false;
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 30_000);
    expect(x.row().state).toBe("active"); // read each minute, no more often
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 60_000);
    expect(x.row()).toMatchObject({ state: "waiting-for-setup", needsYou: true, detail: "the-app: it isn't installed on an-org. Install it at https://github.com/apps/the-app/installations/new" });
    x.gh.installed = true;
    x.gh.suspended = true;
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 120_000);
    expect(x.row()).toMatchObject({ needsYou: true, detail: `the-app: its installation on an-org is suspended. Unsuspend it at ${SETTINGS}` });
    x.gh.suspended = false;
    x.gh.repos = 0;
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 135_000);
    expect(x.row().detail).toBe(`the-app: it can reach no repositories. Pick the ones whose jobs this Mac runs at ${SETTINGS}`);
  });

  test("a blip is quiet: GitHub not answering a read or two leaves it met, and warm VMs up", async () => {
    const x = await box();
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    const met = x.clock.now();
    x.gh.reachable = false;
    for (let i = 1; i < GITHUB_BLIPS; i++) {
      x.clock.t += 60_000;
      await resumeNeeds(x.a.agent, x.h, x.clock.now());
      expect(x.need().state).toBe("done");
      expect(x.row()).toMatchObject({ state: "active", detail: "the-app on an-org, 2 repositories", checked: met });
      expect(warmUnwanted(x.a.agent.model)).toBeUndefined();
    }
    // Back before the grace ran out: the count starts again.
    x.gh.reachable = true;
    x.clock.t += 60_000;
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    x.gh.reachable = false;
    for (let i = 1; i < GITHUB_BLIPS; i++) {
      x.clock.t += 60_000;
      await resumeNeeds(x.a.agent, x.h, x.clock.now());
    }
    expect(x.need().state).toBe("done");
    // An answer that says something is wrong is taken at once: no grace for it.
    x.gh.reachable = true;
    x.gh.installed = false;
    x.clock.t += 60_000;
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    expect(x.need().state).toBe("waiting-on-you");
  });

  test("a read that keeps failing is an error with what to do, never the old answer", async () => {
    const x = await box();
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    expect(x.row().detail).toBe("the-app on an-org, 2 repositories");
    x.gh.reachable = false;
    for (let i = 0; i < GITHUB_BLIPS; i++) {
      x.clock.t += 60_000;
      await resumeNeeds(x.a.agent, x.h, x.clock.now());
    }
    // Workshop retries it by itself: Error, saying so, and not under Needs you, where nothing could be done.
    expect(x.row()).toMatchObject({ state: "error", detail: "GitHub couldn't be reached (is this Mac online?): retrying each minute", action: "", needsYou: false, checked: x.clock.now() });
    expect(x.need().state).toBe("failed");
    expect(x.a.agent.view().needsYou).toEqual([]);
  });

  test("met while the runners download: the read shows at once, not the answer before it", async () => {
    const x = await box();
    x.gh.selection = "all";
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    x.gh.selection = "selected";
    let during = "";
    const read = x.h.github;
    x.h.github = async (progress) => {
      const r = await read();
      progress?.({ state: "doing", detail: `${r.detail}; getting GitHub's actions runners` });
      during = x.row().detail;
      return r;
    };
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 15_000);
    expect(during).toBe("the-app on an-org, 2 repositories; getting GitHub's actions runners");
    expect(x.row().state).toBe("active");
  });

  test("the app's menu opening reads GitHub now: one read per look, none in between", async () => {
    const x = await box();
    await resumeNeeds(x.a.agent, x.h, x.clock.now());
    const n = x.gh.reads;
    await resumeNeeds(x.a.agent, x.h, x.clock.now() + 1_000);
    expect(x.gh.reads).toBe(n);
    x.gh.selection = "all";
    expect(await x.go("check")).toBe(0);
    expect(x.out.at(-1)).toBe("box: every check passes."); // the last read, at once
    await settle();
    expect(x.gh.reads).toBe(n + 1);
    expect(await x.go("check")).toBe(0);
    expect(x.out.at(-1)).toBe(`box: GitHub jobs: the-app: it can reach All repositories. Choose Only select repositories at ${SETTINGS}. Fix: workshop connect github`);
  });
});

describe("workshop connect github, through the engine", () => {
  test("for the org it's connected to: no new App; the page that fixes it opens, and it follows the engine until GitHub says it's right", async () => {
    const x = await box({ connect: true, tty: true });
    x.gh.selection = "all";
    const run = x.go("connect", "github", "an-org");
    await until(() => x.need().state === "doing");
    expect(x.opened).toEqual([SETTINGS]);
    await resumeNeeds(x.a.agent, x.h, x.clock.now(), ["github"]);
    expect(x.need().state).toBe("waiting-on-you");
    x.gh.selection = "selected";
    await resumeNeeds(x.a.agent, x.h, x.clock.now(), ["github"]);
    expect(await run).toBe(0);
    expect(x.out).toContain(`GitHub: the-app: it can reach All repositories. Choose Only select repositories at ${SETTINGS}`);
    expect(x.out.at(-1)).toBe("Connected: the-app on an-org, 2 repositories.");
    // The org is the engine's now: run again, it needs no answer.
    expect(x.need().org).toBe("an-org");
  });

  test("the browser's time runs out: the engine says so, and the CLI shows its words and stops", async () => {
    const x = await box({ connect: true, tty: true, answer: "another-org" });
    const run = x.go("connect", "github");
    await until(() => x.need().state === "waiting-for-browser" && x.opened.length === 1);
    expect(x.opened[0]).toMatch(/workshop-connect-.*start\.html$/);
    await x.clock.advance(CONNECT_WAIT_MS);
    expect(await run).toBe(1);
    expect(x.need()).toMatchObject({ state: "failed", org: "another-org", detail: say("connect.timeout", { org: "another-org" }) });
    expect(x.out[0]).toBe(`GitHub: ${say("connect.browser", { org: "another-org" })}`);
    expect(x.out.at(-1)).toBe(`GitHub: ${say("connect.timeout", { org: "another-org" })}`);
    // The App connected before is GitHub's word again at the next read.
    await resumeNeeds(x.a.agent, x.h, x.clock.now(), ["github"]);
    expect(x.need().state).toBe("done");
  });

  test("refused before anything opens: no person at the command line, or GitHub jobs not offered", async () => {
    const x = await box({ connect: true });
    expect(await x.go("connect", "github", "an-org")).toBe(1);
    expect(x.out.at(-1)).toBe(say("cli.connect.needs-person"));
    const y = await box({ connect: true, tty: true });
    y.a.agent.local({ type: "set-offers", offers: { vm: false, host: false, github: false, noSecrets: false, ask: false } });
    expect(await y.go("connect", "github", "an-org")).toBe(1);
    expect(y.out.at(-1)).toContain(say("connect.not-offered"));
    expect(y.opened).toEqual([]);
  });

  test("GitHub refuses the App's key: only then is a new App made", async () => {
    const support = connected();
    const sys = { now: () => 0, sleep: async () => {}, timeout: () => new AbortController().signal, fetch: async () => new Response("", { status: 401 }), key: memoryKey() };
    const r = await proveGithub(sys, support);
    expect(r).toMatchObject({ state: "waiting-on-you", remake: true, detail: "GitHub refuses the-app (deleted, or its key revoked): reconnect GitHub" });
  });
});

describe("what Workshop says about GitHub", () => {
  test("is words for people: no detail names a command, the action carries it", async () => {
    const x = await box();
    const said: string[] = [];
    const look = async () => {
      await resumeNeeds(x.a.agent, x.h, x.clock.now(), ["github"]);
      said.push(x.row().detail, ...x.a.agent.view().needsYou.map((n) => n.text));
    };
    x.gh.selection = "all";
    await look();
    x.gh.selection = "selected";
    x.gh.suspended = true;
    await look();
    x.gh.installed = false;
    await look();
    x.gh.reachable = false;
    await look();
    expect(said.filter((t) => /workshop [a-z]/.test(t))).toEqual([]);
  });
});
