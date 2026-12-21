// Whether a commit on main is released: run by .github/workflows/release-on-merge.yml once CI passes on a push to
// main, or by hand there (workflow_dispatch, dry_run on by default). It reads SHELL_VERSION in src/shell/service.ts
// at the commit and decides: tag it vVERSION (the workflow then tags it and runs release.yml), skip (not a push to
// main of this repo that passed CI, a push that doesn't change the version, or the tag exists), or fail with what
// happened and what to do. Changes nothing.
// A push is released only if its commit changes SHELL_VERSION from the commit's first parent: on main that is the
// main it was merged onto, whichever way the PR was merged, and every commit has it, where a push's "before" can be
// all zeros or, after a force-push, a commit main no longer has. So a merge that doesn't set a new version never
// releases one: a version not tagged (cancelled, or a check that failed) is released by hand (RERUN), on main's head.
import { appendFileSync } from "node:fs";
import { bundleVersion, compare, REPO } from "./appcast.ts";

// The workflows that release, whose own checks on a commit aren't the commit's.
export const RELEASE_WORKFLOWS = [".github/workflows/release-on-merge.yml", ".github/workflows/release.yml"];
// The manual path: the same decision, every check included, on main's head, for a version not tagged yet.
export const RERUN = `gh workflow run release-on-merge.yml --repo ${REPO} --ref main -f dry_run=false`;

export const versionAt = (serviceTs: string) => /^export const SHELL_VERSION = "(.*)";$/m.exec(serviceTs)?.[1];

// What started the run: the workflow's github context, as release-on-merge.yml passes it.
export interface Trigger {
  event: string; // github.event_name: workflow_run or workflow_dispatch
  repo: string; // github.repository
  ref: string; // github.ref (workflow_dispatch: the branch it was run on)
  sha: string; // github.sha (workflow_dispatch: that branch's head)
  dryRun: boolean;
  run?: { headBranch: string; event: string; headRepo: string; conclusion: string; headSha: string }; // github.event.workflow_run
}

export interface Answer {
  status: number;
  body: unknown;
}
// GitHub's REST API, read-only: a path under https://api.github.com and its JSON (a file's raw text for contents).
export type Get = (path: string) => Promise<Answer>;

export type Decision = { action: "tag"; tag: string; sha: string; version: string; reason: string } | { action: "skip" | "fail"; reason: string; tag?: string; sha?: string };

type CheckRun = { name: string; status: string; conclusion: string | null; check_suite?: { id: number } | null };

