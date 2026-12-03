// taskbox's commands by who types them, through main itself: the root gate, the copies a reader
// reads, and the owner's words. Each row runs main on the fake box with a recording terminal and
// a recording question, so no real command runs and no question goes unseen.
import { ISSUES } from "../src/bug.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readEnvelopes } from "../src/schema.ts";
import { type CliDeps, main } from "../src/cli.ts";
import { paths } from "../src/config.ts";
import { SUDO, TASKBOX } from "../src/elevate.ts";
import { rootPaths } from "./helpers.ts";
import { FakeSys } from "./fake.ts";
import { fakeLaunchd, quietBox, tempRoot, testBox } from "./helpers.ts";

const CI = 502;
type Caller = { uid: number; user: string; env: Record<string, string> };
const CALLERS = {
  "root via sudo": { uid: 0, user: "root", env: { SUDO_USER: "owner", HOME: "/var/root" } },
  "root with no SUDO_USER": { uid: 0, user: "root", env: { HOME: "/var/root" } },
  admin: { uid: 501, user: "owner", env: { HOME: "/Users/owner" } },
  "a standard user": { uid: 503, user: "pat", env: { HOME: "/Users/pat" } },
  ci: { uid: CI, user: "ci", env: { HOME: "/Users/ci" } },
} satisfies Record<string, Caller>;

// A box with v2.0.0 installed under a temp root, its settings the example's.
function box(settings = readFileSync(join(import.meta.dir, "./fixtures/box.json"), "utf8")) {
  const root = tempRoot();
  const p = paths(root, testBox());
  mkdirSync(p.app, { recursive: true });
  writeFileSync(join(p.app, "taskbox.json"), settings);
  writeFileSync(p.installed, JSON.stringify({ commit: "c0ffee0c0ffee0c0ffee0c0ffee0c0ffee0c0ff", tag: "v2.0.0", pr: 2, title: "feat: install the box", mergedAt: "2026-11-12T10:00:00Z", files: {} }));
  return { root, p };
}

async function run(argv: string[], who: Caller, o: { root?: string; sys?: FakeSys } = {}) {
  const sys = o.sys ?? new FakeSys();
  quietBox(sys);
  fakeLaunchd(sys); // nothing loaded
  // dseditgroup: only the owner is an admin.
  sys.fallbacks.push((cmd, args) => (cmd === "/usr/sbin/dseditgroup" ? { code: args[3] === "owner" ? 0 : 67, stdout: "", stderr: "" } : undefined));
  const said: string[] = [];
  const errs: string[] = [];
  const ttys: string[][] = [];
  const asked: string[] = [];
  const deps: CliDeps = {
    sys: () => sys,
    uid: who.uid,
    serviceUid: async () => CI,
    env: who.env,
    tty: (a) => (ttys.push(a), 0),
    user: () => who.user,
    ask: async (q) => (asked.push(q), ""),
    say: (l) => said.push(l),
    err: (l) => errs.push(l),
    root: o.root ?? box().root,
    // The test's user can't give a file to root; what is given to whom isn't what these tests read.
    chown: () => {},
  };
  const code = await main(argv, deps);
  return { code, said, errs, ttys, asked, sys };
}

