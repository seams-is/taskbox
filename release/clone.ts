// The owner's release scripts run only from a clone of REPO that is main, unchanged, and level with origin/main, so a
// release, a rollback or the release secrets never come from a stale or half-edited tree. Each script runs this
// first; its --check or --dry-run only warns. bash release/setup-github.sh runs it as: bun release/clone.ts [--check]
import { join } from "node:path";
import { REPO } from "./appcast.ts";
import type { Run } from "./publish.ts";

export type Git = (args: string[]) => Promise<Run>;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const why = (r: Run) => r.stderr.trim().split("\n").pop() || `git exited ${r.code}`;

// What makes this clone no place to release from, each with the commands that fix it; none when it is fine.
export async function cloneProblems(git: Git): Promise<string[]> {
  // origin as written in .git/config (get-url would expand insteadOf), and the GitHub owner/name it names.
  const url = (await git(["config", "--get", "remote.origin.url"])).stdout.trim();
  const repo = /^(?:https:\/\/|ssh:\/\/\w+@|\w+@)github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1];
  if (repo?.toLowerCase() !== REPO.toLowerCase()) {
    const is = !url ? "has no origin" : repo ? `is a clone of ${repo}` : `has origin ${url}`;
    return [`this clone ${is}: releases run from a clone of ${REPO} (git clone https://github.com/${REPO}.git), on an up-to-date main`];
  }
  const problems: string[] = [];
  const branch = await git(["symbolic-ref", "--short", "-q", "HEAD"]);
  const name = branch.stdout.trim();
  if (branch.code !== 0 || !name) {
    const at = (await git(["rev-parse", "--short", "HEAD"])).stdout.trim();
    problems.push(`this clone is on no branch (detached HEAD${at ? ` at ${at}` : ""}): run git switch main && git pull --ff-only`);
  } else if (name !== "main") problems.push(`this clone is on branch ${name}, not main: run git switch main && git pull --ff-only`);

  const status = await git(["status", "--porcelain"]);
  if (status.code !== 0) problems.push(`git status failed (${why(status)}): run this from your clone of taskbox`);
  else {
    const files = status.stdout.split("\n").filter(Boolean).map((l) => l.slice(3));
    if (files.length) {
      const shown = files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
      problems.push(`uncommitted changes in: ${shown}: commit or stash them first (git status lists them)`);
    }
  }

  if (name !== "main") return problems;
  // Before this fetch: origin/main already ahead of main means an earlier pull fetched it and never moved main.
  const earlier = Number((await git(["rev-list", "--count", "HEAD..origin/main"])).stdout.trim()) > 0;
  const fetch = await git(["fetch", "--quiet", "origin", "main"]);
  if (fetch.code !== 0) {
    problems.push(`git fetch origin main failed (${why(fetch)}): check the network and git remote -v, then run this again`);
    return problems;
  }
  const counts = await git(["rev-list", "--left-right", "--count", "HEAD...origin/main"]);
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
  if (counts.code !== 0 || ahead === undefined || behind === undefined || Number.isNaN(ahead) || Number.isNaN(behind)) {
    problems.push(`main couldn't be compared with origin/main (${why(counts)}): run git pull --ff-only, then this again`);
  } else if (ahead && behind) {
    problems.push(`main and origin/main have diverged (${plural(ahead, "commit")} ahead, ${behind} behind): main changes only by PR, so keep your commits on a branch (git branch my-work), then run git reset --keep origin/main`);
  } else if (ahead) {
    problems.push(`${plural(ahead, "commit")} ahead of origin/main: main changes only by PR, so keep them on a branch (git branch my-work), then run git reset --keep origin/main`);
  } else if (behind && earlier) problems.push(`${plural(behind, "commit")} behind origin/main, and your last pull didn't finish (another fetch may have cut it short): run git pull --ff-only again`);
  else if (behind) problems.push(`${plural(behind, "commit")} behind origin/main: run git pull --ff-only`);
  return problems;
}

// The git a script runs it with: Apple's, in the clone the script is in.
export const cloneGit =
  (root: string): Git =>
  async (args) => {
    const p = Bun.spawn(["/usr/bin/git", "-C", root, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };

// True when the script may go on: the clone is fine, or warnOnly (a --check or --dry-run) and it says so.
export async function cloneReady(git: Git, out: (l: string) => void, warnOnly: boolean): Promise<boolean> {
  out("checking this clone is an up-to-date main");
  const problems = await cloneProblems(git);
  if (!problems.length) return true;
  for (const p of problems) out(`  ${warnOnly ? "WARNING" : "FAILED"} ${p}`);
  out(warnOnly ? "  a real run would stop here: release only from an up-to-date main." : "Nothing was changed. Release only from an up-to-date main.");
  return warnOnly;
}

// Run first in each script's main: exits 1 when the clone isn't ready and this isn't a --check or --dry-run.
export async function guardClone(warnOnly: boolean, root = join(import.meta.dir, "..")): Promise<void> {
  if (!(await cloneReady(cloneGit(root), (l) => console.log(l), warnOnly))) process.exit(1);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] && args[0] !== "--check")) {
    console.log("usage: bun release/clone.ts [--check]   (stop unless this clone is an up-to-date main; --check only warns)");
    process.exit(2);
  }
  await guardClone(args[0] === "--check");
}