export class GitHubError extends Error {}
async function read(get: Get, path: string, what: string, missing?: "ok"): Promise<Answer> {
  const a = await get(path);
  if (a.status === 200 || (missing && a.status === 404)) return a;
  throw new GitHubError(`${what} couldn't be read (GitHub answered ${a.status}). Run this workflow again; if it keeps failing, report it as a bug in release/gate.ts.`);
}
async function pages<T>(get: Get, path: string, key: string, what: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= 20; page++) {
    const a = await read(get, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, what);
    const items = (key ? (a.body as Record<string, T[]>)[key] : (a.body as T[])) ?? [];
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

// A commit is released once every check on it (but the release workflows' own) has finished, each a success,
// skipped or neutral, and there is at least one.
export function checksProblem(runs: CheckRun[], short: string): string | undefined {
  if (!runs.length) return `${short} has no checks yet. Once CI on main has run, run this again: ${RERUN}`;
  const waiting = runs.filter((r) => r.status !== "completed").map((r) => r.name);
  if (waiting.length) return `checks are still running on ${short}: ${waiting.join(", ")}. Once they finish, run this again: ${RERUN}`;
  const failed = runs.filter((r) => !["success", "skipped", "neutral"].includes(r.conclusion ?? "")).map((r) => `${r.name} (${r.conclusion ?? "no result"})`);
  if (failed.length) return `checks didn't pass on ${short}: ${failed.join(", ")}. Nothing was tagged. Fix main by PR, then once its checks pass run: ${RERUN}`;
}

export async function decide(get: Get, t: Trigger): Promise<Decision> {
  if (t.repo !== REPO) return { action: "skip", reason: `nothing to release: this is ${t.repo}, not ${REPO}.` };
  let sha: string;
  if (t.event === "workflow_run") {
    const r = t.run;
    if (!r) return { action: "fail", reason: "the workflow_run event has no workflow_run. This is a bug in release-on-merge.yml: report it." };
    const why = r.headRepo !== t.repo ? `it came from ${r.headRepo}, not ${t.repo}` : r.event !== "push" ? `CI ran for a ${r.event}, not a push` : r.headBranch !== "main" ? `CI ran on ${r.headBranch}, not main` : r.conclusion !== "success" ? `CI on main ended ${r.conclusion}` : "";
    if (why) return { action: "skip", reason: `nothing to release: ${why}.` };
    sha = r.headSha;
  } else if (t.event === "workflow_dispatch") {
    if (t.ref !== "refs/heads/main" && !t.dryRun) return { action: "fail", reason: `only main is released, not ${t.ref}. Run it on main, or with dry_run on.` };
    sha = t.sha;
  } else return { action: "fail", reason: `release-on-merge runs on CI's end or by hand, not on ${t.event}. This is a bug in release-on-merge.yml: report it.` };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { action: "fail", reason: `${sha} isn't a commit. This is a bug in release-on-merge.yml: report it.` };
  const short = sha.slice(0, 7);

  const file = await read(get, `repos/${REPO}/contents/src/shell/service.ts?ref=${sha}`, `src/shell/service.ts at ${short}`);
  const version = versionAt(String(file.body));
  if (!version) return { action: "fail", reason: `src/shell/service.ts at ${short} has no SHELL_VERSION line. Put it back by PR.`, sha };
  if (t.event === "workflow_run") {
    const commit = await read(get, `repos/${REPO}/commits/${sha}`, `the commit ${short}`);
    const parent = (commit.body as { parents?: { sha: string }[] }).parents?.[0]?.sha;
    if (parent) {
      const before = versionAt(String((await read(get, `repos/${REPO}/contents/src/shell/service.ts?ref=${parent}`, `src/shell/service.ts at ${parent.slice(0, 7)}`)).body));
      if (before === version) return { action: "skip", reason: `version unchanged: ${short} keeps SHELL_VERSION ${version} from its parent ${parent.slice(0, 7)}, so this push releases nothing. Only the commit that sets a new version is released; to release ${version} from main's head, run: ${RERUN}`, sha };
    }
  }
  try {
    bundleVersion(version);
  } catch {
    return { action: "fail", reason: `SHELL_VERSION at ${short} is ${version}, which isn't a release version (X.Y.Z or X.Y.Z-rc.N). Fix it by PR.`, sha };
  }
  const tag = `v${version}`;

  const ref = await read(get, `repos/${REPO}/git/ref/tags/${tag}`, `the tag ${tag}`, "ok");
  if (ref.status === 200) {
    const at = (ref.body as { object?: { sha?: string } }).object?.sha ?? "";
    return { action: "skip", reason: `${tag} exists already${at ? `, at ${at.slice(0, 7)}` : ""}: nothing to release at ${short}. To release a change, set the next version in a PR.`, tag, sha };
  }

  const released = (await pages<{ tag_name: string; draft: boolean }>(get, `repos/${REPO}/releases`, "", "the releases"))
    .filter((r) => !r.draft)
    .map((r) => r.tag_name.replace(/^v/, ""))
    .filter((v) => {
      try {
        return !!bundleVersion(v);
      } catch {
        return false;
      }
    })
    .sort((a, b) => compare(b, a));
  const latest = released[0];
  if (latest && compare(version, latest) <= 0) return { action: "fail", reason: `${version} at ${short} isn't above the latest release, ${latest}, so it can't be released. Set SHELL_VERSION in src/shell/service.ts above ${latest} in a PR.`, tag, sha };

  const ours = new Set((await pages<{ path: string; check_suite_id: number }>(get, `repos/${REPO}/actions/runs?head_sha=${sha}`, "workflow_runs", "the commit's workflow runs")).filter((r) => RELEASE_WORKFLOWS.includes(r.path.split("@")[0]!)).map((r) => r.check_suite_id));
  const runs = (await pages<CheckRun>(get, `repos/${REPO}/commits/${sha}/check-runs`, "check_runs", "the commit's checks")).filter((r) => !(r.check_suite && ours.has(r.check_suite.id)));
  const problem = checksProblem(runs, short);
  if (problem) return { action: "fail", reason: problem, tag, sha };

  return { action: "tag", tag, sha, version, reason: `${short} is ${version}, above ${latest ?? "no release yet"}, with no ${tag} tag, and its ${runs.length} checks passed.` };
}

if (import.meta.main) {
  const e = process.env;
  const token = e.GH_TOKEN ?? "";
  const get: Get = async (path) => {
    const r = await fetch(`https://api.github.com/${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: path.includes("/contents/") ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
    return { status: r.status, body: path.includes("/contents/") ? await r.text() : await r.json().catch(() => null) };
  };
  const trigger: Trigger = {
    event: e.EVENT ?? "",
    repo: e.REPOSITORY ?? "",
    ref: e.REF ?? "",
    sha: e.SHA ?? "",
    dryRun: e.DRY_RUN === "true",
    run: e.EVENT === "workflow_run" ? { headBranch: e.RUN_HEAD_BRANCH ?? "", event: e.RUN_EVENT ?? "", headRepo: e.RUN_HEAD_REPO ?? "", conclusion: e.RUN_CONCLUSION ?? "", headSha: e.RUN_HEAD_SHA ?? "" } : undefined,
  };
  let d: Decision;
  try {
    d = await decide(get, trigger);
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    d = { action: "fail", reason: err.message };
  }
  const doTag = d.action === "tag" && !trigger.dryRun;
  const line = d.action === "tag" ? (doTag ? `tagging ${d.sha.slice(0, 7)} ${d.tag}, then building its draft: ${d.reason}` : `dry run: would tag ${d.sha.slice(0, 7)} ${d.tag} and build its draft: ${d.reason} Nothing was tagged or built.`) : `${d.action === "skip" ? "skipped" : "failed"}: ${d.reason}${trigger.dryRun ? " (dry run)" : ""}`;
  console.log(`${d.action === "fail" ? "::error::" : "::notice::"}${line}`);
  if (e.GITHUB_STEP_SUMMARY) appendFileSync(e.GITHUB_STEP_SUMMARY, `### Release\n\n${line}\n`);
  if (e.GITHUB_OUTPUT) appendFileSync(e.GITHUB_OUTPUT, `tag=${doTag ? d.tag : ""}\nsha=${doTag ? d.sha : ""}\n`);
  process.exitCode = d.action === "fail" ? 1 : 0;
}
