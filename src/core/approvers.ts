// Pinned approver keys: not in settings, so no PR can move them. A key cleared at the box stays out.
// The caller enforces who: trustFirst and reset need an admin at the box and a typed yes; add and
// replace wait for confirm at the box; remove is a signed request by another pinned key.
import { approverKeyProblem, fingerprint } from "../approver.ts";
import { isObj, readOwnedJson, type Read, time, updateOwnedJson, type WriteRules } from "./rootfile.ts";
import { guard } from "../copy/index.ts";

export const APPROVERS_V = 1;
export const KEYS_MAX = 3;
export const CLEARED_MAX = 50;
export const APPROVERS_MAX_BYTES = 32 * 1024;
export const HOWS = ["screen", "install", "confirm", "rotate", "migrated"] as const;
export type How = (typeof HOWS)[number];
const FP = /^SHA256:[A-Za-z0-9+/]{43}$/;

export interface Pinned {
  key: string;
  fingerprint: string;
  pinnedAt: number;
  how: How;
  gen: number;
}
export interface Approvers {
  v: 1;
  gen: number;
  keys: Pinned[];
  cleared: string[]; // never pinned again
}
export const noApprovers = (): Approvers => ({ v: 1, gen: 0, keys: [], cleared: [] });

export function parseApprovers(v: unknown): Approvers | string {
  if (!isObj(v) || v.v !== APPROVERS_V) return guard.approversNotAFile;
  if (!Number.isSafeInteger(v.gen) || (v.gen as number) < 0) return guard.approversGenerationBad;
  if (!Array.isArray(v.keys) || v.keys.length > KEYS_MAX) return guard.approversKeysBad;
  for (const k of v.keys) {
    if (!isObj(k) || approverKeyProblem(k.key) !== undefined) return guard.approversKeyNotApprover;
    if (k.fingerprint !== fingerprint(k.key as string)) return guard.approversKeyFingerprintWrong;
    if (!time(k.pinnedAt) || !(HOWS as readonly unknown[]).includes(k.how) || !Number.isSafeInteger(k.gen) || (k.gen as number) < 1 || (k.gen as number) > (v.gen as number)) return guard.approversKeyRecordBad;
  }
  const fps = v.keys.map((k) => (k as Pinned).fingerprint);
  if (new Set(fps).size !== fps.length) return guard.approversKeyTwice;
  if (!Array.isArray(v.cleared) || v.cleared.length > CLEARED_MAX || !v.cleared.every((c) => typeof c === "string" && FP.test(c))) return guard.approversClearedBad;
  if (fps.some((f) => (v.cleared as string[]).includes(f))) return guard.approversClearedIsPinned;
  return v as unknown as Approvers;
}

export type Change = { ok: true; state: Approvers; said: string } | { ok: false; why: string };
const no = (why: string): Change => ({ ok: false, why });

export const pinnedKeys = (s: Approvers): string[] => s.keys.map((k) => k.key);
export const findKey = (s: Approvers, fp: string): Pinned | undefined => s.keys.find((k) => k.fingerprint === fp);

function canPin(s: Approvers, key: string): string | undefined {
  const bad = approverKeyProblem(key);
  if (bad) return bad;
  const fp = fingerprint(key);
  if (s.cleared.includes(fp)) return guard.approversKeyCleared(fp);
  if (findKey(s, fp)) return guard.approversKeyPinnedAlready(fp);
  return undefined;
}

export function trustFirst(s: Approvers, key: string, now: number, how: "screen" | "install"): Change {
  if (s.keys.length) return no(guard.approversFirstKeyPinned);
  const why = canPin(s, key);
  if (why) return no(why);
  const gen = s.gen + 1;
  const fp = fingerprint(key);
  return { ok: true, state: { ...s, gen, keys: [{ key, fingerprint: fp, pinnedAt: now, how, gen }] }, said: guard.approversPinned(fp) };
}

export function addKey(s: Approvers, key: string, now: number): Change {
  if (!s.keys.length) return no(guard.approversNoKeyYet);
  if (s.keys.length >= KEYS_MAX) return no(guard.approversFull(KEYS_MAX));
  const why = canPin(s, key);
  if (why) return no(why);
  const gen = s.gen + 1;
  const fp = fingerprint(key);
  return { ok: true, state: { ...s, gen, keys: [...s.keys, { key, fingerprint: fp, pinnedAt: now, how: "confirm", gen }] }, said: guard.approversPinnedBeside(fp, s.keys.length, s.keys.length === 1 ? "" : "s") };
}

export function replaceKey(s: Approvers, oldFp: string, key: string, now: number): Change {
  const old = findKey(s, oldFp);
  if (!old) return no(guard.approversNotPinnedAnyMore(oldFp));
  const why = canPin(s, key);
  if (why) return no(why);
  const gen = s.gen + 1;
  const fp = fingerprint(key);
  const keys = s.keys.map((k) => (k.fingerprint === oldFp ? { key, fingerprint: fp, pinnedAt: now, how: "rotate" as const, gen } : k));
  return { ok: true, state: { ...s, gen, keys }, said: guard.approversReplaced(oldFp, fp) };
}

export function resetKeys(s: Approvers): Change {
  if (!s.keys.length) return { ok: true, state: s, said: guard.approversNoneWasPinned };
  const fps = s.keys.map((k) => k.fingerprint);
  return { ok: true, state: { ...s, gen: s.gen + 1, keys: [], cleared: keepCleared([...s.cleared, ...fps]) }, said: guard.approversCleared(fps.length, fps.length === 1 ? "" : "s", fps.join(", ")) };
}

const keepCleared = (l: string[]) => [...new Set(l)].slice(-CLEARED_MAX);

// A file that can't be read pins nothing: no signature checks against it.
export function readApprovers(path: string, rootUid = 0): Read<Approvers> {
  return readOwnedJson(path, { owner: rootUid, max: APPROVERS_MAX_BYTES }, parseApprovers);
}

export function updateApprovers(path: string, o: { rootUid?: number; chown?: WriteRules["chown"] }, change: (s: Approvers) => Change): Promise<Change> {
  const owner = o.rootUid ?? 0;
  return updateOwnedJson<Approvers, Change>(path, { owner, max: APPROVERS_MAX_BYTES }, parseApprovers, noApprovers, (s) => {
    const c = change(s);
    if (!c.ok) return { state: s, out: c };
    const back = parseApprovers(JSON.parse(JSON.stringify(c.state)));
    if (typeof back === "string") throw new Error(guard.approversReadBack(back));
    return { state: c.state, out: c };
  }, { mode: 0o644, owner, ...(o.chown ? { chown: o.chown } : {}) });
}

// The first pinned key lets the box make and keep pool accounts, and the tailnet policy name them.
export function poolTrust(path: string, rootUid = 0): string | undefined {
  const a = readApprovers(path, rootUid);
  return a.kind === "ok" ? pinnedKeys(a.value)[0] : undefined;
}
