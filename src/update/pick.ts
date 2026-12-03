// Which release an update takes, pure. The list is untrusted until the statement it names is verified:
// this only chooses which to download and check. --to passes over bad marks, the hold after a rollback and the channel:
// a version named is installed even off the channel, and the caller says so first (offChannel).
import { bare, channelOf, type Channel, compareVersions, onChannel, parseVersion, tagOf } from "../release.ts";
import { isBad, type Marks } from "./records.ts";
import { update } from "../copy/index.ts";

export interface Listed {
  version: string;
  publishedAt: number;
}

export function listedReleases(v: unknown): Listed[] {
  if (!Array.isArray(v)) return [];
  const out: Listed[] = [];
  for (const r of v.slice(0, 200) as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || r.draft !== false || typeof r.tag_name !== "string") continue;
    const version = bare(r.tag_name);
    if (!parseVersion(version) || r.tag_name !== tagOf(version) || r.prerelease !== (channelOf(version) === "beta")) continue;
    const at = typeof r.published_at === "string" ? Date.parse(r.published_at) : NaN;
    if (!Number.isFinite(at)) continue;
    out.push({ version, publishedAt: at });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

export type Picked = { kind: "take"; version: string } | { kind: "none"; why: string } | { kind: "refuse"; why: string };

export interface PickInput {
  listed: Listed[];
  installed: string;
  channel: Channel;
  marks: Marks;
  to?: string;
  repair?: boolean;
  auto?: { now: number; delayHours: number };
}

// A version named off the box's channel: a release candidate on a box that follows stable releases.
export const offChannel = (version: string, channel: Channel) => !onChannel(bare(version), channel);

export function pick(o: PickInput): Picked {
  const inst = bare(o.installed);
  if (o.to !== undefined) {
    const to = bare(o.to);
    if (!parseVersion(to)) return { kind: "refuse", why: update.pickNotAVersion(to) };
    if (!o.listed.some((l) => l.version === to)) return { kind: "refuse", why: update.pickNotPublished(to) };
    const c = compareVersions(to, inst);
    if (c < 0) return { kind: "refuse", why: update.pickOlder(to, inst) };
    if (c === 0 && !o.repair) return { kind: "refuse", why: update.releaseInstalledAlready(to) };
    return { kind: "take", version: to };
  }
  if (o.repair) return o.listed.some((l) => l.version === inst) ? { kind: "take", version: inst } : { kind: "refuse", why: update.pickRepairGone(inst) };
  const held = o.marks.heldBelow;
  for (const l of o.listed) {
    if (!onChannel(l.version, o.channel) || compareVersions(l.version, inst) <= 0) continue;
    if (isBad(o.marks, l.version)) continue;
    if (held && compareVersions(l.version, held) <= 0) continue;
    if (o.auto && o.auto.now - l.publishedAt < o.auto.delayHours * 3_600_000) continue;
    return { kind: "take", version: l.version };
  }
  const why = held && compareVersions(held, inst) > 0 ? update.pickHeldAfterRollback(inst, held) : update.pickNewest(inst, o.channel);
  return { kind: "none", why };
}
