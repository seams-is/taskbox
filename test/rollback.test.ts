// release/rollback.ts and release/tag.ts against a fake GitHub and a real git repo of their own (a bare origin and a
// clone in temp folders). Never the real GitHub, the real repo, a Keychain or a key: the feed is signed with a test key.
import { describe, expect, test } from "bun:test";
import { sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appcast, FEED } from "../release/appcast.ts";
import type { Run } from "../release/publish.ts";
import { compare, nextVersion, rollback, type Deps } from "../release/rollback.ts";
import { tag, type Deps as TagDeps } from "../release/tag.ts";
import { testKey } from "./publish-fixture.ts";
import { tmp } from "./tmpclean.ts";

const ok = (stdout = ""): Run => ({ code: 0, stdout, stderr: "" });
const no = (stderr: string): Run => ({ code: 1, stdout: "", stderr });
const svc = (v: string) => `// the version\nexport const SHELL_VERSION = "${v}";\n`;

function sh(cwd: string, ...a: string[]): string {
  const r = Bun.spawnSync(["/usr/bin/git", ...a], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
const put = (root: string, f: string, text: string) => (mkdirSync(join(root, f, ".."), { recursive: true }), writeFileSync(join(root, f), text));

// origin: v1.0.0-rc.1 (a), then a PR merged (b) and the bump to rc.2, tagged v1.0.0-rc.2, then main moves on (c).
function repo(o: { conflict?: boolean } = {}) {
  const base = tmp("taskbox-rollback-");
  const origin = join(base, "origin.git");
  const root = join(base, "clone");
  sh(base, "init", "--quiet", "--bare", "-b", "main", origin);
  sh(base, "clone", "--quiet", origin, root);
  sh(root, "checkout", "--quiet", "-b", "main");
  put(root, "src/shell/service.ts", svc("1.0.0-rc.1"));
  put(root, "a.txt", "a\n");
  sh(root, "add", "-A");
  sh(root, "commit", "--quiet", "-m", "first");
  sh(root, "tag", "v1.0.0-rc.1");
  sh(root, "checkout", "--quiet", "-b", "feature");
  put(root, "b.txt", "b\n");
  sh(root, "add", "-A");
  sh(root, "commit", "--quiet", "-m", "add b");
  sh(root, "checkout", "--quiet", "main");
  sh(root, "merge", "--quiet", "--no-ff", "-m", "Merge pull request #2 from feature", "feature");
  put(root, "src/shell/service.ts", svc("1.0.0-rc.2"));
  sh(root, "commit", "--quiet", "-am", "release: 1.0.0-rc.2");
  sh(root, "tag", "v1.0.0-rc.2");
  put(root, "c.txt", "c\n");
  if (o.conflict) put(root, "b.txt", "b, changed since\n");
  sh(root, "add", "-A");
  sh(root, "commit", "--quiet", "-m", "after the release");
  sh(root, "push", "--quiet", "origin", "main", "--tags");
  return { base, origin, root };
}

interface World {
  draft?: boolean;
  newer?: boolean; // a published release newer than the bad one
  badFeed?: boolean; // the good release's feed isn't signed by the pinned key
  conflict?: boolean;
  typed?: string;
  channelKey?: "none"; // seams-is/releases' namespaces.json pins no key for taskbox
  channelDown?: boolean; // the channel can't be cloned
  channelServesGood?: boolean; // the channel serves the good feed already
  channelUnchanged?: boolean; // the channel's releases.ts says it is live, but serves what it did
}

function world(o: World = {}) {
  const r = repo(o);
  const key = testKey();
  const other = testKey();
  const content = Buffer.from(appcast({ version: "1.0.0-rc.1", zip: "Taskbox-v1.0.0-rc.1.zip", edSignature: "A".repeat(86) + "==", length: 9, date: new Date("2026-12-01T00:00:00Z") }));
  const signer = o.badFeed ? other : key;
  const feed = Buffer.concat([content, Buffer.from(`<!-- sparkle-signatures:\nedSignature: ${sign(null, content, signer.privateKey).toString("base64")}\nlength: ${content.length}\n-->\n`)]).toString("utf8");
  const calls: string[][] = [];
  const said: string[] = [];
  const changing = (a: string[]) => (a[0] === "release" && ["edit", "delete"].includes(a[1]!)) || (a[0] === "pr" && a[1] === "create") || a[0] === "bun";
  // What each feed URL serves: the channel's changes once its releases.ts returns (the PR merged and deployed).
  const served = new Map([[FEED, o.channelServesGood ? feed : "the bad release's feed"]]);
  const gh = async (a: string[]): Promise<Run> => {
    calls.push(a);
    if (a[0] === "release" && a[1] === "view" && a.includes("isDraft")) return a[2] === "v1.0.0-rc.2" ? ok(JSON.stringify({ isDraft: o.draft ?? false })) : no("release not found");
    if (a[0] === "release" && a[1] === "list") return ok([...(o.newer ? ["v1.0.0-rc.3"] : []), "v1.0.0-rc.2", "v1.0.0-rc.1", "v0.9.0"].join("\n"));
    if (a[0] === "release" && a[1] === "view") return ok(JSON.stringify({ assets: a[2] === "v0.9.0" ? [] : [{ name: "appcast.xml" }] }));
    if (a[0] === "release" && a[1] === "download") return (writeFileSync(join(a[a.indexOf("--dir") + 1]!, "appcast.xml"), feed), ok());
    if (a[0] === "pr" && a[1] === "create") return ok("https://github.com/o/r/pull/9\n");
    if (a[0] === "api" && a[1] === "repos/seams-is/releases/contents/namespaces.json") return ok(Buffer.from(JSON.stringify({ taskbox: { scheme: "sparkle", key: o.channelKey === "none" ? "" : key.pub } })).toString("base64"));
    if (a[0] === "repo" && a[1] === "clone") return o.channelDown ? no("Could not resolve to a Repository") : (mkdirSync(a[3]!, { recursive: true }), ok());
    if (changing(a)) return ok();
    return no(`the fake gh doesn't know ${a.join(" ")}`);
  };
  const d: Deps = {
    gh,
    git: async (a, cwd) => {
      const p = Bun.spawnSync(["/usr/bin/git", ...a], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
      return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
    },
    bun: async (a) => {
      calls.push(["bun", ...a]);
      if (!o.channelUnchanged) served.set(FEED, readFileSync(a[3]!, "utf8"));
      return ok("https://github.com/seams-is/releases/pull/3\n");
    },
    feed: async (url) => served.get(url),
    edKey: key.pub,
    root: r.root,
    work: tmp("taskbox-rollback-work-"),
    out: (l) => void said.push(l),
    ask: async () => o.typed ?? "",
  };
  return { d, calls, said, changed: () => calls.filter(changing), ...r };
}

describe("rollback", () => {
  test("next versions: the next candidate, or the next patch, past any tag", () => {
    expect(nextVersion("4.0.0-rc.7", new Set())).toBe("4.0.0-rc.8");
    expect(nextVersion("4.0.0-rc.7", new Set(["4.0.0-rc.8"]))).toBe("4.0.0-rc.9");
    expect(nextVersion("4.0.0", new Set())).toBe("4.0.1");
    expect(compare("4.0.0", "4.0.0-rc.9")).toBeGreaterThan(0);
  });

  test("a published release: made a draft, the earlier signed feed served again on the channel, and a PR that reverts it as the next version", async () => {
    const w = world();
    expect(await rollback(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.changed()).toEqual([
      ["release", "edit", "v1.0.0-rc.2", "--repo", expect.any(String), "--draft=true"],
      ["bun", expect.stringMatching(/\/releases\/releases\.ts$/), "publish", "taskbox", join(w.d.work, "v1.0.0-rc.1", "appcast.xml")],
      ["pr", "create", "--repo", expect.any(String), "--base", "main", "--head", "rollback/v1.0.0-rc.3", "--title", "release: 1.0.0-rc.3, rolling 1.0.0-rc.2 back to 1.0.0-rc.1", "--body", expect.any(String)],
    ]);
    // The branch on origin: main, less b (the PR rc.2 brought), c kept, at the next version.
    const tree = sh(w.origin, "ls-tree", "-r", "--name-only", "rollback/v1.0.0-rc.3").split("\n");
    expect(tree).toEqual(["a.txt", "c.txt", "src/shell/service.ts"]);
    expect(sh(w.origin, "show", "rollback/v1.0.0-rc.3:src/shell/service.ts")).toContain('SHELL_VERSION = "1.0.0-rc.3"');
    expect(sh(w.root, "worktree", "list").split("\n").length).toBe(1);
    expect(w.said.join("\n")).toContain("bun release/tag.ts 1.0.0-rc.3, then bun release/publish.ts 1.0.0-rc.3");
    expect(w.said).toContain(`  ${FEED} is v1.0.0-rc.1's signed feed again`);
  });

  test("a channel that serves the earlier feed already gets no PR; one that can't take it says how to put it up by hand, and the roll-forward is still made", async () => {
    const already = world({ channelServesGood: true });
    expect(await rollback(already.d, "1.0.0-rc.2", false)).toBe(0);
    expect(already.changed().map((c) => c[0])).toEqual(["release", "pr"]);
    expect(already.said).toContain(`  ${FEED} serves v1.0.0-rc.1's feed already`);

    const down = world({ channelDown: true });
    expect(await rollback(down.d, "1.0.0-rc.2", false)).toBe(0);
    expect(down.changed().map((c) => c[0])).toEqual(["release", "pr"]);
    const said = down.said.join("\n");
    expect(said).toContain("FAILED seams-is/releases didn't take v1.0.0-rc.1's feed");
    expect(said).toContain("gh release download v1.0.0-rc.1 --repo seams-is/taskbox --pattern appcast.xml");
  });

  test("a channel that says it is live but still serves the bad feed is reported, and the roll-forward is still made", async () => {
    const w = world({ channelUnchanged: true });
    expect(await rollback(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.changed().map((c) => c[0])).toEqual(["release", "bun", "pr"]);
    expect(w.said.join("\n")).toContain(`FAILED ${FEED} doesn't serve v1.0.0-rc.1's feed`);
  });

  test("--dry-run says the plan and changes nothing", async () => {
    const w = world();
    expect(await rollback(w.d, "1.0.0-rc.2", true)).toBe(0);
    expect(w.changed()).toEqual([]);
    expect(sh(w.origin, "branch", "--list")).not.toContain("rollback/");
    const said = w.said.join("\n");
    expect(said).toContain("v1.0.0-rc.2 goes back to a draft");
    expect(said).toContain(`${FEED} (a PR to seams-is/releases) serves v1.0.0-rc.1's signed feed again`);
    expect(said).toContain("Merge pull request #2 from feature");
    expect(said).toContain("dry run: nothing was changed");
  });

  test("a draft is deleted with its tag, and nothing else", async () => {
    const w = world({ draft: true });
    expect(await rollback(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.changed()).toEqual([["release", "delete", "v1.0.0-rc.2", "--repo", expect.any(String), "--yes", "--cleanup-tag"]]);
  });

  test("anything but Enter stops it before anything changes", async () => {
    const w = world({ typed: "yes" });
    expect(await rollback(w.d, "1.0.0-rc.2", false)).toBe(1);
    expect(w.changed()).toEqual([]);
    expect(w.said.at(-1)).toBe("failed   stopped: nothing was changed: only Enter goes on");
  });

  for (const [o, why] of [
    [{ newer: true }, "v1.0.0-rc.3 is newer than v1.0.0-rc.2"],
    [{ badFeed: true }, "isn't signed by the Sparkle key the app pins"],
    [{ channelKey: "none" }, "seams-is/releases's namespaces.json pins no key for taskbox"],
  ] as const)
    test(`it stops, changing nothing, when ${why}`, async () => {
      const w = world(o);
      expect(await rollback(w.d, "1.0.0-rc.2", false)).toBe(1);
      expect(w.changed()).toEqual([]);
      expect(w.said.at(-1)).toContain(why);
    });

  test("a revert that conflicts with main opens no PR, and leaves no worktree", async () => {
    const w = world({ conflict: true });
    expect(await rollback(w.d, "1.0.0-rc.2", false)).toBe(1);
    expect(w.changed().map((c) => c.slice(0, 2))).toEqual([["release", "edit"], ["bun", expect.any(String)]]);
    expect(w.said.at(-1)).toContain("conflicts with what main has changed since, so no PR was opened");
    expect(sh(w.origin, "branch", "--list")).not.toContain("rollback/");
    expect(sh(w.root, "worktree", "list").split("\n").length).toBe(1);
    expect(existsSync(join(w.d.work, "forward"))).toBe(false);
  });
});

describe("tag", () => {
  // tagged: a tag of that name at another commit, or at main's head (an earlier run's) with its release a draft or
  // published; oldRun: a run of an earlier tag of the same name, cancelled.
  // merged: main's head is the merge commit of PR #266, whose last commit (ccc…) has these checks and, unless prTree
  // says otherwise, main's tree.
  type Merged = { prChecks?: string; prTree?: string };
  function tagWorld(o: { version?: string; tagged?: boolean | "head" | "head-published"; oldRun?: boolean; checks?: string; merged?: Merged; runFails?: boolean; typed?: string; noTerminal?: boolean } = {}) {
    const calls: string[][] = [];
    let made = typeof o.tagged === "string";
    const said: string[] = [];
    const asked: string[] = [];
    const gh = async (a: string[]): Promise<Run> => {
      calls.push(a);
      const p = a[1] ?? "";
      if (a[0] === "api" && p.endsWith("/git/ref/heads/main")) return ok(`${"a".repeat(40)}\n`);
      if (a[0] === "api" && p.includes("/contents/src/shell/service.ts")) return ok(Buffer.from(svc(o.version ?? "1.0.0-rc.2")).toString("base64"));
      if (a[0] === "api" && p.includes("/git/ref/tags/")) return o.tagged === true ? ok(`${"b".repeat(40)}\n`) : o.tagged ? ok(`${"a".repeat(40)}\n`) : no("gh: Not Found (HTTP 404)");
      if (a[0] === "release" && a[1] === "view") return ok(o.tagged === "head-published" ? "false\n" : "true\n");
      if (a[0] === "api" && a.includes("--paginate") && a[2]!.includes(C)) return ok(o.merged?.prChecks ?? "test\tcompleted\tsuccess\napp\tcompleted\tsuccess\npr-check\tcompleted\tsuccess\n");
      if (a[0] === "api" && a.includes("--paginate")) return ok(o.checks ?? "test\tcompleted\tsuccess\napp\tcompleted\tsuccess\npr-check\tcompleted\tskipped\n");
      if (a[0] === "api" && p.endsWith(`/git/commits/${A}`)) return ok(`${"e".repeat(40)}\t${"d".repeat(40)}${o.merged ? ` ${C}` : ""}\n`);
      if (a[0] === "api" && p.endsWith(`/git/commits/${C}`)) return ok(`${o.merged?.prTree ?? "e".repeat(40)}\n`);
      if (a[0] === "api" && p.endsWith(`/commits/${A}/pulls`)) return ok(o.merged ? `266\t${C}\tmain\t2026-12-20T00:00:00Z\n` : "");
      if (a[0] === "api" && a.includes("POST")) return (made = true), ok();
      if (a[0] === "run" && a[1] === "list") return ok([...(made ? ["55"] : []), ...(o.oldRun ? ["40"] : [])].join("\n"));
      return no(`the fake gh doesn't know ${a.join(" ")}`);
    };
    const d: TagDeps = { gh, watch: async (a) => (calls.push(a), o.runFails ? 1 : 0), out: (l) => void said.push(l), ask: async (q) => (asked.push(q), o.noTerminal ? undefined : (o.typed ?? "")), sleep: async () => {} };
    return { d, calls, said, asked, tagged: () => calls.filter((c) => c.includes("POST")) };
  }

  const A = "a".repeat(40);
  const C = "c".repeat(40);
  const running = "test\tin_progress\t\napp\tqueued\t\npr-check\tcompleted\tskipped\n";

  test("while main's checks run, a merge commit with its PR's files takes the PR's passed checks and tags", async () => {
    const w = tagWorld({ checks: running, merged: {} });
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.said).toContain("  main's files match PR #266's last commit (ccccccc), which passed every check");
    expect(w.tagged()).toEqual([["api", "-X", "POST", expect.stringMatching(/\/git\/refs$/), "-f", "ref=refs/tags/v1.0.0-rc.2", "-f", `sha=${A}`]]);
  });

  for (const [o, why] of [
    [{ checks: running }, "main's head isn't a merge commit"],
    [{ checks: running, merged: { prTree: "f".repeat(40) } }, "main's files differ from the PR's"],
    [{ checks: running, merged: { prChecks: "test\tcompleted\tsuccess\napp\tcompleted\tfailure\npr-check\tcompleted\tsuccess\n" } }, "a check failed on the PR"],
    [{ checks: running, merged: { prChecks: "test\tcompleted\tsuccess\napp\tin_progress\t\npr-check\tcompleted\tsuccess\n" } }, "a check is still running on the PR"],
    [{ checks: running, merged: { prChecks: "test\tcompleted\tsuccess\npr-check\tcompleted\tsuccess\n" } }, "a check on main didn't run on the PR"],
  ] as const)
    test(`waits for main's own checks when ${why}`, async () => {
      const w = tagWorld(o);
      expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(1);
      expect(w.tagged()).toEqual([]);
      expect(w.said.at(-1)).toBe("failed   checks still running on aaaaaaa: test, app. Run this again once they finish.");
    });

  test("a check that failed on main refuses, even though the PR passed", async () => {
    const w = tagWorld({ checks: "test\tin_progress\t\napp\tcompleted\tfailure\n", merged: {} });
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(1);
    expect(w.tagged()).toEqual([]);
    expect(w.said.at(-1)).toBe("failed   checks didn't pass on aaaaaaa: app (failure). Fix main first.");
  });

  test("tags main's head once its checks pass, then follows the release run and says what's next", async () => {
    const w = tagWorld();
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.tagged()).toEqual([["api", "-X", "POST", expect.stringMatching(/\/git\/refs$/), "-f", "ref=refs/tags/v1.0.0-rc.2", "-f", `sha=${"a".repeat(40)}`]]);
    expect(w.calls).toContainEqual(["run", "watch", "55", "--repo", expect.any(String), "--exit-status", "--interval", "10"]);
    expect(w.said.at(-1)).toBe("the draft v1.0.0-rc.2 is ready. Next, in Terminal: bun release/publish.ts 1.0.0-rc.2");
  });

  test("names the commit, the tag and the run above a one-key prompt: Enter goes on", async () => {
    const w = tagWorld();
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.said).toContain("Tagging aaaaaaa (main's head) v1.0.0-rc.2 starts release.yml, which builds, signs and notarizes a draft v1.0.0-rc.2. Nothing is published until bun release/publish.ts 1.0.0-rc.2.");
    expect(w.asked).toEqual(["Press Enter to tag aaaaaaa v1.0.0-rc.2 and start the release run, or Ctrl-C to stop: "]);
  });

  for (const [o, why] of [
    [{ version: "1.0.0-rc.1" }, "is 1.0.0-rc.1, not 1.0.0-rc.2"],
    [{ tagged: true }, "v1.0.0-rc.2 exists already"],
    [{ checks: "test\tin_progress\t\n" }, "checks still running"],
    [{ checks: "test\tcompleted\tfailure\n" }, "checks didn't pass"],
    [{ typed: "no" }, "stopped: nothing was tagged: only Enter goes on"],
    [{ noTerminal: true }, "stopped: nothing was tagged: there's no Terminal to confirm in"],
  ] as const)
    test(`tags nothing when ${why}`, async () => {
      const w = tagWorld(o);
      expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(1);
      expect(w.tagged()).toEqual([]);
      expect(w.said.at(-1)).toContain(why);
    });

  test("run again after a Ctrl-C once it tagged, it follows that tag's run and tags nothing", async () => {
    const w = tagWorld({ tagged: "head" });
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.tagged()).toEqual([]);
    expect(w.asked).toEqual([]);
    expect(w.said).toContain("  v1.0.0-rc.2 is tagged at main's head already (an earlier run), not published: following its release run");
    expect(w.calls).toContainEqual(["run", "watch", "55", "--repo", expect.any(String), "--exit-status", "--interval", "10"]);

    const out = tagWorld({ tagged: "head-published" });
    expect(await tag(out.d, "1.0.0-rc.2", false)).toBe(1);
    expect(out.said.at(-1)).toContain("v1.0.0-rc.2 is published already");
  });

  test("tagged again after a cancel, it follows the new run, not the cancelled one", async () => {
    const w = tagWorld({ oldRun: true });
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(0);
    expect(w.calls).toContainEqual(["run", "watch", "55", "--repo", expect.any(String), "--exit-status", "--interval", "10"]);
  });

  test("--dry-run checks and tags nothing", async () => {
    const w = tagWorld();
    expect(await tag(w.d, "1.0.0-rc.2", true)).toBe(0);
    expect(w.tagged()).toEqual([]);
  });

  test("a release run that fails says how to see why and what to do", async () => {
    const w = tagWorld({ runFails: true });
    expect(await tag(w.d, "1.0.0-rc.2", false)).toBe(1);
    expect(w.said.at(-1)).toContain("--log-failed says why");
    expect(w.said.at(-1)).toContain("bun release/cancel.ts 1.0.0-rc.2 removes its tag and any draft");
  });
});
