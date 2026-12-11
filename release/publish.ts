// Publishing a release: bun release/publish.ts VERSION, run by the owner in the Terminal app from an up-to-date
// clone. The release run leaves a draft: the zip and the pkg, signed with Developer ID and notarized, and appcast.xml
// with the new item unsigned. No Sparkle key is in CI; it is only in the owner's login Keychain. This checks the
// draft's app and pkg with Apple's own tools, shows the tag's commit and every PR merged since the last release,
// and once the owner types the version, signs the zip and the whole feed with Sparkle's sign_update (at its pin in
// versions.json), checks both against the key the app pins (app/Info.plist SUPublicEDKey), uploads the feed and
// publishes the draft. A Mac takes only a feed signed by that key (SURequireSignedFeed), so a GitHub token alone
// can't ship an update.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bundleVersion, feedProblem, feedSignedBy, fill, parseSignature, pinnedKey, signedBy } from "./appcast.ts";
import { RELEASE_REQUIREMENT, TEAM } from "../src/shell/update/app.ts";

export type Run = { code: number; stdout: string; stderr: string };
export interface Deps {
  gh(args: string[]): Promise<Run>;
  tool(path: string, args: string[]): Promise<Run>; // Apple's own tools, by full path
  signUpdate(args: string[]): Promise<Run>; // Sparkle's sign_update at its pin: the key from the login Keychain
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
export const FEED_ASSET = "appcast.xml";
const CODESIGN = "/usr/bin/codesign";
const SPCTL = "/usr/sbin/spctl";
const STAPLER = "/usr/bin/stapler";
const DITTO = "/usr/bin/ditto";
const PLUTIL = "/usr/bin/plutil";
const PKGUTIL = "/usr/sbin/pkgutil";

const lastLine = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;

async function ghOut(d: Deps, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`${what}: ${r.stderr.trim() || `gh exited ${r.code}`}`);
  return r.stdout;
}

async function must(d: Deps, path: string, args: string[], what: string): Promise<string> {
  const r = await d.tool(path, args);
  if (r.code !== 0) throw new Stop(`${what}: ${lastLine(r)}. Nothing was signed or published; delete the draft and re-run the release run.`);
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
  const tag = `v${version}`;
  const zipName = `Taskbox-${tag}.zip`;
  const pkgName = `Taskbox-${tag}.pkg`;
  d.out(`reading the draft ${tag}`);
  const view = JSON.parse(await ghOut(d, ["release", "view", tag, "--json", "isDraft,assets"], `there's no release ${tag}`)) as { isDraft: boolean; assets: { name: string }[] };
  if (!view.isDraft) throw new Stop(`${tag} is published already: there's nothing to publish`);
  const names = view.assets.map((a) => a.name);
  for (const n of [zipName, pkgName, FEED_ASSET]) if (!names.includes(n)) throw new Stop(`${tag}'s draft has no ${n}: the release run didn't finish. Re-run it.`);
  const dir = join(d.work, "draft");
  mkdirSync(dir, { recursive: true });
  d.out(`downloading ${zipName}, ${pkgName} and ${FEED_ASSET}`);
  await ghOut(d, ["release", "download", tag, "--dir", dir, "--pattern", zipName, "--pattern", pkgName, "--pattern", FEED_ASSET], "the draft's files couldn't be downloaded");
  const draft: Draft = { version, tag, dir, zip: join(dir, zipName), pkg: join(dir, pkgName), feed: join(dir, FEED_ASSET), key };

  d.out("checking the app: Developer ID of taskbox's team, notarized, stapled, this version, pinning this key");
  const unpacked = join(d.work, "app");
  await must(d, DITTO, ["-x", "-k", draft.zip, unpacked], "the zip couldn't be unpacked");
  const app = join(unpacked, "Taskbox.app");
  await must(d, CODESIGN, ["--verify", "--strict", "-R", `=${RELEASE_REQUIREMENT}`, app], "the app isn't signed by taskbox's Developer ID team");
  await must(d, SPCTL, ["--assess", "--type", "execute", app], "Gatekeeper refuses the app");
  await must(d, STAPLER, ["validate", app], "the app has no notarization ticket stapled");
  const plist = join(app, "Contents", "Info.plist");
  const read = (k: string) => must(d, PLUTIL, ["-extract", k, "raw", "-o", "-", plist], `the app's Info.plist has no ${k}`);
  const short = await read("CFBundleShortVersionString");
  if (short !== version) throw new Stop(`the draft's app is ${short}, not ${version}. Delete the draft and re-run the release run.`);
  if ((await read("SUPublicEDKey")) !== key) throw new Stop("the draft's app pins another Sparkle key than this clone's app/Info.plist. Pull main; if it still differs, delete the draft.");
  if ((await read("SURequireSignedFeed")) !== "true" || (await read("SUSignedFeedFailureExpirationInterval")) !== "0") throw new Stop("the draft's app doesn't require a signed feed (SURequireSignedFeed, SUSignedFeedFailureExpirationInterval 0). This is a bug to report.");

  d.out("checking the pkg: Developer ID Installer of taskbox's team, notarized, stapled");
  const sig = await must(d, PKGUTIL, ["--check-signature", draft.pkg], "the pkg isn't signed");
  if (!sig.includes(`Developer ID Installer:`) || !sig.includes(`(${TEAM})`)) throw new Stop(`the pkg isn't signed by taskbox's Developer ID Installer (${TEAM}). Delete the draft.`);
  await must(d, SPCTL, ["--assess", "--type", "install", draft.pkg], "Gatekeeper refuses the pkg");
  await must(d, STAPLER, ["validate", draft.pkg], "the pkg has no notarization ticket stapled");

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
    throw new Stop(`${(e as Error).message}. Delete the draft and re-run the release run.`);
  }
  const problem = feedProblem(xml, draft.version);
  if (problem) throw new Stop(`the draft's ${FEED_ASSET} isn't one to sign: ${problem}. Delete the draft and re-run the release run.`);
  writeFileSync(draft.feed, xml);
  d.out(`signing ${FEED_ASSET} with the same key`);
  const f = await d.signUpdate([draft.feed]);
  if (f.code !== 0) throw new Stop(`sign_update didn't sign ${FEED_ASSET}: ${lastLine(f)}. Run this again.`);
  const v = await d.signUpdate(["--verify", draft.feed]);
  if (v.code !== 0 || !feedSignedBy(readFileSync(draft.feed), draft.key)) throw new Stop(`${FEED_ASSET}'s signature isn't the pinned key's. Nothing was uploaded. This is a bug to report.`);
  d.out(`uploading the signed ${FEED_ASSET} to the draft`);
  await ghOut(d, ["release", "upload", draft.tag, draft.feed, "--clobber"], `the signed ${FEED_ASSET} couldn't be uploaded`);
}

