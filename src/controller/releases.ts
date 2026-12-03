// The public repo's releases, as a controller reads them, from GitHub's public API with no token. Everything here is untrusted until verifyRelease has checked the signature:
// tags are checked against the release pattern, asset links against the one form GitHub uses, and every download is capped and has a time limit.
import { type Clock, realClock } from "../clock.ts";
import { readBodyCapped } from "../sys.ts";
import { REVOKES } from "../release/revokes.ts";
import { REVOKE } from "../release/signers.ts";
import type { Source } from "./home.ts";

export const API = "https://api.github.com";
import { RELEASE_TAG } from "../github.ts";
import { type Channel, channelOf, compareVersions, onChannel, SIGNATURE, STATEMENT, tarballName } from "../release.ts";
import { controller, release } from "../copy/index.ts";
import { BUG } from "../bug.ts";
export { RELEASE_TAG, SIGNATURE, STATEMENT, tarballName };

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "follow" | "error" }) => Promise<Response>;

export interface PublicRelease {
  tag: string;
  assets: Record<string, string>;
}

export type Got<T> = { ok: true; value: T } | { ok: false; why: "offline" | "not-found" | "refused" | "too-big" | "odd" | "off-channel" };

const HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "taskbox", "X-GitHub-Api-Version": "2022-11-28" };

export function newer(a: string, b: string): boolean {
  if (!RELEASE_TAG.test(a) || !RELEASE_TAG.test(b)) return false;
  return compareVersions(a, b) > 0;
}

async function capped(r: Response, max: number): Promise<Uint8Array | undefined> {
  if (Number(r.headers.get("content-length") ?? "0") > max) return undefined;
  const chunks: Uint8Array[] = [];
  const over = new Error("too big");
  try {
    await readBodyCapped(r, max, (b) => chunks.push(b), () => over);
  } catch (e) {
    if (e === over) return undefined;
    throw e;
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function get(fetch: Fetch, url: string, max: number, limitMs: number, clock: Pick<Clock, "timeout"> = realClock): Promise<Got<Uint8Array>> {
  let r: Response;
  try {
    r = await fetch(url, { headers: HEADERS, signal: clock.timeout(limitMs), redirect: "follow" });
  } catch {
    return { ok: false, why: "offline" };
  }
  if (r.status === 404) return { ok: false, why: "not-found" };
  if (r.status !== 200) return { ok: false, why: "refused" };
  try {
    const body = await capped(r, max);
    return body ? { ok: true, value: body } : { ok: false, why: "too-big" };
  } catch {
    return { ok: false, why: "offline" };
  }
}

// A draft is never taken. GitHub's prerelease flag must agree with the tag; a tag off the channel is refused.
export async function findRelease(fetch: Fetch, s: Source, tag?: string, limitMs = 15_000, channel: Channel = "stable"): Promise<Got<PublicRelease>> {
  if (tag !== undefined && !RELEASE_TAG.test(tag)) return { ok: false, why: "odd" };
  if (tag !== undefined && !onChannel(tag, channel)) return { ok: false, why: "off-channel" };
  const url = `${API}/repos/${s.owner}/${s.repo}/releases${tag ? `/tags/${tag}` : "?per_page=100"}`;
  const r = await get(fetch, url, 4_000_000, limitMs);
  if (!r.ok) return r;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(r.value));
  } catch {
    return { ok: false, why: "odd" };
  }
  const fits = (x: Record<string, unknown>) => typeof x?.tag_name === "string" && RELEASE_TAG.test(x.tag_name) && x.draft === false && x.prerelease === (channelOf(x.tag_name) === "beta") && onChannel(x.tag_name, channel);
  let one: Record<string, unknown> | undefined;
  if (tag) {
    const x = v as Record<string, unknown>;
    if (!fits(x) || x.tag_name !== tag) return { ok: false, why: "odd" };
    one = x;
  } else {
    const all = (Array.isArray(v) ? (v as Record<string, unknown>[]) : []).filter(fits).sort((a, b) => compareVersions(b.tag_name as string, a.tag_name as string));
    if (!all.length) return { ok: false, why: "not-found" };
    one = all[0]!;
  }
  const t = one.tag_name as string;
  const want = [STATEMENT, SIGNATURE, tarballName(t)];
  const also = [REVOKES, REVOKE, `${REVOKE}.sig`];
  const assets: Record<string, string> = {};
  for (const a of Array.isArray(one.assets) ? one.assets : []) {
    const name = (a as Record<string, unknown>)?.name;
    const link = (a as Record<string, unknown>)?.browser_download_url;
    if (typeof name === "string" && (want.includes(name) || also.includes(name)) && link === `https://github.com/${s.owner}/${s.repo}/releases/download/${t}/${name}`) assets[name] = link;
  }
  if (want.some((n) => !assets[n])) return { ok: false, why: "odd" };
  return { ok: true, value: { tag: t, assets } };
}

export const MAX = { [STATEMENT]: 4_096, [SIGNATURE]: 4_096, tarball: 200_000_000 };

export function releaseProblem(why: Exclude<Got<unknown>, { ok: true }>["why"], s: Source, tag?: string): string {
  const where = `${s.owner}/${s.repo}`;
  switch (why) {
    case "offline":
      return release.releaseOffline(where);
    case "not-found":
      return tag ? release.releaseNoSuchTag(where, tag) : release.releaseNoneYet(where);
    case "refused":
      return release.releaseRefused(where);
    case "off-channel":
      return release.releaseOffChannel(tag ?? release.releaseThatRelease);
    case "too-big":
      return release.releaseTooBig(where);
    default:
      return release.releaseOdd(where, STATEMENT, SIGNATURE);
  }
}

// The step after a release that couldn't be read. notFound: the step when there is no such release; again: the command to type again.
export function releaseNext(why: Exclude<Got<unknown>, { ok: true }>["why"], notFound: string, again: string): string {
  switch (why) {
    case "offline":
      return controller.releaseNextOnline(again);
    case "refused":
      return controller.releaseNextHour(again);
    case "not-found":
    case "off-channel":
      return notFound;
    default:
      return BUG;
  }
}
