// release/gate.ts against a fake GitHub: whether a commit on main is tagged, skipped, or failed with a reason. Never the
// real GitHub.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, GitHubError, RERUN, type Get, type Trigger } from "../release/gate.ts";
import { tmp } from "./tmpclean.ts";

const SHA = "a".repeat(40);
const PARENT = "d".repeat(40);
const REPO = "seams-is/taskbox";
type Check = { name: string; status: string; conclusion: string | null; check_suite?: { id: number } };
interface World {
  version?: string | null; // null: no SHELL_VERSION line
  parentVersion?: string; // SHELL_VERSION at the commit's first parent
  noParent?: boolean;
  tagAt?: string;
  releases?: { tag_name: string; draft: boolean }[];
  checks?: Check[];
  runs?: { path: string; check_suite_id: number }[];
  down?: string; // a path part GitHub answers 500 for
}
const passed: Check[] = [
  { name: "test", status: "completed", conclusion: "success", check_suite: { id: 1 } },
  { name: "app", status: "completed", conclusion: "success", check_suite: { id: 1 } },
  { name: "pr-check", status: "completed", conclusion: "skipped", check_suite: { id: 1 } },
];

function github(w: World = {}) {
  const asked: string[] = [];
  const get: Get = async (path) => {
    asked.push(path);
    if (w.down && path.includes(w.down)) return { status: 500, body: null };
    if (path === `repos/${REPO}/commits/${SHA}`) return { status: 200, body: { sha: SHA, parents: w.noParent ? [] : [{ sha: PARENT }, { sha: "e".repeat(40) }] } };
    if (path === `repos/${REPO}/contents/src/shell/service.ts?ref=${PARENT}`) return { status: 200, body: `export const SHELL_VERSION = "${w.parentVersion ?? "1.0.0-rc.2"}";\n` };
    if (path === `repos/${REPO}/contents/src/shell/service.ts?ref=${SHA}`) return { status: 200, body: w.version === null ? "// none\n" : `// the version\nexport const SHELL_VERSION = "${w.version ?? "1.0.0-rc.3"}";\n` };
    if (path.startsWith(`repos/${REPO}/git/ref/tags/`)) return w.tagAt ? { status: 200, body: { object: { sha: w.tagAt } } } : { status: 404, body: { message: "Not Found" } };
    if (path.startsWith(`repos/${REPO}/releases?`)) return { status: 200, body: path.endsWith("page=1") ? (w.releases ?? [{ tag_name: "v1.0.0-rc.2", draft: false }, { tag_name: "v1.0.0-rc.1", draft: false }]) : [] };
    if (path.startsWith(`repos/${REPO}/actions/runs?head_sha=${SHA}&`)) return { status: 200, body: { workflow_runs: w.runs ?? [{ path: ".github/workflows/ci.yml", check_suite_id: 1 }] } };
    if (path.startsWith(`repos/${REPO}/commits/${SHA}/check-runs?`)) return { status: 200, body: { check_runs: path.endsWith("page=1") ? (w.checks ?? passed) : [] } };
    return { status: 404, body: null };
  };
  return { get, asked };
}
const pushed = (o: Partial<NonNullable<Trigger["run"]>> = {}): Trigger => ({ event: "workflow_run", repo: REPO, ref: "refs/heads/main", sha: "b".repeat(40), dryRun: false, run: { headBranch: "main", event: "push", headRepo: REPO, conclusion: "success", headSha: SHA, ...o } });
const byHand = (o: Partial<Trigger> = {}): Trigger => ({ event: "workflow_dispatch", repo: REPO, ref: "refs/heads/main", sha: SHA, dryRun: true, ...o });

