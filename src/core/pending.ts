// One touch on the controller can't grant something that outlives the request: a lasting change waits
// here until an admin at the box reads what the box itself shows and says yes. `shows` is the box's own
// text, never text a controller sent. Nothing secret goes in: every account on the box can read it.
import { createHash } from "node:crypto";
import { looksSecret } from "./events.ts";
import { canonical } from "./statement.ts";
import { isBootId } from "./boot.ts";
import { idOf, isId, type Rand, realRand } from "./ids.ts";
import { isObj, plain, readOwnedJson, type Read, time, updateOwnedJson, type WriteRules } from "./rootfile.ts";
import { guard } from "../copy/index.ts";

export const PENDING_V = 1;
export const LAPSE_MS = 24 * 3600_000;
export const PENDING_MAX = 20;
// confirm shows every line, paged; a change with more lines than this is refused when raised, never cut.
export const SHOWS_MAX = 200;
export const LINE_MAX = 120;
export const PAYLOAD_MAX = 8 * 1024;
export const PENDING_MAX_BYTES = 1024 * 1024;
export const KINDS = ["approver-add", "approver-rotate", "settings", "signers"] as const;
export type Kind = (typeof KINDS)[number];

export interface Pending {
  id: string;
  kind: Kind;
  subject: string; // what it changes: a key's fingerprint, a rule's id, "settings", "signers"
  shows: string[];
  actor: string;
  askedAt: number;
  lapsesAt: number;
  op?: string;
  boot?: string;
  monoAt?: number;
  payload: unknown;
  digest: string; // the same change asked twice is one entry
}
export interface PendingState {
  v: 1;
  items: Pending[];
}
export const noPending = (): PendingState => ({ v: 1, items: [] });

const canon = (v: unknown) => JSON.stringify(v);
// Over canonical JSON, so the same change with its keys in another order is the same digest.
export const digestOf = (kind: Kind, subject: string, payload: unknown) => {
  const c = canonical({ kind, subject, payload: payload ?? null }, 6);
  return c === undefined ? "" : createHash("sha256").update(JSON.stringify(c)).digest("hex");
};
// One clock the box can't read makes every item lapse: a pending change never waits on a guess.
export interface Moment {
  wall: number;
  mono: number | undefined;
  boot: string | undefined;
}
// Wall clock, mono time and boot all count, so no clock step, either way, keeps an item alive past its
// 24 hours. A pending change doesn't survive a restart.
const live = (p: { askedAt: number; lapsesAt: number; boot?: string; monoAt?: number }, m: Moment) => {
  if (m.mono === undefined || m.boot === undefined || p.monoAt === undefined || p.boot === undefined) return false;
  if (m.wall >= p.lapsesAt || m.wall < p.askedAt) return false;
  if (p.boot !== m.boot) return false;
  return m.mono - p.monoAt < LAPSE_MS;
};

function itemProblem(p: unknown): string | undefined {
  if (!isObj(p)) return guard.pendingNotObject;
  if (!isId("pc", p.id)) return guard.pendingIdBad;
  if (!(KINDS as readonly unknown[]).includes(p.kind)) return guard.pendingKindBad;
  if (!plain(p.subject, 80) || !plain(p.actor, 120)) return guard.pendingSubjectBad;
  if (!Array.isArray(p.shows) || p.shows.length < 1 || p.shows.length > SHOWS_MAX || !p.shows.every((l) => plain(l, LINE_MAX))) return guard.pendingLinesBad;
  if (!time(p.askedAt) || !time(p.lapsesAt) || (p.lapsesAt as number) - (p.askedAt as number) !== LAPSE_MS) return guard.pendingTimesBad;
  if (p.op !== undefined && !isId("op", p.op)) return guard.pendingOpBad;
  if ((p.boot !== undefined && !isBootId(p.boot)) || (p.monoAt !== undefined && !Number.isSafeInteger(p.monoAt))) return guard.pendingBootBad;
  if (Buffer.byteLength(canon(p.payload ?? null)) > PAYLOAD_MAX) return guard.pendingPayloadBig;
  if (p.digest === "" || p.digest !== digestOf(p.kind as Kind, p.subject as string, p.payload)) return guard.pendingDigestBad;
  if (looksSecret(canon(p))) return guard.pendingSecret;
  return undefined;
}

export function parsePending(v: unknown): PendingState | string {
  if (!isObj(v) || v.v !== PENDING_V || !Array.isArray(v.items) || v.items.length > PENDING_MAX) return guard.pendingNotAFile;
  // Standing rules aren't read, so an item of that kind is dropped.
  const items = v.items.filter((p) => !(isObj(p) && p.kind === "rule"));
  for (const p of items) {
    const why = itemProblem(p);
    if (why) return why;
  }
  const ids = items.map((p) => (p as Pending).id);
  if (new Set(ids).size !== ids.length) return guard.pendingIdTwice;
  return { ...v, items } as unknown as PendingState;
}

