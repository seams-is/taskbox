// Cancelling a release before it's published: bun release/cancel.ts VERSION [--dry-run], run by the owner in Terminal
// from a clone. It reads where VERSION is (its tag here and on GitHub, its release.yml run, its draft, any open feed
// PR on the release channel), refuses one that is published or served (that is bun release/rollback.ts), and once
// the owner presses Enter undoes the rest: stops the run and waits for it to end, deletes the draft, deletes the tag
// on GitHub and here, and closes the feed PR unmerged. The next merge to main, or release-on-merge.yml run by hand
// (RERUN), then tags VERSION again unless a PR set another version. Each step reads what is there first, so running
// it again, or after a Ctrl-C, finishes the job. --dry-run says what it would do.
import { bundleVersion, REPO } from "./appcast.ts";
import { CHANNEL, channelFeed, feedPRs, offers } from "./channel.ts";
import { confirm, type Run, spawn, Stop } from "./publish.ts";
import { cloneGit, guardClone } from "./clone.ts";
import { RERUN } from "./gate.ts";
import { join } from "node:path";

export interface Deps {
  gh(args: string[]): Promise<Run>;
  git(args: string[]): Promise<Run>; // in this clone
  out(line: string): void;
  ask(q: string): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
}

const lastLine = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;
const access = `Check gh is logged in with access to ${REPO} and ${CHANNEL} (gh auth status), then run this again.`;
async function gh(d: Deps, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`${what} (${lastLine(r)}). ${access}`);
  return r.stdout.trim();
}
const notFound = (r: Run) => /HTTP 404|release not found/i.test(r.stderr);

interface ReleaseRun {
  id: string;
  status: string;
  conclusion: string;
}
interface State {
  local?: string; // the tag's commit in this clone
  remote?: string; // and on GitHub
  runs: ReleaseRun[];
  release?: { draft: boolean; assets: number };
  served: boolean; // the channel's main offers VERSION
  prs: { number: number; url: string }[]; // open feed PRs that put VERSION up
}

// The release runs not finished: release-on-merge.yml runs one at a time (its concurrency group), so these are the
// run releasing VERSION and any waiting behind it, which would tag VERSION again once its tag is deleted.
async function runs(d: Deps): Promise<ReleaseRun[]> {
  const lines = await gh(d, ["run", "list", "--repo", REPO, "--workflow", "release-on-merge.yml", "--limit", "20", "--json", "databaseId,status,conclusion", "--jq", '.[] | select(.status != "completed") | [.databaseId, .status, .conclusion] | @tsv'], "the release runs couldn't be listed");
  return lines
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [id, status, conclusion] = l.split("\t");
      return { id: id!, status: status!, conclusion: conclusion ?? "" };
    });
}
const active = (rs: ReleaseRun[]) => rs.filter((r) => r.status !== "completed");

async function release(d: Deps, tag: string): Promise<State["release"]> {
  const r = await d.gh(["release", "view", tag, "--repo", REPO, "--json", "isDraft,assets"]);
  if (r.code !== 0) {
    if (notFound(r)) return undefined;
    throw new Stop(`the release ${tag} couldn't be read (${lastLine(r)}). ${access}`);
  }
  const v = JSON.parse(r.stdout) as { isDraft: boolean; assets: unknown[] };
  return { draft: v.isDraft, assets: v.assets.length };
}

async function remoteTag(d: Deps, tag: string): Promise<string | undefined> {
  const r = await d.gh(["api", `repos/${REPO}/git/ref/tags/${tag}`, "--jq", ".object.sha"]);
  if (r.code === 0) return r.stdout.trim();
  if (notFound(r)) return undefined;
  throw new Stop(`the tag ${tag} on GitHub couldn't be read (${lastLine(r)}). ${access}`);
}

