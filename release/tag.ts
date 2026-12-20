// Starting a release: bun release/tag.ts VERSION [--dry-run], run by the owner in Terminal once the release PR
// (SHELL_VERSION in src/shell/service.ts set to VERSION) is merged. It checks main's head is that version, that every
// check on that commit passed (or, while main's own still run, on the PR commit it merged with exactly the same files)
// and that the tag is new; once the owner presses Enter it tags main's head vVERSION on GitHub, which starts
// release.yml, then follows that run live. What comes next: bun release/publish.ts VERSION.
import { bundleVersion, REPO } from "./appcast.ts";
import { confirm, type Run, spawn, Stop } from "./publish.ts";
import { guardClone } from "./clone.ts";

export interface Deps {
  gh(args: string[]): Promise<Run>; // stdout and stderr captured
  watch(args: string[]): Promise<number>; // gh with its output live on this Terminal
  out(line: string): void;
  ask(q: string): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
}

const lastLine = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;
export async function ghOut(d: Pick<Deps, "gh">, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`${what} (${lastLine(r)}). Check gh is logged in with access to ${REPO} (gh auth status), then run this again.`);
  return r.stdout.trim();
}

export const versionAt = (serviceTs: string) => /^export const SHELL_VERSION = "(.*)";$/m.exec(serviceTs)?.[1];

interface CheckRun { name: string; status: string; conclusion: string }
// The latest run of each check on a commit (the API's default filter).
async function checksOn(d: Pick<Deps, "gh">, sha: string): Promise<CheckRun[]> {
  const lines = await ghOut(d, ["api", "--paginate", `repos/${REPO}/commits/${sha}/check-runs?per_page=100`, "--jq", '.check_runs[] | [.name, .status, (.conclusion // "")] | @tsv'], `the checks on ${sha.slice(0, 7)} couldn't be read`);
  return lines.split("\n").filter(Boolean).map((l) => {
    const [name, status, conclusion] = l.split("\t");
    return { name: name!, status: status!, conclusion: conclusion ?? "" };
  });
}
const passed = (r: CheckRun) => r.status === "completed" && ["success", "skipped", "neutral"].includes(r.conclusion);

// When main's head is the merge commit of a PR whose last commit has exactly the same files (same tree), and every
// check on that commit passed, including every check running on main, those results stand for main's: the PR, or
// undefined to wait for main's own.
async function passedPR(d: Pick<Deps, "gh">, sha: string, onMain: CheckRun[]): Promise<{ number: number; head: string } | undefined> {
  const [tree, parents = ""] = (await ghOut(d, ["api", `repos/${REPO}/git/commits/${sha}`, "--jq", '[.tree.sha, (.parents | map(.sha) | join(" "))] | @tsv'], `the commit ${sha.slice(0, 7)} couldn't be read`)).split("\t");
  const head = parents.split(" ").filter(Boolean);
  if (head.length !== 2 || !tree) return undefined;
  const pulls = await ghOut(d, ["api", `repos/${REPO}/commits/${sha}/pulls`, "--jq", '.[] | [.number, .head.sha, .base.ref, (.merged_at // "")] | @tsv'], `the PR merged as ${sha.slice(0, 7)} couldn't be read`);
  const pr = pulls.split("\n").map((l) => l.split("\t")).find(([, h, base, merged]) => h === head[1] && base === "main" && merged);
  if (!pr) return undefined;
  const headTree = await ghOut(d, ["api", `repos/${REPO}/git/commits/${head[1]}`, "--jq", ".tree.sha"], `the commit ${head[1]!.slice(0, 7)} couldn't be read`);
  if (headTree !== tree) return undefined;
  const onPR = await checksOn(d, head[1]!);
  if (!onPR.length || !onPR.every(passed)) return undefined;
  const names = new Set(onPR.map((r) => r.name));
  if (!onMain.every((r) => names.has(r.name))) return undefined;
  return { number: Number(pr[0]), head: head[1]! };
}

