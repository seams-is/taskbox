// Publishing a release: bun release/publish.ts VERSION, run by the owner in the Terminal app from an up-to-date
// clone. The release run leaves a draft: the zip and the pkg, signed with Developer ID and notarized, and appcast.xml
// with the new item unsigned. No Sparkle key is in CI; it is only in the owner's login Keychain. This checks the
// draft's app and pkg with Apple's own tools, shows the tag's commit and every PR merged since the last release,
// and once the owner presses Enter, signs the zip and the whole feed with Sparkle's sign_update (at its pin in
// versions.json), checks both against the key the app pins (app/Info.plist SUPublicEDKey), uploads the feed,
// publishes the draft and puts the feed up on the release channel (channel.ts). A Mac takes only a feed signed by
// that key (SURequireSignedFeed), so a GitHub token alone can't ship an update.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleVersion, feedProblem, feedSignedBy, fill, itemsOf, parseSignature, pinnedKey, REPO, signedBy } from "./appcast.ts";
import { byHand, CHANNEL, channelFeed, channelKeyProblem, feedPRs, offers, putFeed } from "./channel.ts";
import { RELEASE_REQUIREMENT, TEAM } from "../src/shell/update/app.ts";
import { guardClone } from "./clone.ts";

export type Run = { code: number; stdout: string; stderr: string };
export interface Deps {
  gh(args: string[]): Promise<Run>;
  tool(path: string, args: string[]): Promise<Run>; // Apple's own tools, by full path
  signUpdate(args: string[]): Promise<Run>; // Sparkle's sign_update at its pin: the key from the login Keychain
  bun(args: string[]): Promise<Run>; // bun itself, running the release channel's releases.ts
  edKey: string | undefined; // app/Info.plist SUPublicEDKey in this clone
  work: string;
  out(line: string): void;
  ask(q: string): Promise<string | undefined>;
}
export interface Draft {
  version: string;
  tag: string;
  dir: string;
  zip: string;
  pkg: string;
  feed: string;
  key: string;
}

export class Stop extends Error {}
class Published extends Stop {} // check() found the release published: publish() then sees its feed is up

// One key goes on: Enter. Ctrl-C stops; so does any typed answer, or no Terminal to answer in (ask gives undefined).
export async function confirm(ask: (q: string) => Promise<string | undefined>, action: string, stopped: string): Promise<void> {
  const a = await ask(`Press Enter to ${action}, or Ctrl-C to stop: `);
  if (a === undefined) throw new Stop(`${stopped}: there's no Terminal to confirm in. Run this in Terminal.`);
  if (a.trim() !== "") throw new Stop(`${stopped}: only Enter goes on`);
}
export const FEED_ASSET = "appcast.xml";
const CODESIGN = "/usr/bin/codesign";
const SPCTL = "/usr/sbin/spctl";
const STAPLER = "/usr/bin/stapler";
const DITTO = "/usr/bin/ditto";
const PLUTIL = "/usr/bin/plutil";
const PKGUTIL = "/usr/sbin/pkgutil";

const startOver = (v: string) => `To start over: bun release/cancel.ts ${v} deletes the draft and its tag, then bun release/tag.ts ${v}.`;
const lastLine = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;

async function ghOut(d: Deps, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`${what}: ${r.stderr.trim() || `gh exited ${r.code}`}`);
  return r.stdout;
}

async function must(d: Deps, version: string, path: string, args: string[], what: string): Promise<string> {
  const r = await d.tool(path, args);
  if (r.code !== 0) throw new Stop(`${what}: ${lastLine(r)}. Nothing was signed or published. ${startOver(version)}`);
  return r.stdout.trim();
}

