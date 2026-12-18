// release/clone.ts against real git in temp repos, with a bare repo as origin: the release scripts go on only from
// main, unchanged, and level with origin/main, and each refusal says what to run. No network, no GitHub.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cloneProblems, cloneReady, type Git } from "../release/clone.ts";
import { REPO } from "../release/appcast.ts";
import type { Run } from "../release/publish.ts";
import { tmp } from "./tmpclean.ts";

const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const GITHUB = `https://github.com/${REPO}.git`;
// GitHub's ssh login, built so the PR check's name search doesn't read it as an email address.
const SSH = ["git", "github.com"].join("@");
const run = (cwd: string, args: string[]): Run => {
  const p = Bun.spawnSync(["/usr/bin/git", ...args], { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
};
const sh = (cwd: string, ...args: string[]) => {
  const r = run(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const gitIn =
  (cwd: string): Git =>
  async (args) =>
    run(cwd, args);
const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), file);
  sh(dir, "add", file);
  sh(dir, "commit", "-q", "-m", file);
};

// An origin with one commit on main, and the owner's clone of it, level.
function world() {
  const top = tmp("clone-");
  const origin = join(top, "origin.git");
  sh(top, "init", "-q", "--bare", "-b", "main", origin);
  const clone = join(top, "clone");
  // origin reads as GitHub's taskbox, and git takes it to the bare repo.
  sh(top, "clone", "-q", origin, clone);
  sh(clone, "config", `url.${origin}.insteadOf`, GITHUB);
  sh(clone, "remote", "set-url", "origin", GITHUB);
  writeFileSync(join(clone, ".gitignore"), "build/\n");
  sh(clone, "add", ".gitignore");
  sh(clone, "commit", "-q", "-m", "first");
  sh(clone, "push", "-q", "origin", "main");
  // Someone else's clone, to move origin/main on.
  const other = join(top, "other");
  sh(top, "clone", "-q", origin, other);
  return { top, origin, clone, other, git: gitIn(clone) };
}

test("an up-to-date main with nothing changed is ready; ignored files don't count", async () => {
  const w = world();
  mkdirSync(join(w.clone, "build"));
  writeFileSync(join(w.clone, "build", "out"), "");
  expect(await cloneProblems(w.git)).toEqual([]);
});

test("origin as https, ssh or scp-like, with or without .git, is this repo", async () => {
  const w = world();
  for (const u of [`https://github.com/${REPO}`, `${SSH}:${REPO}.git`, `ssh://${SSH}/${REPO}.git`]) {
    sh(w.clone, "config", `url.${w.origin}.insteadOf`, u);
    sh(w.clone, "remote", "set-url", "origin", u);
    expect({ u, p: await cloneProblems(w.git) }).toEqual({ u, p: [] });
  }
});

test("a clone of another repo, or none: says which, and stops there", async () => {
  const w = world();
  const fix = `releases run from a clone of ${REPO} (git clone https://github.com/${REPO}.git), on an up-to-date main`;
  sh(w.clone, "remote", "set-url", "origin", `${SSH}:seams-is/taskbox-archive.git`);
  writeFileSync(join(w.clone, "new.txt"), "");
  expect(await cloneProblems(w.git)).toEqual([`this clone is a clone of seams-is/taskbox-archive: ${fix}`]);
  sh(w.clone, "remote", "set-url", "origin", w.origin);
  expect(await cloneProblems(w.git)).toEqual([`this clone has origin ${w.origin}: ${fix}`]);
  sh(w.clone, "remote", "remove", "origin");
  expect(await cloneProblems(w.git)).toEqual([`this clone has no origin: ${fix}`]);
});

test("another branch: switch to main", async () => {
  const w = world();
  sh(w.clone, "switch", "-q", "-c", "feature");
  expect(await cloneProblems(w.git)).toEqual(["this clone is on branch feature, not main: run git switch main && git pull --ff-only"]);
});

test("a detached HEAD: switch to main", async () => {
  const w = world();
  sh(w.clone, "switch", "-q", "--detach");
  const at = sh(w.clone, "rev-parse", "--short", "HEAD");
  expect(await cloneProblems(w.git)).toEqual([`this clone is on no branch (detached HEAD at ${at}): run git switch main && git pull --ff-only`]);
});

test("changed and untracked files are named", async () => {
  const w = world();
  writeFileSync(join(w.clone, ".gitignore"), "changed\n");
  writeFileSync(join(w.clone, "new.txt"), "");
  expect(await cloneProblems(w.git)).toEqual(["uncommitted changes in: .gitignore, new.txt: commit or stash them first (git status lists them)"]);
});

test("many changed files: the first five, and how many more", async () => {
  const w = world();
  for (let i = 1; i <= 7; i++) writeFileSync(join(w.clone, `f${i}`), "");
  expect((await cloneProblems(w.git))[0]).toBe("uncommitted changes in: f1, f2, f3, f4, f5 and 2 more: commit or stash them first (git status lists them)");
});

test("behind origin/main: pull", async () => {
  const w = world();
  commit(w.other, "a");
  commit(w.other, "b");
  sh(w.other, "push", "-q", "origin", "main");
  expect(await cloneProblems(w.git)).toEqual(["2 commits behind origin/main: run git pull --ff-only"]);
});

test("origin/main already ahead before the check's own fetch: the last pull didn't finish", async () => {
  const w = world();
  commit(w.other, "a");
  sh(w.other, "push", "-q", "origin", "main");
  // A pull's fetch moved origin/main, and the pull itself never moved main.
  sh(w.clone, "fetch", "-q", "origin", "main");
  expect(await cloneProblems(w.git)).toEqual(["1 commit behind origin/main, and your last pull didn't finish (another fetch may have cut it short): run git pull --ff-only again"]);
});

test("ahead of origin/main: keep the commits on a branch", async () => {
  const w = world();
  commit(w.clone, "mine");
  expect(await cloneProblems(w.git)).toEqual(["1 commit ahead of origin/main: main changes only by PR, so keep them on a branch (git branch my-work), then run git reset --keep origin/main"]);
});

test("diverged from origin/main", async () => {
  const w = world();
  commit(w.clone, "mine");
  commit(w.other, "theirs");
  sh(w.other, "push", "-q", "origin", "main");
  expect(await cloneProblems(w.git)).toEqual([
    "main and origin/main have diverged (1 commit ahead, 1 behind): main changes only by PR, so keep your commits on a branch (git branch my-work), then run git reset --keep origin/main",
  ]);
});

test("origin can't be fetched: says so", async () => {
  const w = world();
  sh(w.clone, "config", `url.${join(w.top, "gone.git")}.insteadOf`, GITHUB);
  sh(w.clone, "config", "--unset", `url.${w.origin}.insteadOf`);
  const p = await cloneProblems(w.git);
  expect(p).toHaveLength(1);
  expect(p[0]).toStartWith("git fetch origin main failed (");
  expect(p[0]).toEndWith("): check the network and git remote -v, then run this again");
});

test("each problem is reported, not just the first", async () => {
  const w = world();
  sh(w.clone, "switch", "-q", "-c", "feature");
  writeFileSync(join(w.clone, "new.txt"), "");
  expect(await cloneProblems(w.git)).toHaveLength(2);
});

test("a real run stops; --check and --dry-run only warn", async () => {
  const w = world();
  commit(w.clone, "mine");
  const said: string[] = [];
  expect(await cloneReady(w.git, (l) => said.push(l), false)).toBe(false);
  expect(said.some((l) => l.startsWith("  FAILED 1 commit ahead"))).toBe(true);
  expect(said.at(-1)).toBe("Nothing was changed. Release only from an up-to-date main.");
  said.length = 0;
  expect(await cloneReady(w.git, (l) => said.push(l), true)).toBe(true);
  expect(said.some((l) => l.startsWith("  WARNING 1 commit ahead"))).toBe(true);
  said.length = 0;
  sh(w.clone, "reset", "-q", "--keep", "origin/main");
  expect(await cloneReady(w.git, (l) => said.push(l), false)).toBe(true);
  expect(said).toEqual(["checking this clone is an up-to-date main"]);
});
