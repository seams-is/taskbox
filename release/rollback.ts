// Rolling back a bad release: bun release/rollback.ts VERSION [--dry-run], run by the owner in Terminal from a clone.
// Sparkle never installs an older version over a newer one, so a release is rolled back in two moves:
//   1. pulled. A draft is deleted with its tag (no Mac ever saw it). A published release goes back to a draft, so no
//      Mac and no person is offered it, and the release channel (channel.ts) serves again the feed of the release
//      before it. That feed was signed with the Sparkle key when it was published (publish.ts); this
//      checks its signature against the key the app pins before it is served, so it needs no key itself. It is put
//      up as it is (releases.ts publish; its withdraw is for releases stored on the channel, and taskbox's zips are
//      on GitHub), so running this again never goes back further. A Mac that
//      hasn't installed VERSION never will.
//   2. rolled forward. A Mac that installed VERSION keeps it until a newer version. This opens a PR, from main, that
//      reverts each change VERSION brought since the release before it and sets the next version. Merge it once CI
//      passes, which tags NEXT and builds its draft (release-on-merge.yml), then bun release/publish.ts NEXT.
// --dry-run reads and checks everything and says what it would do, and changes nothing.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleVersion, compare, FEED, feedSignedBy, itemsOf, pinnedKey, REPO } from "./appcast.ts";
import { byHand, CHANNEL, channelKeyProblem, putFeed } from "./channel.ts";
import { confirm, type Run, spawn, Stop, tempWork } from "./publish.ts";
import { versionAt } from "./gate.ts";
import { guardClone } from "./clone.ts";

export interface Deps {
  gh(args: string[]): Promise<Run>;
  git(args: string[], cwd: string): Promise<Run>;
  bun(args: string[]): Promise<Run>; // bun itself, running the release channel's releases.ts
  feed(url: string): Promise<string | undefined>; // what a feed URL serves now
  edKey: string | undefined; // app/Info.plist SUPublicEDKey in this clone
  root: string; // this clone
  work: string; // a temp folder, removed afterwards
  out(line: string): void;
  ask(q: string): Promise<string | undefined>;
}

const lastLine = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;
async function ghOut(d: Pick<Deps, "gh">, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`${what} (${lastLine(r)}). Check gh is logged in with access to ${REPO} (gh auth status), then run this again.`);
  return r.stdout.trim();
}
const VERSION = /^v?((0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(-rc\.[1-9][0-9]{0,3})?)$/;
// The version after VERSION that no tag has: the next candidate of a candidate, the next patch of a release.
export function nextVersion(version: string, taken: Set<string>): string {
  let v = version;
  do {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(v)!;
    v = m[4] ? `${m[1]}.${m[2]}.${m[3]}-rc.${Number(m[4]) + 1}` : `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  } while (taken.has(v));
  return v;
}

async function git(d: Deps, args: string[], cwd: string, what: string): Promise<string> {
  const r = await d.git(args, cwd);
  if (r.code !== 0) throw new Stop(`${what}: ${(r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `git exited ${r.code}`}`);
  return r.stdout.trim();
}

interface Plan {
  tag: string;
  draft: boolean;
  good?: { version: string; feed: string }; // the release before it whose signed feed is served again
  next?: string; // the roll-forward's version
  changes: { sha: string; subject: string }[]; // what VERSION brought since good, newest first
}

// Reads and checks everything. Changes nothing.
export async function plan(d: Deps, version: string): Promise<Plan> {
  const tag = `v${version}`;
  d.out(`reading ${tag} on ${REPO}`);
  const view = await d.gh(["release", "view", tag, "--repo", REPO, "--json", "isDraft"]);
  if (view.code !== 0) throw new Stop(`there's no release ${tag} on ${REPO}. gh release list --repo ${REPO} lists them.`);
  const draft = (JSON.parse(view.stdout) as { isDraft: boolean }).isDraft;
  if (draft) return { tag, draft, changes: [] };

  const tags = (await ghOut(d, ["release", "list", "--repo", REPO, "--exclude-drafts", "--limit", "200", "--json", "tagName", "--jq", ".[].tagName"], "the releases couldn't be listed"))
    .split("\n")
    .map((t) => VERSION.exec(t.trim())?.[1])
    .filter((v): v is string => !!v)
    .sort((a, b) => compare(b, a));
  if (tags[0] !== version) throw new Stop(`v${tags[0]} is newer than ${tag}, and it is the one Macs are offered. Roll it back first (bun release/rollback.ts ${tags[0]}), then this.`);
  let good: Plan["good"];
  for (const v of tags.slice(1)) {
    const a = JSON.parse(await ghOut(d, ["release", "view", `v${v}`, "--repo", REPO, "--json", "assets"], `v${v} couldn't be read`)) as { assets: { name: string }[] };
    if (!a.assets.some((x) => x.name === "appcast.xml")) continue;
    const dir = join(d.work, `v${v}`);
    mkdirSync(dir, { recursive: true });
    await ghOut(d, ["release", "download", `v${v}`, "--repo", REPO, "--pattern", "appcast.xml", "--dir", dir], `v${v}'s appcast.xml couldn't be downloaded`);
    const feed = readFileSync(join(dir, "appcast.xml"), "utf8");
    if (!d.edKey) throw new Stop("app/Info.plist in this clone pins no Sparkle key (SUPublicEDKey). Pull main, then run this again.");
    if (!feedSignedBy(Buffer.from(feed), d.edKey)) throw new Stop(`v${v}'s appcast.xml isn't signed by the Sparkle key the app pins, so no Mac would take it. Nothing was changed; report this.`);
    if (itemsOf(feed).has(bundleVersion(version))) throw new Stop(`v${v}'s appcast.xml offers ${version}, which it can't: it is older. Nothing was changed; report this.`);
    good = { version: v, feed };
    break;
  }
  if (!good) {
    d.out(`  no release before ${tag} has a Sparkle feed, so no Mac that updates with Sparkle is behind it: pulling it is all there is to do`);
    return { tag, draft, changes: [] };
  }
  d.out(`  the release before it is v${good.version}: its feed is signed by the pinned key`);
  const channel = await channelKeyProblem(d, d.edKey!);
  if (channel) throw new Stop(`${channel}. Nothing was changed.`);

  d.out(`reading what ${tag} brought since v${good.version}`);
  await git(d, ["fetch", "--quiet", "origin", "main", "--tags"], d.root, "this clone couldn't fetch main and the tags from origin");
  const log = await git(d, ["log", "--first-parent", "--format=%H%x09%s", `v${good.version}..${tag}`], d.root, `v${good.version}..${tag} couldn't be read`);
  const changes = log.split("\n").filter(Boolean).map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) }));
  const taken = new Set((await git(d, ["tag", "--list", "v*"], d.root, "the tags couldn't be listed")).split("\n").map((t) => t.trim().slice(1)));
  return { tag, draft, good, next: nextVersion(version, taken), changes };
}