// The draft, downloaded and checked, with the commit and the PRs it holds shown. Signs nothing.
export async function check(d: Deps, version: string): Promise<Draft> {
  try {
    bundleVersion(version);
  } catch {
    throw new Stop(`${version} isn't a release version: give X.Y.Z or X.Y.Z-rc.N`);
  }
  const key = d.edKey;
  if (!key) throw new Stop("app/Info.plist in this clone pins no Sparkle key (SUPublicEDKey). Pull main, then run this again.");
  d.out(`reading the key ${CHANNEL} pins for taskbox`);
  const channel = await channelKeyProblem(d, key);
  if (channel) throw new Stop(`${channel}. Nothing was signed or published.`);
  const tag = `v${version}`;
  const zipName = `Taskbox-${tag}.zip`;
  const pkgName = `Taskbox-${tag}.pkg`;
  d.out(`reading the draft ${tag}`);
  const view = JSON.parse(await ghOut(d, ["release", "view", tag, "--json", "isDraft,assets"], `there's no release ${tag}`)) as { isDraft: boolean; assets: { name: string }[] };
  if (!view.isDraft) throw new Published(`${tag} is published already: there's nothing to publish`);
  const names = view.assets.map((a) => a.name);
  for (const n of [zipName, pkgName, FEED_ASSET]) if (!names.includes(n)) throw new Stop(`${tag}'s draft has no ${n}. Start it over: bun release/cancel.ts ${version} deletes the draft and its tag, then bun release/tag.ts ${version}.`);
  const dir = join(d.work, "draft");
  mkdirSync(dir, { recursive: true });
  d.out(`downloading ${zipName}, ${pkgName} and ${FEED_ASSET}`);
  await ghOut(d, ["release", "download", tag, "--dir", dir, "--pattern", zipName, "--pattern", pkgName, "--pattern", FEED_ASSET], "the draft's files couldn't be downloaded");
  const draft: Draft = { version, tag, dir, zip: join(dir, zipName), pkg: join(dir, pkgName), feed: join(dir, FEED_ASSET), key };

  d.out("checking the app: Developer ID of taskbox's team, notarized, stapled, this version, pinning this key");
  const unpacked = join(d.work, "app");
  await must(d, version, DITTO, ["-x", "-k", draft.zip, unpacked], "the zip couldn't be unpacked");
  const app = join(unpacked, "Taskbox.app");
  await must(d, version, CODESIGN, ["--verify", "--strict", "-R", `=${RELEASE_REQUIREMENT}`, app], "the app isn't signed by taskbox's Developer ID team");
  await must(d, version, SPCTL, ["--assess", "--type", "execute", app], "Gatekeeper refuses the app");
  await must(d, version, STAPLER, ["validate", app], "the app has no notarization ticket stapled");
  const plist = join(app, "Contents", "Info.plist");
  const read = (k: string) => must(d, version, PLUTIL, ["-extract", k, "raw", "-o", "-", plist], `the app's Info.plist has no ${k}`);
  const short = await read("CFBundleShortVersionString");
  if (short !== version) throw new Stop(`the draft's app is ${short}, not ${version}. ${startOver(version)}`);
  if ((await read("SUPublicEDKey")) !== key) throw new Stop("the draft's app pins another Sparkle key than this clone's app/Info.plist. Pull main; if it still differs, delete the draft.");
  if ((await read("SURequireSignedFeed")) !== "true" || (await read("SUSignedFeedFailureExpirationInterval")) !== "0") throw new Stop("the draft's app doesn't require a signed feed (SURequireSignedFeed, SUSignedFeedFailureExpirationInterval 0). This is a bug to report.");

  d.out("checking the pkg: Developer ID Installer of taskbox's team, notarized, stapled");
  const sig = await must(d, version, PKGUTIL, ["--check-signature", draft.pkg], "the pkg isn't signed");
  if (!sig.includes(`Developer ID Installer:`) || !sig.includes(`(${TEAM})`)) throw new Stop(`the pkg isn't signed by taskbox's Developer ID Installer (${TEAM}). Delete the draft.`);
  await must(d, version, SPCTL, ["--assess", "--type", "install", draft.pkg], "Gatekeeper refuses the pkg");
  await must(d, version, STAPLER, ["validate", draft.pkg], "the pkg has no notarization ticket stapled");

  await showChanges(d, tag);
  return draft;
}