export const publishFlags = (version: string) => ["--draft=false", `--prerelease=${version.includes("-rc.")}`];

export async function publish(d: Deps, version: string): Promise<number> {
  try {
    const draft = await check(d, version);
    if ((await d.ask(`Type ${version} to sign it with your Sparkle key and publish it, or anything else to stop: `))?.trim() !== version) throw new Stop("stopped: nothing was signed or published");
    await sign(d, draft);
    d.out(`publishing ${draft.tag}`);
    await ghOut(d, ["release", "edit", draft.tag, ...publishFlags(version)], "the draft couldn't be published");
    d.out(`published ${draft.tag}: GitHub Pages now serves its feed, and Macs take it at their next check, within the hour`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  }
}

// What the owner's Terminal runs: gh, Apple's tools, and Sparkle's sign_update fetched at its pin (sha256 checked)
// into the same cache app/build.sh keeps.
export const spawn = async (cmd: string[]): Promise<Run> => {
  const p = Bun.spawn(cmd, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
};

// A tool from Sparkle's bin (sign_update or generate_keys), fetched at its pin in versions.json (sha256 checked)
// into the cache app/build.sh keeps. A cache from an older fetch that lacks the tool is fetched again.
export const SPARKLE_TOOLS = ["sign_update", "generate_keys"] as const;
export async function sparkleTool(root: string, name: (typeof SPARKLE_TOOLS)[number], out: (l: string) => void, run: (cmd: string[]) => Promise<Run> = spawn): Promise<string> {
  const pin = (JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { sparkle: { version: string; url: string; sha256: string } }).sparkle;
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), "Library", "Caches"), "taskbox-build", `sparkle-${pin.sha256}`);
  const tool = join(dir, "bin", name);
  if (existsSync(tool) && existsSync(join(dir, "Sparkle.framework"))) return tool;
  out(`downloading Sparkle ${pin.version} (its ${name}) from ${pin.url}`);
  const part = `${dir}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  const tar = join(part, "sparkle.tar.xz");
  const c = await run(["/usr/bin/curl", "--fail", "--silent", "--show-error", "--location", "--proto", "=https", "--tlsv1.2", "-o", tar, pin.url]);
  if (c.code !== 0) throw new Stop(`Sparkle couldn't be downloaded: ${lastLine(c)}. Check the network, then run this again.`);
  if (createHash("sha256").update(readFileSync(tar)).digest("hex") !== pin.sha256) {
    rmSync(part, { recursive: true, force: true });
    throw new Stop("the Sparkle download doesn't match its sha256 pin in versions.json, so it wasn't used. Check versions.json is as on main (git pull), then run this again; if it still differs, report it.");
  }
  const x = await run(["/usr/bin/tar", "-xf", tar, "-C", part, "Sparkle.framework", ...SPARKLE_TOOLS.map((t) => `bin/${t}`), "LICENSE"]);
  if (x.code !== 0) throw new Stop(`Sparkle couldn't be unpacked: ${lastLine(x)}`);
  rmSync(tar);
  rmSync(dir, { recursive: true, force: true });
  renameSync(part, dir);
  return tool;
}
export const signUpdatePath = (root: string, out: (l: string) => void, run?: (cmd: string[]) => Promise<Run>) => sparkleTool(root, "sign_update", out, run);

if (import.meta.main) {
  const version = process.argv[2];
  if (!version) {
    console.log("usage: bun release/publish.ts VERSION   (check the release run's draft, sign it with your Sparkle key, and publish it)");
    process.exit(2);
  }
  const root = join(import.meta.dir, "..");
  const work = mkdtempSync(join(tmpdir(), "taskbox-publish-"));
  let tool: string | undefined;
  try {
    process.exitCode = await publish(
      {
        gh: (a) => spawn(["gh", ...a]),
        tool: (p, a) => spawn([p, ...a]),
        signUpdate: async (a) => spawn([(tool ??= await signUpdatePath(root, (l) => console.log(l))), ...a]),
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