describe("a push to main that passed CI", () => {
  test("a new version above the latest release, every check passed: tag exactly the commit CI ran on", async () => {
    const d = await decide(github().get, pushed());
    expect(d).toEqual({ action: "tag", tag: "v1.0.0-rc.3", sha: SHA, version: "1.0.0-rc.3", reason: "aaaaaaa is 1.0.0-rc.3, above 1.0.0-rc.2, with no v1.0.0-rc.3 tag, and its 3 checks passed." });
  });

  test("the release's own version over its candidates, and a first release with none before it", async () => {
    expect((await decide(github({ version: "1.0.0" }).get, pushed())).action).toBe("tag");
    expect((await decide(github({ releases: [] }).get, pushed())).reason).toContain("above no release yet");
  });

  test("a push that doesn't change SHELL_VERSION from its first parent: skip, version unchanged, even with no tag", async () => {
    const g = github({ parentVersion: "1.0.0-rc.3" });
    const d = await decide(g.get, pushed());
    expect(d).toEqual({ action: "skip", sha: SHA, reason: `version unchanged: aaaaaaa keeps SHELL_VERSION 1.0.0-rc.3 from its parent ddddddd, so this push releases nothing. Only the commit that sets a new version is released; to release 1.0.0-rc.3 from main's head, run: ${RERUN}` });
    expect(g.asked.some((p) => p.includes("/git/ref/") || p.includes("check-runs"))).toBe(false);
  });

  test("a push that sets a new version over its first parent's is released; a first commit, with no parent, too", async () => {
    expect((await decide(github({ parentVersion: "1.0.0-rc.2" }).get, pushed())).action).toBe("tag");
    expect((await decide(github({ noParent: true }).get, pushed())).action).toBe("tag");
  });

  test("by hand, after a cancel, the same version on a later commit is released, every check applied", async () => {
    const g = github({ parentVersion: "1.0.0-rc.3" });
    expect(await decide(g.get, byHand({ dryRun: false }))).toMatchObject({ action: "tag", tag: "v1.0.0-rc.3", sha: SHA });
    expect(g.asked.some((p) => p.includes("check-runs"))).toBe(true);
    expect(g.asked.some((p) => p === `repos/${REPO}/commits/${SHA}`)).toBe(false);
    expect((await decide(github({ parentVersion: "1.0.0-rc.3", checks: [{ name: "test", status: "completed", conclusion: "failure" }] }).get, byHand({ dryRun: false }))).action).toBe("fail");
  });

  test("its version tagged already: skip, and read no checks", async () => {
    const g = github({ tagAt: "c".repeat(40) });
    const d = await decide(g.get, pushed());
    expect(d.action).toBe("skip");
    expect(d.reason).toBe("v1.0.0-rc.3 exists already, at ccccccc: nothing to release at aaaaaaa. To release a change, set the next version in a PR.");
    expect(g.asked.some((p) => p.includes("check-runs"))).toBe(false);
  });

  for (const [version, latest] of [["1.0.0-rc.2", "1.0.0-rc.2"], ["1.0.0-rc.1", "1.0.0-rc.2"], ["1.0.0-rc.9", "1.0.0"]] as const)
    test(`${version} with ${latest} released: fail, as it can't be released`, async () => {
      const d = await decide(github({ version, parentVersion: "0.9.0", releases: [{ tag_name: `v${latest}`, draft: false }] }).get, pushed());
      expect(d.action).toBe("fail");
      expect(d.reason).toBe(`${version} at aaaaaaa isn't above the latest release, ${latest}, so it can't be released. Set SHELL_VERSION in src/shell/service.ts above ${latest} in a PR.`);
    });

  test("a draft isn't a release: the latest is the latest published", async () => {
    expect((await decide(github({ releases: [{ tag_name: "v1.0.0-rc.5", draft: true }, { tag_name: "v1.0.0-rc.2", draft: false }] }).get, pushed())).action).toBe("tag");
  });

  test("a check that failed, or still runs, or none at all: no tag, and what to do", async () => {
    const failed = await decide(github({ checks: [...passed, { name: "typecheck", status: "completed", conclusion: "failure" }] }).get, pushed());
    expect(failed).toMatchObject({ action: "fail", reason: `checks didn't pass on aaaaaaa: typecheck (failure). Nothing was tagged. Fix main by PR, then once its checks pass run: ${RERUN}` });
    const running = await decide(github({ checks: [{ name: "bench", status: "in_progress", conclusion: null }] }).get, pushed());
    expect(running).toMatchObject({ action: "fail", reason: `checks are still running on aaaaaaa: bench. Once they finish, run this again: ${RERUN}` });
    expect((await decide(github({ checks: [] }).get, pushed())).reason).toStartWith("aaaaaaa has no checks yet.");
    expect((await decide(github({ checks: [{ name: "x", status: "completed", conclusion: "cancelled" }] }).get, pushed())).action).toBe("fail");
  });

  test("the release workflows' own checks on the commit (this run, or an earlier release run) don't count", async () => {
    const checks = [...passed, { name: "decide", status: "in_progress", conclusion: null, check_suite: { id: 7 } }, { name: "release", status: "completed", conclusion: "failure", check_suite: { id: 8 } }];
    const runs = [{ path: ".github/workflows/ci.yml", check_suite_id: 1 }, { path: ".github/workflows/release-on-merge.yml", check_suite_id: 7 }, { path: ".github/workflows/release.yml@refs/tags/v1.0.0-rc.2", check_suite_id: 8 }];
    expect(await decide(github({ checks, runs }).get, pushed())).toMatchObject({ action: "tag", reason: expect.stringContaining("its 3 checks passed") });
  });

  test("no SHELL_VERSION, or one that isn't a release version: fail and say so", async () => {
    expect((await decide(github({ version: null }).get, pushed())).reason).toBe("src/shell/service.ts at aaaaaaa has no SHELL_VERSION line. Put it back by PR.");
    expect((await decide(github({ version: "1.0" }).get, pushed())).reason).toContain("isn't a release version (X.Y.Z or X.Y.Z-rc.N)");
  });

  test("GitHub not answering is an error that says what to do, never a tag", async () => {
    for (const down of ["check-runs", "releases", "actions/runs", "contents", `commits/${SHA}`]) await expect(decide(github({ down }).get, pushed())).rejects.toBeInstanceOf(GitHubError);
    await expect(decide(github({ down: "check-runs" }).get, pushed())).rejects.toThrow("the commit's checks couldn't be read (GitHub answered 500). Run this workflow again");
  });
});