async function localTag(d: Deps, tag: string): Promise<string | undefined> {
  const r = await d.git(["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

// Where VERSION is, each part said as it is read. Changes nothing.
export async function where(d: Deps, version: string): Promise<State> {
  const tag = `v${version}`;
  d.out(`reading ${tag} on ${REPO}, ${CHANNEL} and in this clone`);
  const local = await localTag(d, tag);
  const remote = await remoteTag(d, tag);
  const short = (s?: string) => (s ? `at ${s.slice(0, 7)}` : "none");
  d.out(`  tag: on GitHub ${short(remote)}, in this clone ${short(local)}`);
  const rs = await runs(d);
  d.out(`  release run: ${rs.length ? rs.map((r) => `${r.id} ${r.status.replace("_", " ")}`).join(", ") : "none running"}`);
  const rel = await release(d, tag);
  d.out(`  release: ${!rel ? "none" : rel.draft ? `a draft with ${rel.assets} file${rel.assets === 1 ? "" : "s"}` : "published"}`);
  const f = await channelFeed(d);
  if ("problem" in f) throw new Stop(`${f.problem}. Nothing was changed.`);
  const served = offers(f.feed, version);
  const p = await feedPRs(d, version);
  if ("problem" in p) throw new Stop(`${p.problem}. Nothing was changed.`);
  d.out(`  feed: ${CHANNEL} ${served ? "serves" : "doesn't serve"} ${version}; open feed PRs for it: ${p.prs.map((x) => x.url).join(", ") || "none"}`);
  return { local, remote, runs: rs, release: rel, served, prs: p.prs };
}

// Stops each run and waits until it has ended: a run still going could make the draft again once it's deleted.
async function stop(d: Deps, ids: string[]): Promise<void> {
  for (const id of ids) {
    d.out(`stopping the release run ${id}`);
    const status = async () => gh(d, ["run", "view", id, "--repo", REPO, "--json", "status", "--jq", ".status"], `the release run ${id} couldn't be read`);
    const c = await d.gh(["run", "cancel", id, "--repo", REPO]);
    if (c.code !== 0 && (await status()) !== "completed") throw new Stop(`the release run ${id} couldn't be cancelled (${lastLine(c)}). Nothing else was changed. ${access}`);
    let done = false;
    for (let i = 0; i < 36 && !done; i++) {
      done = (await status()) === "completed";
      if (done) break;
      // Cancelling waits for the step that runs; past 90 seconds, force it (GitHub's force-cancel).
      if (i === 18) await d.gh(["run", "cancel", id, "--repo", REPO, "--force"]);
      await d.sleep(5_000);
    }
    if (!done) throw new Stop(`the release run ${id} hasn't stopped after 3 minutes: see https://github.com/${REPO}/actions/runs/${id}. Run this again once it has ended.`);
    d.out(`  the release run ${id} has ended`);
  }
}

async function undo(d: Deps, version: string, s: State): Promise<void> {
  const tag = `v${version}`;
  await stop(d, active(s.runs).map((r) => r.id));

  // Read again: a run that just ended may have made the draft after it was first read.
  const rel = await release(d, tag);
  if (rel && !rel.draft) throw new Stop(`${tag} is published now: it isn't cancelled. To pull it: bun release/rollback.ts ${version}`);
  if (rel) {
    d.out(`deleting the draft ${tag} and its files`);
    const r = await d.gh(["release", "delete", tag, "--repo", REPO, "--yes"]);
    if (r.code !== 0 && (await release(d, tag))) throw new Stop(`the draft ${tag} couldn't be deleted (${lastLine(r)}). ${access}`);
  }

  if (await remoteTag(d, tag)) {
    d.out(`deleting the tag ${tag} on GitHub`);
    const r = await d.gh(["api", "-X", "DELETE", `repos/${REPO}/git/refs/tags/${tag}`]);
    if (r.code !== 0 && (await remoteTag(d, tag))) {
      const rules = /rule/i.test(r.stderr) ? ` ${REPO}'s tag ruleset lets only someone who may bypass it (an admin) delete a v* tag: run this as one.` : ` ${access}`;
      throw new Stop(`GitHub didn't delete the tag ${tag} (${lastLine(r)}).${rules}`);
    }
  }

  if (await localTag(d, tag)) {
    d.out(`deleting the tag ${tag} in this clone`);
    const r = await d.git(["tag", "-d", tag]);
    if (r.code !== 0) throw new Stop(`git tag -d ${tag} failed (${lastLine(r)}): run it yourself, then this again.`);
  }

  for (const p of s.prs) {
    d.out(`closing ${p.url} without merging`);
    const r = await d.gh(["pr", "close", String(p.number), "--repo", CHANNEL, "--delete-branch", "--comment", `${tag} was cancelled before it was published (bun release/cancel.ts ${version}).`]);
    if (r.code !== 0) throw new Stop(`${p.url} couldn't be closed (${lastLine(r)}). Close it without merging yourself, or run this again.`);
  }

  // A run that started late would tag VERSION again, or fail at its draft (gh release create --verify-tag): stop it.
  await stop(d, active(await runs(d)).map((r) => r.id));
}

export async function cancel(d: Deps, version: string, dryRun: boolean): Promise<number> {
  try {
    version = version.replace(/^v/, "");
    try {
      bundleVersion(version);
    } catch {
      throw new Stop(`${version} isn't a release version: give X.Y.Z or X.Y.Z-rc.N`);
    }
    const tag = `v${version}`;
    const s = await where(d, version);
    if ((s.release && !s.release.draft) || s.served) throw new Stop(`${tag} is ${s.release && !s.release.draft ? "published" : `served by ${CHANNEL}`}, so it can't be cancelled; nothing was changed. To pull it: bun release/rollback.ts ${version}`);
    const todo = [
      ...active(s.runs).map((r) => `stop the release run ${r.id} (${r.status.replace("_", " ")}) and wait for it to end`),
      ...(s.release ? [`delete the draft ${tag} and its ${s.release.assets} files`] : []),
      ...(s.remote ? [`delete the tag ${tag} on GitHub`] : []),
      ...(s.local ? [`delete the tag ${tag} in this clone`] : []),
      ...s.prs.map((p) => `close ${p.url} without merging`),
    ];
    d.out("");
    if (!todo.length) {
      d.out(`nothing to cancel: ${tag} has no tag, run, draft or feed PR left. To release it: ${RERUN}`);
      return 0;
    }
    d.out(`Cancelling ${tag}:`);
    todo.forEach((t, i) => d.out(`  ${i + 1}. ${t}`));
    d.out(`Then the next merge to main tags ${version} again, unless a PR sets another version; or run: ${RERUN}`);
    if (dryRun) {
      d.out("dry run: nothing was changed");
      return 0;
    }
    await confirm(d.ask, `cancel ${tag} as above`, "stopped: nothing was changed");
    await undo(d, version, s);
    d.out(`cancelled ${tag}: nothing of it is left. The next merge to main tags ${version} again, unless it sets another version. To release it now: ${RERUN}`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const version = args.find((a) => !a.startsWith("--"));
  if (!version || args.length > (dryRun ? 2 : 1)) {
    console.log("usage: bun release/cancel.ts VERSION [--dry-run]   (abandon a release that isn't published: stop its run, delete its draft and tag)");
    process.exit(2);
  }
  await guardClone(dryRun);
  process.exitCode = await cancel(
    {
      gh: (a) => spawn(["gh", ...a]),
      git: cloneGit(join(import.meta.dir, "..")),
      out: (l) => console.log(l),
      ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
      sleep: (ms) => Bun.sleep(ms),
    },
    version,
    dryRun,
  );
}
