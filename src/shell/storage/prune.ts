// What the store's pruner deletes, worked out from a bucket's listings, with no I/O: versitygw has no lifecycle
// rules, so taskbox does what they would. An old version goes once it has been old (replaced or deleted) for the
// bucket's history days; a delete marker with nothing left behind it goes; with --expire, a live object older
// than that many days is deleted (its versions then age out the same way); an upload left unfinished goes after
// 24 h. Names are ciphertext: the store holds no key, and none is needed for any of this.
import { DAY_MS, STALE_UPLOAD_MS } from "../../engine/index.ts";
import type { Upload, Version } from "./s3.ts";

export interface Plan {
  versions: { key: string; id: string }[];
  expire: string[]; // live keys to delete (each leaves a delete marker)
  aborts: { key: string; id: string }[];
  undated: number; // objects left alone: a date of theirs couldn't be read, so their age isn't known
}

export function prunePlan(all: Version[], uploads: Upload[], o: { historyDays: number; expireDays?: number; now: number }): Plan {
  const plan: Plan = { versions: [], expire: [], aborts: [], undated: 0 };
  const byKey = new Map<string, Version[]>();
  for (const v of all) byKey.set(v.key, [...(byKey.get(v.key) ?? []), v]);
  // An object with any date unread is never counted old: its versions all stay, and it is logged.
  for (const [key, vs] of byKey) if (vs.some((v) => !Number.isFinite(v.at))) byKey.delete(key), (plan.undated += 1);
  const keep = o.historyDays * DAY_MS;
  for (const [key, vs] of byKey) {
    // Newest first; a version became old when the one after it was made.
    vs.sort((a, b) => b.at - a.at || (a.latest ? -1 : b.latest ? 1 : 0));
    const gone: Version[] = [];
    for (let i = 1; i < vs.length; i++) if (o.now - vs[i - 1]!.at >= keep) gone.push(vs[i]!);
    const left = vs.filter((v) => !gone.includes(v));
    // A delete marker alone, with every version behind it gone, is history of nothing.
    if (left.length === 1 && left[0]!.marker && o.now - left[0]!.at >= keep) gone.push(left[0]!);
    plan.versions.push(...gone.map((v) => ({ key, id: v.id })));
    const live = vs[0];
    if (o.expireDays !== undefined && live && live.latest && !live.marker && o.now - live.at >= o.expireDays * DAY_MS) plan.expire.push(key);
  }
  plan.undated += uploads.filter((u) => !Number.isFinite(u.at)).length;
  plan.aborts = uploads.filter((u) => Number.isFinite(u.at) && o.now - u.at >= STALE_UPLOAD_MS).map((u) => ({ key: u.key, id: u.id }));
  return plan;
}

// rclone serve s3 stages each multipart upload in a temp object beside its key, then copies it into place and
// deletes it: the copy that stays in history is the whole object again. The key holder (who alone reads names)
// finds them by name, among a bucket's versions listed through crypt.
export const TEMP_MULTIPART = /(^|\/)\.rclone_temp_multipart_[0-9a-f-]+(-v\d{4}-\d{2}-\d{2}-\d{6}-\d{3})?$/;
export const tempPath = (name: string) => name.replace(/-v\d{4}-\d{2}-\d{2}-\d{6}-\d{3}$/, "");