// The tag's commit, then each change on main since the last published release: a PR's number, title and author,
// or a commit that came by no PR. For the owner to spot anything they don't know.
async function showChanges(d: Deps, tag: string): Promise<void> {
  const head = (await ghOut(d, ["api", `repos/{owner}/{repo}/commits/${tag}`, "--jq", ".sha"], `${tag} can't be read`)).trim();
  const prev = (await ghOut(d, ["release", "list", "--exclude-drafts", "--limit", "1", "--json", "tagName", "--jq", '.[0].tagName // ""'], "the releases couldn't be listed")).trim();
  d.out(`${tag} is commit ${head}`);
  if (!prev) {
    d.out("no release is published yet, so there are no changes to list");
    return;
  }
  const base = (await ghOut(d, ["api", `repos/{owner}/{repo}/compare/${prev}...${tag}`, "--jq", ".merge_base_commit.sha"], `${prev} and ${tag} can't be compared`)).trim();
  const lines = await ghOut(d, ["api", "--paginate", `repos/{owner}/{repo}/compare/${prev}...${tag}?per_page=100`, "--jq", '.commits[] | [.sha, (.parents[0].sha // ""), (.commit.message | split("\\n")[0])] | @tsv'], `${prev} and ${tag} can't be compared`);
  const commits = new Map<string, { parent: string; subject: string }>();
  for (const l of lines.split("\n").filter(Boolean)) {
    const [s, parent, ...subject] = l.split("\t");
    commits.set(s!, { parent: parent!, subject: subject.join("\t") });
  }
  // main's own history (first parents): each one a PR's merge, or a commit pushed without one.
  const firsts: string[] = [];
  for (let s = head; s && s !== base && commits.has(s); s = commits.get(s)!.parent) firsts.push(s);
  const prs = JSON.parse(await ghOut(d, ["pr", "list", "--state", "merged", "--base", "main", "--limit", "500", "--json", "number,title,author,mergeCommit"], "the merged PRs couldn't be listed")) as { number: number; title: string; author: { login: string }; mergeCommit: { oid: string } | null }[];
  const byCommit = new Map(prs.filter((p) => p.mergeCommit).map((p) => [p.mergeCommit!.oid, p]));
  d.out(`changes since ${prev} (${firsts.length}):`);
  for (const s of firsts) {
    const p = byCommit.get(s);
    d.out(p ? `  #${p.number} ${p.title} (${p.author.login})` : `  no PR: ${s.slice(0, 7)} ${commits.get(s)!.subject}`);
  }
}

// The zip and the feed signed with the Sparkle key in the login Keychain, each checked against the key the app
// pins, and the signed feed uploaded to the draft. Publishes nothing.
export async function sign(d: Deps, draft: Draft): Promise<void> {
  if (signedBefore(draft)) return d.out(`the draft's ${FEED_ASSET} is signed by the pinned key already (an earlier run stopped after uploading it): publishing it as it is`);
  d.out("signing the zip with the Sparkle key in your login Keychain (allow it if macOS asks)");
  const z = await d.signUpdate([draft.zip]);
  if (z.code !== 0) throw new Stop(`sign_update didn't sign the zip: ${lastLine(z)}. If you denied the Keychain prompt, run this again when ready.`);
  const s = parseSignature(z.stdout);
  if (s.length !== statSync(draft.zip).size) throw new Stop(`sign_update signed ${s.length} bytes, and the zip is ${statSync(draft.zip).size}. This is a bug to report.`);
  if (!signedBy(readFileSync(draft.zip), s.edSignature, draft.key)) throw new Stop("the Sparkle key in your login Keychain isn't the one app/Info.plist pins (SUPublicEDKey): no Mac would take this. Nothing was uploaded.");
  let xml: string;
  try {
    xml = fill(readFileSync(draft.feed, "utf8"), draft.version, s);
  } catch (e) {
    throw new Stop(`${(e as Error).message}. ${startOver(draft.version)}`);
  }
  const problem = feedProblem(xml, draft.version);
  if (problem) throw new Stop(`the draft's ${FEED_ASSET} isn't one to sign: ${problem}. ${startOver(draft.version)}`);
  writeFileSync(draft.feed, xml);
  d.out(`signing ${FEED_ASSET} with the same key`);
  const f = await d.signUpdate([draft.feed]);
  if (f.code !== 0) throw new Stop(`sign_update didn't sign ${FEED_ASSET}: ${lastLine(f)}. Run this again.`);
  const v = await d.signUpdate(["--verify", draft.feed]);
  if (v.code !== 0 || !feedSignedBy(readFileSync(draft.feed), draft.key)) throw new Stop(`${FEED_ASSET}'s signature isn't the pinned key's. Nothing was uploaded. This is a bug to report.`);
  d.out(`uploading the signed ${FEED_ASSET} to the draft`);
  await ghOut(d, ["release", "upload", draft.tag, draft.feed, "--clobber"], `the signed ${FEED_ASSET} couldn't be uploaded`);
}