describe("the guard", () => {
  for (const [o, why] of [
    [{ headRepo: "someone/fork" }, "it came from someone/fork, not seams-is/taskbox"],
    [{ event: "pull_request" }, "CI ran for a pull_request, not a push"],
    [{ headBranch: "feature" }, "CI ran on feature, not main"],
    [{ conclusion: "failure" }, "CI on main ended failure"],
  ] as const)
    test(`skips, reading nothing, when ${why}`, async () => {
      const g = github();
      expect(await decide(g.get, pushed(o))).toEqual({ action: "skip", reason: `nothing to release: ${why}.` });
      expect(g.asked).toEqual([]);
    });

  test("a copy of the repo (a fork's own Actions) releases nothing", async () => {
    expect(await decide(github().get, { ...pushed({ headRepo: "someone/taskbox" }), repo: "someone/taskbox" })).toEqual({ action: "skip", reason: "nothing to release: this is someone/taskbox, not seams-is/taskbox." });
    expect((await decide(github().get, byHand({ repo: "someone/taskbox", dryRun: false }))).action).toBe("skip");
  });

  test("only workflow_run and workflow_dispatch, and a commit that is one", async () => {
    expect((await decide(github().get, { ...byHand(), event: "push" })).action).toBe("fail");
    expect((await decide(github().get, pushed({ headSha: "main" }))).action).toBe("fail");
  });
});

describe("by hand", () => {
  test("decides for the branch's head; a dry run on any branch, a real one only on main", async () => {
    expect((await decide(github().get, byHand())).action).toBe("tag");
    expect((await decide(github().get, byHand({ ref: "refs/heads/feature" }))).action).toBe("tag");
    expect(await decide(github().get, byHand({ ref: "refs/heads/feature", dryRun: false }))).toEqual({ action: "fail", reason: "only main is released, not refs/heads/feature. Run it on main, or with dry_run on." });
    expect((await decide(github().get, byHand({ dryRun: false }))).action).toBe("tag");
  });
});

// The script as release-on-merge.yml runs it: its outputs, its summary, its exit status. A dry run tags nothing.
describe("the workflow step", () => {
  test("a dry run says what it would tag and why, and gives the tag job nothing", () => {
    const dir = tmp("taskbox-gate-");
    // A preload fakes fetch, so the script reads the fake GitHub above.
    const pre = join(dir, "fake.ts");
    writeFileSync(pre, `globalThis.fetch = (async (u) => { const p = String(u).replace("https://api.github.com/", ""); const b = p.includes("/contents/") ? 'export const SHELL_VERSION = "1.0.0-rc.3";\\n' : p.includes("/git/ref/") ? { message: "Not Found" } : p.includes("releases") ? [] : p.includes("actions/runs") ? { workflow_runs: [] } : { check_runs: p.endsWith("page=1") ? [{ name: "test", status: "completed", conclusion: "success" }] : [] }; return new Response(typeof b === "string" ? b : JSON.stringify(b), { status: p.includes("/git/ref/") ? 404 : 200 }); });\n`);
    for (const dryRun of ["true", "false"]) {
      const out = join(dir, `out-${dryRun}`);
      const summary = join(dir, `summary-${dryRun}`);
      writeFileSync(out, "");
      const r = Bun.spawnSync([process.execPath, "--preload", pre, join(import.meta.dir, "..", "release", "gate.ts")], { env: { ...process.env, EVENT: "workflow_dispatch", REPOSITORY: REPO, REF: "refs/heads/main", SHA, DRY_RUN: dryRun, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, GH_TOKEN: "fake" } });
      expect(r.exitCode).toBe(0);
      if (dryRun === "true") {
        expect(r.stdout.toString()).toContain("::notice::dry run: would tag aaaaaaa v1.0.0-rc.3 and build its draft:");
        expect(readFileSync(out, "utf8")).toBe("tag=\nsha=\n");
      } else {
        expect(r.stdout.toString()).toContain("::notice::tagging aaaaaaa v1.0.0-rc.3, then building its draft:");
        expect(readFileSync(out, "utf8")).toBe(`tag=v1.0.0-rc.3\nsha=${SHA}\n`);
      }
      expect(readFileSync(summary, "utf8")).toStartWith("### Release\n\n");
    }
  });
});
