// The release channel: seams-is/releases serves taskbox's signed feed at app/Info.plist's SUFeedURL
// (https://releases.seams.is/taskbox/appcast.xml). It takes a feed only by a PR its own feed.ts opens with auto-merge
// on; its CI merges it only if the feed is signed by the key its namespaces.json pins for taskbox
// (scheme sparkle), then deploys it.
import { join } from "node:path";
import type { Run } from "./publish.ts";

export const CHANNEL = "seams-is/releases";
export const NAMESPACE = "taskbox";

export interface ChannelDeps {
  gh(args: string[]): Promise<Run>;
  bun(args: string[]): Promise<Run>; // bun itself, running the channel's feed.ts
  work: string; // a temp folder, removed afterwards
}

const why = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;

// Why the channel wouldn't take a feed signed by key, or undefined: its namespaces.json must give taskbox the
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

// Puts file up as taskbox's feed: a fresh clone of the channel, then its `bun feed.ts publish`, which checks the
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