describe("the root commands", () => {
  // Each as it is typed: workspace clear names the agent.
  const typed = (cmd: string) => [...cmd.split(" "), ...(cmd === "workspace clear" ? ["builder"] : cmd === "key trust release" ? ["/Users/boss/release.pub"] : [])];
  test("an admin's command runs again through sudo, which asks for the admin's password", async () => {
    for (const cmd of rootPaths()) {
      const r = await run(typed(cmd), CALLERS.admin);
      expect([r.code, r.errs.length, r.ttys, r.asked]).toEqual([0, 1, [[SUDO, "-p", "Password for %u: ", "--", TASKBOX, ...typed(cmd)]], []]);
    }
  });

  test("pause and resume: an admin's run again through sudo at the box; over SSH, or from a standard user, they need a signature", async () => {
    for (const cmd of ["pause", "resume"]) {
      const a = await run([cmd], CALLERS.admin);
      expect([a.code, a.ttys]).toEqual([0, [[SUDO, "-p", "Password for %u: ", "--", TASKBOX, cmd]]]);
      for (const r of [await run([cmd], { ...CALLERS.admin, env: { ...CALLERS.admin.env, SSH_CONNECTION: "x" } }), await run([cmd], CALLERS["a standard user"])]) {
        expect([r.code, r.ttys, r.errs.at(-1)]).toEqual([1, [], `taskbox ${cmd} from here needs an approver key's signature: run it from the controller.`]);
      }
    }
  });

  test("a standard user, ci, and root with no admin behind it are refused, and nothing runs", async () => {
    for (const who of [CALLERS["a standard user"], CALLERS.ci, CALLERS["root with no SUDO_USER"]]) {
      for (const cmd of rootPaths()) {
        const r = await run(typed(cmd), who);
        expect([r.code, r.errs.length, r.ttys, r.asked]).toEqual([1, 1, [], []]);
      }
    }
  });

  test("a root command given words it doesn't take is refused before the gate", async () => {
    const r = await run(["unlock", "ci"], CALLERS.admin);
    expect([r.code, r.ttys]).toEqual([2, []]);
  });

  test("an admin's rollback through sudo reaches the command itself", async () => {
    const r = await run(["rollback", "-y"], CALLERS["root via sudo"]);
    expect(r.code).toBe(1);
    expect(r.said[0]).toContain("/opt/taskbox");
    expect([r.ttys, r.asked]).toEqual([[], []]);
  });
  test("install by anyone but root names install.sh", async () => {
    for (const who of [CALLERS.admin, CALLERS["a standard user"], CALLERS.ci]) {
      const r = await run(["install"], who);
      expect([r.code, r.said.length, r.ttys]).toEqual([1, 1, []]);
      expect(r.said[0]).toContain("install.sh");
    }
  });
});

describe("the copies every user reads", () => {
  test("anyone but ci and root reads the shared copies, and is told when they can't be trusted", async () => {
    // The temp root's state folder is the test's, not root's, so the copies can't be trusted.
    for (const cmd of [["status"], ["logs"], ["job", "list"]]) {
      const reader = await run(cmd, CALLERS["a standard user"]);
      expect(reader.errs[0]).toContain("taskbox-state/app");
      const ci = await run(cmd, CALLERS.ci);
      expect(ci.said.some((l) => l.includes("taskbox-state/app"))).toBe(false);
    }
  });

  test("with --json, a reader gets one envelope with the error and no path; with --answers 3, v2's line", async () => {
    for (const cmd of [["status"], ["check"], ["check", "--away"], ["job", "list"], ["logs"], ["job", "timings"]]) {
      const r = await run([...cmd, "--json"], CALLERS["a standard user"]);
      expect(r.code).toBe(1);
      expect(r.said.length).toBe(1);
      const e = JSON.parse(r.said[0]!);
      expect(readEnvelopes(r.said[0]!).ok).toBe(true);
      expect([e.answers, e.command, e.ok, e.exit, e.error.code]).toEqual([4, cmd[0] === "check" ? "check" : cmd.join("."), false, 1, "failed"]);
      expect(r.said[0]!.replaceAll(ISSUES, "")).not.toContain("/");
    }
  });
});

describe("ci's answers for a controller", () => {

  test("check --away --json is version 4: command check, result.away, every row and the verdict's exit", async () => {
    // Every row's system read fails: each reads SKIP or FAIL, and the envelope still carries them all.
    const sys = new FakeSys();
    sys.responders.push(() => ({ code: 1, stdout: "", stderr: "" }));
    const r = await run(["check", "--away", "--json"], CALLERS.ci, { sys });
    const e = JSON.parse(r.said[0]!);
    expect(readEnvelopes(r.said[0]!, { command: "check" }).ok).toBe(true);
    expect([e.answers, e.command, e.result.away, e.exit === r.code]).toEqual([4, "check", true, true]);
    const names = (e.result.checks as { name: string }[]).map((k) => k.name);
    for (const n of ["Guard beat", "Key broker beat", "Waiting for confirm", "Tailnet name", "Power losses", "KVM", "Job source"]) expect(names).toContain(n);
  });
  test("status --json and logs --json are one envelope each, with the box's lines and v3's fields as the result", async () => {
    for (const cmd of ["status", "logs"] as const) {
      const r = await run([cmd, "--json"], CALLERS.ci);
      expect([r.code, r.said.length]).toEqual([0, 1]);
      const read = readEnvelopes(r.said[0]!, { command: cmd });
      expect(read.ok).toBe(true);
      const e = JSON.parse(r.said[0]!);
      expect(e.lines.at(-1)).toMatch(/^Next: /);
      expect(e.box.release).toBe("2.0.0");
    }
  });

  test("check --json with versions.json unreadable is one line of JSON", async () => {
    // The test box has no versions.json in its app folder.
    const r = await run(["check", "--json"], CALLERS.ci).catch((e: Error) => ({ code: -1, said: [e.message] }));
    expect([r.code, r.said.length]).toEqual([1, 1]);
    expect(JSON.parse(r.said[0]!)).toMatchObject({ answers: 4, command: "check", ok: false, exit: 1 });
  });
});