export interface Ask {
  kind: Kind;
  subject: string;
  shows: string[];
  actor: string;
  op?: string;
  payload: unknown;
}

export function showLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const l = String(raw).replace(/[^\x20-\x7e]/g, "?");
    out.push(l.slice(0, LINE_MAX));
    for (let i = LINE_MAX; i < l.length; i += LINE_MAX - 4) out.push(`    ${l.slice(i, i + LINE_MAX - 4)}`);
  }
  return out;
}

export type Raised = { ok: true; state: PendingState; item: Pending; again: boolean } | { ok: false; why: string };

export function raise(s: PendingState, a: Ask, at: Moment, rand: Rand = realRand): Raised {
  const m = at;
  const now = m.wall;
  if (m.mono === undefined || m.boot === undefined) return { ok: false, why: guard.pendingNoClock };
  const digest = digestOf(a.kind, a.subject, a.payload);
  if (!digest) return { ok: false, why: guard.pendingPayloadNotKept };
  const shows = showLines(a.shows);
  if (shows.length < 1 || shows.length > SHOWS_MAX) return { ok: false, why: guard.pendingTooLong(shows.length, SHOWS_MAX) };
  const same = s.items.find((p) => live(p, at) && p.digest === digest);
  if (same) return { ok: true, state: s, item: same, again: true };
  // Lapsed items count too, until the keeping pass removes them.
  if (s.items.length >= PENDING_MAX) return { ok: false, why: guard.pendingFull(PENDING_MAX) };
  const item: Pending = { id: idOf("pc", now, rand), kind: a.kind, subject: a.subject, shows, actor: a.actor, askedAt: now, lapsesAt: now + LAPSE_MS, ...(a.op !== undefined ? { op: a.op } : {}), ...(m.boot !== undefined ? { boot: m.boot } : {}), ...(m.mono !== undefined ? { monoAt: m.mono } : {}), payload: a.payload, digest };
  const why = itemProblem(item);
  if (why) return { ok: false, why };
  return { ok: true, state: { v: 1, items: [...s.items, item] }, item, again: false };
}

export function lapse(s: PendingState, at: Moment): { state: PendingState; lapsed: Pending[] } {
  const lapsed = s.items.filter((p) => !live(p, at));
  return lapsed.length ? { state: { v: 1, items: s.items.filter((p) => live(p, at)) }, lapsed } : { state: s, lapsed };
}

export const waiting = (s: PendingState, at: Moment): Pending[] => s.items.filter((p) => live(p, at)).sort((a, b) => a.askedAt - b.askedAt);

export type Taken = { ok: true; state: PendingState; item: Pending } | { ok: false; why: string };

export function answer(s: PendingState, id: string, at: Moment): Taken {
  const item = s.items.find((p) => p.id === id);
  if (!item) return { ok: false, why: guard.pendingNothingWaits };
  if (!live(item, at)) return { ok: false, why: guard.pendingLapsed };
  return { ok: true, state: { v: 1, items: s.items.filter((p) => p.id !== id) }, item };
}

// Narrowing never waits, and makes a waiting widening moot: removing a key drops any wait to add it.
export function drop(s: PendingState, match: (p: Pending) => boolean): { state: PendingState; dropped: Pending[] } {
  const dropped = s.items.filter(match);
  return dropped.length ? { state: { v: 1, items: s.items.filter((p) => !match(p)) }, dropped } : { state: s, dropped };
}

export function readPending(path: string, rootUid = 0): Read<PendingState> {
  return readOwnedJson(path, { owner: rootUid, max: PENDING_MAX_BYTES }, parsePending);
}

// Under the file's lock, so a lapse and a confirm at the same time never undo each other.
export function updatePending<O>(path: string, o: { rootUid?: number; chown?: WriteRules["chown"] }, change: (s: PendingState) => Promise<{ state: PendingState; out: O }> | { state: PendingState; out: O }): Promise<O> {
  const owner = o.rootUid ?? 0;
  return updateOwnedJson(path, { owner, max: PENDING_MAX_BYTES }, parsePending, noPending, async (s) => {
    const r = await change(s);
    if (r.state !== s) {
      const back = parsePending(JSON.parse(JSON.stringify(r.state)));
      if (typeof back === "string") throw new Error(guard.pendingReadBack(back));
    }
    return r;
  }, { mode: 0o644, owner, ...(o.chown ? { chown: o.chown } : {}) });
}