// main's head, checked: its version, its checks, a tag not used yet; or the tag an earlier run made at main's head,
// not published yet, whose run is followed again (tagged). Changes nothing.
export async function ready(d: Deps, version: string): Promise<{ sha: string; tagged: boolean }> {
  try {
    bundleVersion(version);
  } catch {
    throw new Stop(`${version} isn't a release version: give X.Y.Z or X.Y.Z-rc.N`);
  }
  const tag = `v${version}`;
  d.out(`reading main on ${REPO}`);
  const sha = await ghOut(d, ["api", `repos/${REPO}/git/ref/heads/main`, "--jq", ".object.sha"], "main couldn't be read");
  const file = await ghOut(d, ["api", `repos/${REPO}/contents/src/shell/service.ts?ref=${sha}`, "--jq", ".content"], "src/shell/service.ts couldn't be read");
  const at = versionAt(Buffer.from(file, "base64").toString("utf8"));
  if (at !== version) throw new Stop(`main's head (${sha.slice(0, 7)}) is ${at ?? "no version"}, not ${version}. Merge the PR that sets SHELL_VERSION in src/shell/service.ts to ${version}, then run this again.`);
  d.out(`  main is ${sha.slice(0, 7)}, version ${version}`);
  const has = await d.gh(["api", `repos/${REPO}/git/ref/tags/${tag}`, "--jq", ".object.sha"]);
  if (has.code === 0) {
    const at = has.stdout.trim();
    if (at !== sha) throw new Stop(`${tag} exists already, at ${at.slice(0, 7)}, not main's head. If it isn't published, bun release/cancel.ts ${version} removes it and its draft; then run this again. If it is, set the next version in a PR; to pull ${tag}, run bun release/rollback.ts ${version}.`);
    const rel = await d.gh(["release", "view", tag, "--repo", REPO, "--json", "isDraft", "--jq", ".isDraft"]);
    if (rel.code !== 0 && !/release not found/i.test(rel.stderr)) throw new Stop(`the release ${tag} couldn't be read (${lastLine(rel)}). Check gh is logged in with access to ${REPO} (gh auth status), then run this again.`);
    if (rel.code === 0 && rel.stdout.trim() === "false") throw new Stop(`${tag} is published already. A version is released once: set the next one in a PR. To pull ${tag}, run bun release/rollback.ts ${version}.`);
    d.out(`  ${tag} is tagged at main's head already (an earlier run), not published: following its release run`);
    return { sha, tagged: true };
  }
  d.out(`checking every check on ${sha.slice(0, 7)} passed`);
  const runs = await checksOn(d, sha);
  if (!runs.length) throw new Stop(`${sha.slice(0, 7)} has no checks yet. Wait for CI on main, then run this again.`);
  const failed = runs.filter((r) => r.status === "completed" && !passed(r)).map((r) => `${r.name} (${r.conclusion})`);
  if (failed.length) throw new Stop(`checks didn't pass on ${sha.slice(0, 7)}: ${failed.join(", ")}. Fix main first.`);
  const waiting = runs.filter((r) => r.status !== "completed").map((r) => r.name);
  if (waiting.length) {
    const pr = await passedPR(d, sha, runs);
    if (!pr) throw new Stop(`checks still running on ${sha.slice(0, 7)}: ${waiting.join(", ")}. Run this again once they finish.`);
    d.out(`  main's files match PR #${pr.number}'s last commit (${pr.head.slice(0, 7)}), which passed every check`);
    return { sha, tagged: false };
  }
  d.out(`  ${runs.length} checks passed`);
  return { sha, tagged: false };
}

export async function tag(d: Deps, version: string, dryRun: boolean): Promise<number> {
  try {
    const { sha, tagged } = await ready(d, version);
    const tag = `v${version}`;
    if (dryRun) {
      d.out(tagged ? `dry run: would follow ${tag}'s release run; nothing was changed` : `dry run: would tag ${sha.slice(0, 7)} ${tag}, which starts release.yml; nothing was changed`);
      return 0;
    }
    // The runs a tag of this name had before (one cancelled, then tagged again) aren't this one's.
    const list = async () => (await ghOut(d, ["run", "list", "--repo", REPO, "--workflow", "release.yml", "--branch", tag, "--limit", "20", "--json", "databaseId", "--jq", ".[].databaseId"], "the release runs couldn't be listed")).split("\n").filter(Boolean);
    const before = new Set(tagged ? [] : await list());
    if (!tagged) {
      d.out("");
      d.out(`Tagging ${sha.slice(0, 7)} (main's head) ${tag} starts release.yml, which builds, signs and notarizes a draft ${tag}. Nothing is published until bun release/publish.ts ${version}.`);
      await confirm(d.ask, `tag ${sha.slice(0, 7)} ${tag} and start the release run`, "stopped: nothing was tagged");
      d.out(`tagging ${sha.slice(0, 7)} ${tag}`);
      await ghOut(d, ["api", "-X", "POST", `repos/${REPO}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${sha}`], `${tag} couldn't be made`);
    }
    d.out("waiting for the release run to start");
    let id = "";
    for (let i = 0; i < 30 && !id; i++) {
      id = (await list()).find((r) => !before.has(r)) ?? "";
      if (!id) await d.sleep(2_000);
    }
    if (!id) throw new Stop(`${tag} is tagged, but no release run started within a minute. Look at https://github.com/${REPO}/actions/workflows/release.yml; once it has run, bun release/publish.ts ${version}. To start over: bun release/cancel.ts ${version}, then this again.`);
    d.out(`following the release run ${id} (Ctrl-C stops following, not the run: run this again to follow it, or bun release/cancel.ts ${version} to stop it)`);
    const code = await d.watch(["run", "watch", id, "--repo", REPO, "--exit-status", "--interval", "10"]);
    if (code !== 0) throw new Stop(`the release run ${id} didn't finish: gh run view ${id} --repo ${REPO} --log-failed says why. bun release/cancel.ts ${version} removes its tag and any draft; fix main by PR if need be, then tag ${version} again.`);
    d.out(`the draft ${tag} is ready. Next, in Terminal: bun release/publish.ts ${version}`);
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
    console.log("usage: bun release/tag.ts VERSION [--dry-run]   (tag main's head vVERSION, which starts the release run, and follow it)");
    process.exit(2);
  }
  await guardClone(dryRun);
  process.exitCode = await tag(
    {
      gh: (a) => spawn(["gh", ...a]),
      watch: (a) => Bun.spawn(["gh", ...a], { stdio: ["inherit", "inherit", "inherit"] }).exited,
      out: (l) => console.log(l),
      ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
      sleep: (ms) => Bun.sleep(ms),
    },
    version,
    dryRun,
  );
}