// Whether the draft's feed is one an earlier run signed and uploaded: signed by the pinned key, its item for this
// version signing exactly this zip, and nothing in it a feed may not offer.
function signedBefore(draft: Draft): boolean {
  const feed = readFileSync(draft.feed);
  if (!feedSignedBy(feed, draft.key)) return false;
  const xml = feed.toString("utf8");
  const item = itemsOf(xml).get(bundleVersion(draft.version)) ?? "";
  const m = / length="([0-9]+)" type="application\/octet-stream" sparkle:edSignature="([A-Za-z0-9+/]{86}==)"\/>/.exec(item);
  const zip = readFileSync(draft.zip);
  return !!m && Number(m[1]) === zip.length && signedBy(zip, m[2]!, draft.key) && !feedProblem(xml, draft.version);
}

// A release an earlier run published, stopped before its feed was up (Ctrl-C, or the channel down): its signed feed,
// from the release, put up on the channel, or its open feed PR set to merge again. Nothing when the channel has it.
async function finishFeed(d: Deps, version: string): Promise<number> {
  const tag = `v${version}`;
  const served = await channelFeed(d);
  if ("problem" in served) throw new Stop(`${tag} is published; ${served.problem}. Run this again.`);
  if (offers(served.feed, version)) {
    d.out(`${tag} is published, and ${CHANNEL} has its feed: there's nothing to do`);
    return 0;
  }
  d.out(`${tag} is published, but ${CHANNEL} doesn't have its feed yet (an earlier run stopped before it was up)`);
  const open = await feedPRs(d, version);
  if ("problem" in open) throw new Stop(`${open.problem}. Run this again.`);
  const dir = join(d.work, "published");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, FEED_ASSET);
  if (!open.prs.length) {
    await ghOut(d, ["release", "download", tag, "--dir", dir, "--pattern", FEED_ASSET], `${tag}'s ${FEED_ASSET} couldn't be downloaded`);
    if (!feedSignedBy(readFileSync(file), d.edKey!) || feedProblem(readFileSync(file, "utf8"), version)) throw new Stop(`${tag} is published, but its ${FEED_ASSET} isn't a feed for ${version} signed by the pinned key, so it isn't put up. This is a bug to report; bun release/rollback.ts ${version} pulls ${tag}.`);
  }
  await confirm(d.ask, open.prs.length ? `set ${open.prs.map((p) => p.url).join(", ")} to merge itself again` : `put ${tag}'s signed feed up on ${CHANNEL}`, `stopped: ${tag} stays published with no feed`);
  for (const p of open.prs) {
    d.out(`setting ${p.url} to merge itself once its CI has checked the signature`);
    await ghOut(d, ["pr", "merge", p.url, "--auto", "--squash"], `${p.url} couldn't be set to merge`);
  }
  if (open.prs.length) return 0;
  d.out(putting);
  const put = await putFeed(d, file);
  if ("problem" in put) throw new Stop(`${CHANNEL} didn't take ${tag}'s feed: ${put.problem}. Run this again, or put it up by hand: ${byHand(tag, REPO)}`);
  d.out(`releases.seams.is serves ${tag}'s feed${put.url ? ` (${put.url})` : ""}`);
  return 0;
}

const putting = `putting its feed up on ${CHANNEL}: a PR that merges itself once its CI has checked the signature, then deploys. This waits until releases.seams.is serves it (up to ~30 minutes)`;

export const publishFlags = (version: string) => ["--draft=false", `--prerelease=${version.includes("-rc.")}`];

