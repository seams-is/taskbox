// The release channel: seams-is/releases serves Workshop's signed feed at app/Info.plist's SUFeedURL
// (https://releases.seams.is/workshop/appcast.xml). It takes a feed only by a PR its own feed.ts opens with auto-merge
// on; its CI merges it only if the feed is signed by the key its namespaces.json pins for workshop
// (scheme sparkle), then deploys it.
import { join } from "node:path";
import { bundleVersion, itemsOf } from "./appcast.ts";
import type { Run } from "./publish.ts";

export const CHANNEL = "seams-is/releases";
export const NAMESPACE = "workshop";
const FEED_FILE = `site/${NAMESPACE}/appcast.xml`; // where feed.ts puts Workshop's feed in the channel

export interface ChannelDeps {
  gh(args: string[]): Promise<Run>;
  bun(args: string[]): Promise<Run>; // bun itself, running the channel's feed.ts
  work: string; // a temp folder, removed afterwards
}

const why = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;

// Why the channel wouldn't take a feed signed by key, or undefined: its namespaces.json must give Workshop the
// sparkle scheme and that key.
// Read before anything is signed or changed, so a release is never left served on one feed only.
export async function channelKeyProblem(d: Pick<ChannelDeps, "gh">, key: string): Promise<string | undefined> {
  const r = await d.gh(["api", `repos/${CHANNEL}/contents/namespaces.json`, "--jq", ".content"]);
  if (r.code !== 0) return `${CHANNEL}'s namespaces.json couldn't be read (${why(r)}): gh must be logged in with write access to ${CHANNEL}`;
  let ns: { scheme?: unknown; key?: unknown } | undefined;
  try {
    ns = (JSON.parse(Buffer.from(r.stdout.trim(), "base64").toString("utf8")) as Record<string, { scheme?: unknown; key?: unknown }>)[NAMESPACE];
  } catch {
    return `${CHANNEL}'s namespaces.json isn't JSON`;
  }
  if (ns?.scheme !== "sparkle") return `${CHANNEL}'s namespaces.json gives ${NAMESPACE} ${ns ? `the scheme ${String(ns.scheme)}` : "no entry"}, not sparkle. Fix it there by PR first`;
  if (ns.key !== key) return `${CHANNEL}'s namespaces.json pins ${ns.key ? "another key" : "no key"} for ${NAMESPACE}, not app/Info.plist's SUPublicEDKey. Pin it there by PR first`;
  return undefined;
}

// Puts file up as Workshop's feed: a fresh clone of the channel, then its `bun feed.ts publish`, which checks the
// signature, opens a PR and turns on auto-merge. The PR's URL, or why it couldn't.
export async function putFeed(d: ChannelDeps, file: string): Promise<{ url: string } | { problem: string }> {
  const dir = join(d.work, "releases");
  const c = await d.gh(["repo", "clone", CHANNEL, dir, "--", "--quiet"]);
  if (c.code !== 0) return { problem: `${CHANNEL} couldn't be cloned (${why(c)})` };
  const r = await d.bun([join(dir, "feed.ts"), "publish", NAMESPACE, file]);
  if (r.code !== 0) return { problem: `its feed.ts refused it (${why(r)})` };
  return { url: r.stdout.trim().split("\n").pop() ?? "" };
}

// What to run by hand when putFeed fails: the release's signed feed, put up from a clone of the channel.
export const byHand = (tag: string, repo: string) =>
  `gh release download ${tag} --repo ${repo} --pattern appcast.xml, then from a clone of ${CHANNEL}: bun feed.ts publish ${NAMESPACE} PATH/TO/appcast.xml`;

// The feed the channel's main holds (what it serves, or will once deployed), or at another ref: a feed PR's head.
// feed undefined when there's none there.
export async function channelFeed(d: Pick<ChannelDeps, "gh">, ref = "main"): Promise<{ feed: string | undefined } | { problem: string }> {
  const r = await d.gh(["api", `repos/${CHANNEL}/contents/${FEED_FILE}?ref=${ref}`, "--jq", ".content"]);
  if (r.code === 0) return { feed: Buffer.from(r.stdout.trim(), "base64").toString("utf8") };
  if (/HTTP 404/.test(r.stderr)) return { feed: undefined };
  return { problem: `${CHANNEL}'s ${FEED_FILE} couldn't be read (${why(r)}): gh must be logged in with access to ${CHANNEL}` };
}

// Whether a feed offers version at all (served, it is out), and whether version is its newest item (it puts it up).
export const offers = (feed: string | undefined, version: string) => !!feed && itemsOf(feed).has(bundleVersion(version));
const newest = (feed: string | undefined, version: string) => !!feed && [...itemsOf(feed).keys()][0] === bundleVersion(version);

// The open PRs feed.ts opened on the channel that put version's feed up: none once merged or closed.
export async function feedPRs(d: Pick<ChannelDeps, "gh">, version: string): Promise<{ prs: { number: number; url: string }[] } | { problem: string }> {
  const r = await d.gh(["pr", "list", "--repo", CHANNEL, "--state", "open", "--limit", "100", "--json", "number,url,headRefName,headRefOid"]);
  if (r.code !== 0) return { problem: `${CHANNEL}'s open PRs couldn't be listed (${why(r)}): gh must be logged in with access to ${CHANNEL}` };
  const prs: { number: number; url: string }[] = [];
  for (const p of JSON.parse(r.stdout) as { number: number; url: string; headRefName: string; headRefOid: string }[]) {
    if (!p.headRefName.startsWith(`feed/${NAMESPACE}-`)) continue;
    const f = await channelFeed(d, p.headRefOid);
    if ("problem" in f) return f;
    if (newest(f.feed, version)) prs.push({ number: p.number, url: p.url });
  }
  return { prs };
}