function show(d: Deps, version: string, p: Plan): void {
  d.out("");
  if (p.draft) {
    d.out(`${p.tag} is a draft, so no Mac has seen it. Rolling it back deletes the draft and its tag; ${version} can then be tagged again.`);
    return;
  }
  d.out(`Rolling back ${p.tag}:`);
  d.out(`  1. ${p.tag} goes back to a draft: nothing offers it any more.`);
  if (!p.good) return;
  d.out(`  2. ${FEED} (a PR to ${CHANNEL}) serves v${p.good.version}'s signed feed again: a Mac that hasn't installed ${version} never will.`);
  d.out(`  3. A PR from main, rollback/v${p.next}, reverts what ${p.tag} brought since v${p.good.version} and sets the version to ${p.next}:`);
  for (const c of p.changes) d.out(`       ${c.sha.slice(0, 7)} ${c.subject}`);
  d.out(`     Macs that installed ${version} keep it until ${p.next} is released.`);
}

async function pull(d: Deps, p: Plan): Promise<void> {
  if (p.draft) {
    d.out(`deleting the draft ${p.tag} and its tag`);
    await ghOut(d, ["release", "delete", p.tag, "--repo", REPO, "--yes", "--cleanup-tag"], `the draft ${p.tag} couldn't be deleted`);
    return;
  }
  d.out(`making ${p.tag} a draft again`);
  await ghOut(d, ["release", "edit", p.tag, "--repo", REPO, "--draft=true"], `${p.tag} couldn't be made a draft`);
  if (!p.good) return;
  const good = p.good;
  if ((await d.feed(FEED)) === good.feed) return d.out(`  ${FEED} serves v${good.version}'s feed already`);
  d.out(`serving v${good.version}'s feed again on ${CHANNEL}: a PR that merges itself once its CI has checked the signature, then deploys. This waits until releases.seams.is serves it (up to ~30 minutes)`);
  const put = await putFeed(d, join(d.work, `v${good.version}`, "appcast.xml"));
  if ("problem" in put) return d.out(`  FAILED ${CHANNEL} didn't take v${good.version}'s feed: ${put.problem}. Put it up by hand: ${byHand(`v${good.version}`, REPO)}`);
  if (put.url) d.out(`  PR: ${put.url}`);
  // releases.ts returns once its change is live, but reuses any earlier PR for the same feed, merged or not.
  if ((await d.feed(FEED)) === good.feed) return d.out(`  ${FEED} is v${good.version}'s signed feed again`);
  d.out(`  FAILED ${FEED} doesn't serve v${good.version}'s feed, though ${CHANNEL}'s releases.ts said it is live (it reuses an earlier PR for the same feed, even a merged one). Report this to ${CHANNEL}.`);
}