export async function publish(d: Deps, version: string): Promise<number> {
  try {
    let draft: Draft;
    try {
      draft = await check(d, version);
    } catch (e) {
      if (e instanceof Published) return await finishFeed(d, version);
      throw e;
    }
    await confirm(d.ask, `sign ${draft.tag} with your Sparkle key and publish it`, "stopped: nothing was signed or published");
    await sign(d, draft);
    d.out(`publishing ${draft.tag}`);
    await ghOut(d, ["release", "edit", draft.tag, ...publishFlags(version)], "the draft couldn't be published");
    // Only now: the feed's zip is public once the release is.
    d.out(putting);
    const put = await putFeed(d, draft.feed);
    if ("problem" in put) throw new Stop(`${draft.tag} is published, but ${CHANNEL} didn't take its feed: ${put.problem}. Run this again to put it up, or by hand: ${byHand(draft.tag, REPO)}`);
    d.out(`published ${draft.tag}: releases.seams.is serves its feed${put.url ? ` (${put.url})` : ""}. Macs take it at their next check, within the hour`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  }
}

// What the owner's Terminal runs: gh, Apple's tools, and Sparkle's sign_update fetched at its pin (sha256 checked)
// into the same cache app/build.sh keeps. With show, each line of stderr is shown as it comes, and kept too.
export const spawn = async (cmd: string[], show?: (line: string) => void): Promise<Run> => {
  const p = Bun.spawn(cmd, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  const err = async () => {
    if (!show) return new Response(p.stderr).text();
    let all = "";
    let line = "";
    const text = new TextDecoder();
    for await (const chunk of p.stderr) {
      const s = text.decode(chunk, { stream: true });
      all += s;
      const lines = (line + s).split("\n");
      line = lines.pop()!;
      for (const l of lines) show(l);
    }
    if (line) show(line);
    return all;
  };
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), err(), p.exited]);
  return { code, stdout, stderr };
};

// A tool from Sparkle's bin (sign_update or generate_keys), from Sparkle at its pin in versions.json: scripts/fetch.sh
// fetches it once (sha256 checked) into the cache every build shares, and says each step itself.
export const SPARKLE_TOOLS = ["sign_update", "generate_keys"] as const;
export async function sparkleTool(root: string, name: (typeof SPARKLE_TOOLS)[number], out: (l: string) => void, run: (cmd: string[]) => Promise<Run> = spawn): Promise<string> {
  const r = await run(["/bin/bash", join(root, "scripts", "fetch.sh"), "sparkle"]);
  if (r.stderr.trim()) out(r.stderr.trim());
  const dir = r.stdout.trim().split("\n").pop() ?? "";
  if (r.code !== 0 || !dir) throw new Stop(`Sparkle couldn't be fetched (${lastLine(r)}). Nothing was signed or changed; run this again.`);
  const tool = join(dir, "bin", name);
  if (!existsSync(tool)) throw new Stop(`Sparkle ${dir} has no bin/${name}. This is a bug to report.`);
  return tool;
}
// A temp folder for downloaded drafts, removed however the command ends: done, failed, or ^C at a question.
export function tempWork(prefix: string): string {
  const work = mkdtempSync(join(tmpdir(), prefix));
  const gone = (code: number) => () => {
    rmSync(work, { recursive: true, force: true });
    process.exit(code);
  };
  process.once("SIGINT", gone(130));
  process.once("SIGTERM", gone(143));
  process.once("SIGHUP", gone(129));
  return work;
}

export const signUpdatePath = (root: string, out: (l: string) => void, run?: (cmd: string[]) => Promise<Run>) => sparkleTool(root, "sign_update", out, run);

if (import.meta.main) {
  const version = process.argv[2];
  if (!version) {
    console.log("usage: bun release/publish.ts VERSION   (check the release run's draft, sign it with your Sparkle key, and publish it)");
    process.exit(2);
  }
  await guardClone(false);
  const root = join(import.meta.dir, "..");
  const work = tempWork("taskbox-publish-");
  let tool: string | undefined;
  try {
    process.exitCode = await publish(
      {
        gh: (a) => spawn(["gh", ...a]),
        tool: (p, a) => spawn([p, ...a]),
        signUpdate: async (a) => spawn([(tool ??= await signUpdatePath(root, (l) => console.log(l))), ...a]),
        bun: (a) => spawn([process.execPath, ...a], (l) => console.log(`  ${l}`)),
        edKey: pinnedKey(readFileSync(join(root, "app", "Info.plist"), "utf8")),
        work,
        out: (l) => console.log(l),
        ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
      },
      version,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