// v2.6.1: the rollback watcher the hop leaves is launchd's, as root (hop.ts).
describe("taskbox rollback-watch", () => {
  test("is refused to anyone but root, and with no watch, root's run changes nothing", async () => {
    for (const who of [CALLERS.admin, CALLERS.ci, CALLERS["a standard user"]]) {
      const r = await run(["rollback-watch"], who);
      expect([r.code, r.sys.calls.filter((c) => c.cmd === "/bin/launchctl")]).toEqual([1, []]);
    }
    // It reads its own install's settings: this checkout's, when they are here.
    const r = await run(["rollback-watch"], CALLERS["root with no SUDO_USER"]);
    if (!existsSync(join(import.meta.dir, "../taskbox.json"))) {
      expect(r.code).toBe(1);
      return;
    }
    expect([r.code, r.said]).toEqual([0, []]);
    expect(r.sys.calls.map((c) => [c.cmd, ...c.args].join(" "))).toEqual(["/bin/launchctl bootout system/local.taskbox.rollback-watch"]);
  });
});

// v3's update at the box: the admin's runs again through sudo, and root's, from an admin, reads the
// public repo with no token. Anyone else is told to run it as the admin or from the controller.
describe("taskbox update at the box", () => {
  // A box whose /opt/taskbox links to a v3 install.
  function v3box(settings: Record<string, unknown> = {}) {
    const root = tempRoot();
    const p = paths(root, testBox());
    const dir = join(dirname(p.opt), "taskbox-3.0.0-abcdef");
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(join(dir, "app", "taskbox.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(import.meta.dir, "./fixtures/box.json"), "utf8")), ...settings }));
    writeFileSync(join(dir, "installed.json"), JSON.stringify({ commit: "c".repeat(40), tag: "v3.0.0", pr: 2, title: "taskbox 3.0.0", mergedAt: "2026-11-12T10:00:00Z", files: {} }));
    rmSync(p.opt, { recursive: true, force: true });
    symlinkSync("taskbox-3.0.0-abcdef", p.opt);
    return { root, p };
  }

  test("the admin's update re-runs through sudo with its words; a tag that isn't a release is refused first", async () => {
    const admin = await run(["update", "v3.0.0-rc.1"], CALLERS.admin);
    expect([admin.code, admin.ttys]).toEqual([0, [[SUDO, "-p", "Password for %u: ", "--", TASKBOX, "update", "v3.0.0-rc.1"]]]);
    for (const bad of ["v3.0.0-rc.01", "v03.0.0", "v3.0.0-beta.1", "main"]) {
      const b = await run(["update", bad], CALLERS.admin);
      expect([b.code, b.ttys]).toEqual([2, []]);
    }
  });

  // The service account at its login window: the loop's session, which an update's proof needs.
  const ciIn = (sys = new FakeSys()) => {
    sys.responders.unshift((cmd, args) => (cmd === "/bin/ps" && args[1] === "uid=,comm=" ? { code: 0, stdout: "0 /sbin/launchd\n502 /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow\n", stderr: "" } : undefined));
    return sys;
  };

  test("root's, from an admin, says what it needs: a public repo to read", async () => {
    const { root } = v3box();
    const r = await run(["update", "--check"], CALLERS["root via sudo"], { root });
    expect(r.said[0]).toContain("publicRepo");
    const u = await run(["update", "-y"], CALLERS["root via sudo"], { root, sys: ciIn() });
    expect(u.said[0]).toContain("publicRepo");
    expect(u.code).toBe(1);
  });

  test("with nobody logged in as the service account, update refuses before its yes, and says why and what to do", async () => {
    const { root } = v3box({ publicRepo: "example-org/taskbox-public" });
    const u = await run(["update"], CALLERS["root via sudo"], { root });
    expect(u.code).toBe(1);
    expect(u.asked).toEqual([]);
    expect(u.errs.at(-1)).toStartWith("Log in as ");
    expect([...u.said, ...u.errs].some((l) => /^(Now|Did|Next): /.test(l))).toBe(false);
    expect(u.sys.calls.some((c) => c.cmd === "/bin/ln" || c.cmd === "/bin/mv")).toBe(false);
  });

  test("update --check reads the public repo and says what the box would take, on its channel", async () => {
    const { root } = v3box({ publicRepo: "example-org/taskbox-public" });
    const sys = new FakeSys();
    sys.fetch = async (url) => {
      expect(String(url)).toBe("https://api.github.com/repos/example-org/taskbox-public/releases?per_page=100");
      return new Response(JSON.stringify([
        { tag_name: "v3.1.0-rc.1", draft: false, prerelease: true, published_at: "2026-11-20T10:00:00Z" },
        { tag_name: "v3.0.1", draft: false, prerelease: false, published_at: "2026-11-19T10:00:00Z" },
      ]));
    };
    const r = await run(["update", "--check"], CALLERS["root via sudo"], { root, sys });
    expect(r.said[1]).toContain("3.0.1");
    expect(r.code).toBe(0);
  });

  // taskbox-1 ran 3.0.0-rc.5 with no channel in its settings, and refused rc.7 as off its stable channel.
  test("a box on a release candidate follows release candidates; a stable box takes one it names, and says so first", async () => {
    const listed = () => {
      const sys = new FakeSys();
      sys.fetch = async () =>
        new Response(JSON.stringify([
          { tag_name: "v3.1.0-rc.1", draft: false, prerelease: true, published_at: "2026-11-20T10:00:00Z" },
          { tag_name: "v3.0.1", draft: false, prerelease: false, published_at: "2026-11-19T10:00:00Z" },
        ]));
      return sys;
    };
    const rc = v3box({ publicRepo: "example-org/taskbox-public" });
    const rec = join(dirname(rc.p.opt), readlinkSync(rc.p.opt), "installed.json");
    writeFileSync(rec, JSON.stringify({ ...JSON.parse(readFileSync(rec, "utf8")), tag: "v3.0.0-rc.5" }));
    const a = await run(["update", "--check"], CALLERS["root via sudo"], { root: rc.root, sys: listed() });
    expect(a.said.slice(0, 2)).toEqual([expect.stringContaining("runs 3.0.0-rc.5, on the beta channel"), "It would take 3.1.0-rc.1 next."]);
    // Its settings name stable: it stays on stable.
    const pinned = v3box({ publicRepo: "example-org/taskbox-public", update: { channel: "stable" } });
    writeFileSync(join(dirname(pinned.p.opt), readlinkSync(pinned.p.opt), "installed.json"), readFileSync(rec, "utf8"));
    const b = await run(["update", "--check"], CALLERS["root via sudo"], { root: pinned.root, sys: listed() });
    expect(b.said.slice(0, 2)).toEqual([expect.stringContaining("runs 3.0.0-rc.5, on the stable channel"), "It would take 3.0.1 next."]);
    const { root } = v3box({ publicRepo: "example-org/taskbox-public" });
    const c = await run(["update", "v3.1.0-rc.1", "--check"], CALLERS["root via sudo"], { root, sys: listed() });
    expect(c.code).toBe(0);
    expect(c.said.slice(0, 3)).toEqual([expect.stringContaining("on the stable channel"), "It would take 3.1.0-rc.1 next.", "3.1.0-rc.1 is a release candidate. This box follows stable releases, so it installs 3.1.0-rc.1 because you named it, and won't take later release candidates by itself."]);
  });
});