async function forward(d: Deps, version: string, p: Plan): Promise<void> {
  if (!p.good || !p.next) return;
  const dir = join(d.work, "forward");
  const branch = `rollback/v${p.next}`;
  d.out(`making ${branch} from origin/main in a temp worktree`);
  await git(d, ["worktree", "add", "--quiet", "--detach", dir, "origin/main"], d.root, "the temp worktree couldn't be made");
  try {
    for (const c of p.changes) {
      d.out(`  reverting ${c.sha.slice(0, 7)} ${c.subject}`);
      const parents = (await git(d, ["rev-list", "--parents", "-n", "1", c.sha], dir, `${c.sha} couldn't be read`)).split(" ").length - 1;
      const r = await d.git(["revert", "--no-edit", ...(parents > 1 ? ["-m", "1"] : []), c.sha], dir);
      if (r.code !== 0) {
        await d.git(["revert", "--abort"], dir);
        throw new Stop(`reverting ${c.sha.slice(0, 7)} (${c.subject}) conflicts with what main has changed since, so no PR was opened. ${p.tag} is pulled; make the roll-forward PR by hand (git revert, then SHELL_VERSION ${p.next}).`);
      }
    }
    const svc = join(dir, "src", "shell", "service.ts");
    const text = readFileSync(svc, "utf8");
    if (!versionAt(text)) throw new Stop("src/shell/service.ts has no SHELL_VERSION line. This is a bug in release/rollback.ts: report it.");
    writeFileSync(svc, text.replace(/^export const SHELL_VERSION = ".*";$/m, `export const SHELL_VERSION = "${p.next}";`));
    await git(d, ["commit", "--quiet", "-am", `release: ${p.next}, rolling ${version} back to ${p.good.version}`], dir, "the version change couldn't be committed");
    d.out(`pushing ${branch}`);
    await git(d, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], dir, `${branch} couldn't be pushed`);
  } finally {
    await d.git(["worktree", "remove", "--force", dir], d.root);
  }
  const body = [`Rolls ${version} back: reverts what v${version} brought since v${p.good.version}, and sets the version to ${p.next}.`, "", ...p.changes.map((c) => `- ${c.sha.slice(0, 7)} ${c.subject}`), "", `From \`bun release/rollback.ts ${version}\`. ${p.tag} is a draft again and the feed serves v${p.good.version}'s.`].join("\n");
  const url = await ghOut(d, ["pr", "create", "--repo", REPO, "--base", "main", "--head", branch, "--title", `release: ${p.next}, rolling ${version} back to ${p.good.version}`, "--body", body], "the PR couldn't be opened");
  d.out(`  PR: ${url}`);
  d.out(`Next: merge it once CI passes, which tags ${p.next} and builds its draft, then in Terminal: bun release/publish.ts ${p.next}. Macs on ${version} take ${p.next} by themselves.`);
}

export async function rollback(d: Deps, version: string, dryRun: boolean): Promise<number> {
  try {
    if (!VERSION.test(version)) throw new Stop(`${version} isn't a release version: give X.Y.Z or X.Y.Z-rc.N`);
    version = version.replace(/^v/, "");
    const p = await plan(d, version);
    show(d, version, p);
    if (dryRun) {
      d.out("dry run: nothing was changed");
      return 0;
    }
    await confirm(d.ask, `roll ${p.tag} back as above`, "stopped: nothing was changed");
    await pull(d, p);
    await forward(d, version, p);
    d.out(`rolled back ${p.tag}`);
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
    console.log("usage: bun release/rollback.ts VERSION [--dry-run]   (pull a bad release, put the feed back, and open the roll-forward PR)");
    process.exit(2);
  }
  await guardClone(dryRun);
  const root = join(import.meta.dir, "..");
  const plist = join(root, "app", "Info.plist");
  const work = tempWork("taskbox-rollback-");
  try {
    process.exitCode = await rollback(
      {
        gh: (a) => spawn(["gh", ...a]),
        git: async (a, cwd) => {
          const p = Bun.spawn(["/usr/bin/git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
          const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
          return { code, stdout, stderr };
        },
        bun: (a) => spawn([process.execPath, ...a], (l) => console.log(`  ${l}`)),
        feed: async (url) => {
          const r = await fetch(`${url}?t=${Date.now()}`, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
          return r?.ok ? await r.text() : undefined;
        },
        edKey: existsSync(plist) ? pinnedKey(readFileSync(plist, "utf8")) : undefined,
        root,
        work,
        out: (l) => console.log(l),
        ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
      },
      version,
      dryRun,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
