// Approver keys on the box. Anyone with the agent account can offer a key; only an admin's yes,
// against the fingerprint the box itself shows, pins one. A rotation needs the old key's signature
// and an admin's yes at confirm.
import { approverKeyProblem, fingerprint, FINGERPRINT } from "./approver.ts";
import { readApprovers, replaceKey, resetKeys, trustFirst, updateApprovers, addKey, type Change } from "./core/approvers.ts";
import { bootId, monoNow } from "./core/boot.ts";
import type { Answer, HandlerCtx, UnsignedHandler } from "./core/dispatch.ts";
import type { EventLog } from "./core/events.ts";
import { begin, end, listOps, type Op, type OpFolder, readOp, toPhase, writeOp, opEvent } from "./core/ops.ts";
import { drop, type Moment, type Pending, raise, type Raised, updatePending } from "./core/pending.ts";
import type { RootState } from "./core/paths.ts";
import { isObj, readOwnedJson, writeOwnedText, type WriteRules } from "./core/rootfile.ts";
import type { Sys } from "./sys.ts";
import { opType } from "./optypes/index.ts";
import { ROTATE } from "./optypes/keys.ts";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { guard, guard as guardText } from "./copy/index.ts";

export const grouped = (fp: string) => `SHA256:${fp.replace(/^SHA256:/, "").match(/.{1,4}/g)!.join(" ")}`;
export const KEY_TYPE = "sk-ecdsa-sha2-nistp256@openssh.com";
// The base64 alone travels as a word: no space for the agent shell to split.
export const KEY_B64 = /^[A-Za-z0-9+/]{100,400}={0,2}$/;
export const keyOf = (b64: string) => `${KEY_TYPE} ${b64}`;
export const OFFER_KIND = "approver-offer";
export const OFFER_FOR_MS = 60 * 60_000;
export const offerPath = (s: Pick<RootState, "dir">) => join(s.dir, "approver-offer.json");

export interface KeysCtx {
  sys: Pick<Sys, "run" | "now">;
  state: RootState;
  rootUid: number;
  chown?: WriteRules["chown"];
  events: EventLog;
}
const w = (c: Pick<KeysCtx, "rootUid" | "chown">) => ({ rootUid: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) });
const opsOf = (c: Pick<KeysCtx, "state" | "rootUid" | "chown">): OpFolder => ({ dir: c.state.ops, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) });

export async function momentOf(sys: Pick<Sys, "run" | "now">): Promise<Moment> {
  return { wall: sys.now(), mono: await monoNow(sys).catch(() => undefined), boot: await bootId(sys).catch(() => undefined) };
}

export type Offer = { v: 1; key: string; at: number };
export function offerProblem(body: Record<string, unknown>): string | undefined {
  if (Object.keys(body).join(",") !== "key" || typeof body.key !== "string" || !KEY_B64.test(body.key)) return guard.approverOfferShape;
  return approverKeyProblem(keyOf(body.key));
}
export function readOffer(s: Pick<RootState, "dir">, rootUid: number, now: number): Offer | undefined {
  const r = readOwnedJson(offerPath(s), { owner: rootUid, max: 4096 }, (v) => (isObj(v) && v.v === 1 && typeof v.key === "string" && approverKeyProblem(v.key) === undefined && Number.isSafeInteger(v.at) ? (v as unknown as Offer) : guard.approverOfferNotOne));
  if (r.kind !== "ok") return undefined;
  return now - r.value.at <= OFFER_FOR_MS && r.value.at <= now ? r.value : undefined;
}
export const OFFER_HANDLER: UnsignedHandler = {
  kind: OFFER_KIND,
  check: offerProblem,
  async apply(c, r) {
    const key = keyOf(r.body.key as string);
    const a = readApprovers(c.state.approvers, c.rootUid);
    if (a.kind === "ok" && a.value.cleared.includes(fingerprint(key))) return { ok: false, code: "denied", said: guard.approverOfferKeyCleared };
    writeOwnedText(offerPath(c.state), `${JSON.stringify({ v: 1, key, at: c.now })}\n`, { mode: 0o644, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) });
    const pinned = a.kind === "ok" && a.value.keys.length > 0;
    return { ok: true, said: pinned ? guard.approverOfferPinnedAlready(fingerprint(key)) : guard.approverOfferWaiting(fingerprint(key)) };
  },
};

export interface AtBox extends KeysCtx {
  say(line: string): void;
  ask(prompt: string): Promise<string>;
  yes: boolean; // -y, at the box's own terminal
  admin: string;
}

export async function trustApprover(d: AtBox): Promise<number> {
  const a = readApprovers(d.state.approvers, d.rootUid);
  if (a.kind === "bad") return (d.say(guard.approverTrustUnreadable(a.why)), 1);
  if (a.kind === "ok" && a.value.keys.length) return (d.say(guard.approverTrustAlreadyPinned(a.value.keys.map((k) => k.fingerprint).join(", "))), 1);
  const offer = readOffer(d.state, d.rootUid, d.sys.now());
  if (!offer) return (d.say(guard.approverTrustNoOffer), 1);
  const fp = fingerprint(offer.key);
  d.say(guard.approverTrustOffered(fp));
  // Groups of four, as the controller shows it, so the two are compared group by group.
  d.say(`  ${grouped(fp)}`);
  d.say(guard.approverTrustCheck);
  if (!d.yes && (await d.ask(guard.approverTrustAsk)).trim().toLowerCase() !== "yes") return (d.say(guard.notPinnedNothingChanged), 1);
  const r = await updateApprovers(d.state.approvers, w(d), (s) => trustFirst(s, offer.key, d.sys.now(), "screen"));
  if (!r.ok) return (d.say(guard.notPinned(r.why)), 1);
  rmSync(offerPath(d.state), { force: true });
  d.events.write({ type: "key.trusted", actor: guardText.adminActor(d.admin), subject: "box", text: guard.approverPinnedEvent(fp), data: { key: "approver", fingerprint: fp } });
  d.say(r.said);
  return 0;
}

export async function resetApprover(d: AtBox): Promise<number> {
  const a = readApprovers(d.state.approvers, d.rootUid);
  const fps = a.kind === "ok" ? a.value.keys.map((k) => k.fingerprint) : [];
  if (a.kind !== "bad" && !fps.length) return (d.say(guard.approverResetNonePinned), 0);
  d.say(a.kind === "bad" ? guard.approverResetUnreadable(a.why) : guard.approverResetPins(fps.join(", ")));
  d.say(guard.approverResetWarning);
  if (!d.yes && (await d.ask(guard.approverResetAsk)).trim().toLowerCase() !== "yes") return (d.say(guard.notClearedNothingChanged), 1);
  let r: Change;
  if (a.kind === "bad") {
    rmSync(d.state.approvers, { force: true });
    r = { ok: true, state: { v: 1, gen: Math.floor(d.sys.now() / 1000), keys: [], cleared: [] }, said: guard.approverResetCleared };
    await updateApprovers(d.state.approvers, w(d), () => r);
  } else r = await updateApprovers(d.state.approvers, w(d), resetKeys);
  if (!r.ok) return (d.say(guard.notCleared(r.why)), 1);
  // A rotation waiting for confirm can't pin a key into the cleared box.
  const dropped = await updatePending(d.state.pending, w(d), (s) => {
    const x = drop(s, (p) => p.kind === "approver-rotate" || p.kind === "approver-add");
    return { state: x.state, out: x.dropped };
  });
  for (const p of dropped) endApproverOp(d, p.op, "failed", guard.approverResetOpEnd);
  d.events.write({ type: "key.reset", actor: guardText.adminActor(d.admin), subject: "box", text: r.said, data: { key: "approver", cleared: fps } });
  d.say(guard.approverResetNext(r.said));
  return 0;
}

export const NEW_KEY = /^[A-Za-z0-9+/]{100,400}={0,2}$/;
export function newKeyProblem(b64: unknown): string | undefined {
  if (typeof b64 !== "string" || !NEW_KEY.test(b64)) return guard.approverRotateNeedsNew;
  return approverKeyProblem(keyOf(b64));
}

const signerFp = (actor: string) => /key (SHA256:[A-Za-z0-9+/]{43})\)?$/.exec(actor)?.[1];

export const raiseApproverRotate = (c: RaiseCtx, newB64: string, actor: string) => raiseApprover(c, "rotate", newB64, actor);

// A paired controller signs in the key the box holds as its current offer; an admin's yes pins it.
export const raiseApproverAdd = (c: RaiseCtx, newB64: string, actor: string) => raiseApprover(c, "add", newB64, actor);

type RaiseCtx = Pick<HandlerCtx, "sys" | "state" | "rootUid" | "chown" | "events" | "now">;
async function raiseApprover(c: RaiseCtx, how: "rotate" | "add", newB64: string, actor: string): Promise<Answer> {
  const from = signerFp(actor);
  if (!from || !FINGERPRINT.test(from)) return { ok: false, code: "denied", said: guard.approverRotateNotSigned };
  const key = keyOf(newB64);
  const fp = fingerprint(key);
  const a = readApprovers(c.state.approvers, c.rootUid);
  if (a.kind !== "ok" || !a.value.keys.some((k) => k.fingerprint === from)) return { ok: false, code: "denied", said: guard.approverRotateNotPinned(from) };
  if (a.value.cleared.includes(fp)) return { ok: false, code: "denied", said: guard.approverRotateKeyCleared(fp) };
  if (a.value.keys.some((k) => k.fingerprint === fp)) return { ok: true, said: guard.approverRotatePinnedAlready(fp) };
  if (how === "add") {
    const offer = readOffer(c.state, c.rootUid, c.now);
    if (!offer || offer.key !== key) return { ok: false, code: "not-found", said: guard.approverAddNoOffer(fp) };
    if (a.value.keys.length >= 3) return { ok: false, code: "failed", said: guard.approverAddFull };
  }
  const ops = opsOf(c);
  const m = await momentOf(c.sys);
  const b = begin(listOps(ops).ops, opType(ROTATE.approver), { subject: "box", params: { from, to: fp, how }, actor }, c.now);
  if (b.kind === "busy") return { ok: false, code: "busy", said: b.why, op: b.op.id };
  const shows = how === "rotate"
    ? [guard.approverRotateShowsTitle, guard.approverRotateShowsFrom(from), guard.approverRotateShowsTo(fp), guard.approverRotateShowsAsked, guard.approverRotateShowsCheck]
    : [guard.approverAddShowsTitle, guard.approverAddShowsNew(fp), guard.approverAddShowsApprovedBy(from), guard.approverAddShowsOffered, guard.approverAddShowsCheck];
  const r = await updatePending<Raised | { busy: true }>(c.state.pending, w(c), (s) => {
    const x = raise(s, { kind: how === "rotate" ? "approver-rotate" : "approver-add", subject: how === "rotate" ? from : fp, shows, actor, op: b.op.id, payload: { from, key } }, m);
    // A different change already waiting is busy, so nothing waits that no op or event names.
    if (b.kind === "attach" && x.ok && !x.again) return { state: s, out: { busy: true } };
    return x.ok ? { state: x.state, out: x } : { state: s, out: x };
  });
  if ("busy" in r) return { ok: false, code: "busy", said: guard.approverChangeBusy(b.op.id), op: b.op.id };
  if (!r.ok) return { ok: false, code: "failed", said: r.why };
  const opId = r.item.op ?? b.op.id;
  if (b.kind === "start" && !r.again) {
    writeOp(ops, b.op);
    const e = opEvent(undefined, b.op);
    if (e) c.events.write(e);
    c.events.write({ type: `key.${how}-asked`, op: b.op.id, actor, subject: "box", text: how === "rotate" ? guard.approverRotateAskedEvent(from, fp) : guard.approverAddAskedEvent(fp, from), data: { key: "approver", from, to: fp } });
  }
  return { ok: false, code: "needs-confirm", said: guard.approverChangeNeedsConfirm(fp, how === "rotate" ? guard.approverChangeUntil(from) : ""), op: opId };
}

export async function applyApprover(c: KeysCtx & { actor: string }, p: Pending): Promise<{ ok: boolean; said: string }> {
  const pl = isObj(p.payload) ? p.payload : {};
  const key = typeof pl.key === "string" ? pl.key : "";
  if (approverKeyProblem(key)) return { ok: false, said: guard.approverChangeKeyNotApprover };
  if (p.op) {
    const op = readOp(opsOf(c), p.op);
    if (op.kind === "ok" && op.value.state !== "running") return { ok: false, said: guard.approverChangeOpEnded(p.op, op.value.state) };
    if (op.kind === "ok") writeOp(opsOf(c), toPhase(op.value, "pinning"));
  }
  const now = c.sys.now();
  const r = await updateApprovers(c.state.approvers, w(c), (s) => (p.kind === "approver-rotate" ? replaceKey(s, String(pl.from ?? ""), key, now) : addKey(s, key, now)));
  if (!r.ok) {
    endApproverOp(c, p.op, "failed", r.why);
    return { ok: false, said: r.why };
  }
  const fp = fingerprint(key);
  const o = readOffer(c.state, c.rootUid, c.sys.now());
  if (o?.key === key) rmSync(offerPath(c.state), { force: true });
  c.events.write({ type: "key.pinned", ...(p.op ? { op: p.op } : {}), actor: c.actor, subject: "box", text: r.said, data: { key: "approver", fingerprint: fp, ...(typeof pl.from === "string" ? { from: pl.from } : {}) } });
  endApproverOp(c, p.op, "succeeded");
  return { ok: true, said: r.said };
}

export function endApproverOp(c: Pick<KeysCtx, "state" | "rootUid" | "chown" | "events" | "sys">, id: string | undefined, state: "succeeded" | "failed" | "cancelled", why?: string): void {
  if (!id) return;
  const ops = opsOf(c);
  const r = readOp(ops, id);
  if (r.kind !== "ok" || r.value.state !== "running") return;
  const next = end(r.value, state, c.sys.now(), why ? { why } : {});
  writeOp(ops, next);
  const e = opEvent(r.value, next);
  if (e) c.events.write(e);
}

export async function dropApproverWait(c: Pick<HandlerCtx, "state" | "rootUid" | "chown">, op: string): Promise<number> {
  const out = await updatePending(c.state.pending, w(c), (s) => {
    const x = drop(s, (p) => p.op === op && (p.kind === "approver-rotate" || p.kind === "approver-add"));
    return { state: x.state, out: x.dropped.length };
  });
  return out;
}

export type { Op };

// The admin sees each fingerprint at the box before the yes; the file replaces the whole pinned set.
export async function trustRelease(d: AtBox & { file: string; signersFile: string }): Promise<number> {
  const { signersProblem, signerPrints } = await import("./release.ts");
  const { lstatSync, readFileSync: read } = await import("node:fs");
  let text: string;
  try {
    const st = lstatSync(d.file);
    if (!st.isFile() || st.size > 4096) return (d.say(guard.releaseKeysFileNotPlain(d.file)), 1);
    text = read(d.file, "utf8");
  } catch {
    return (d.say(guard.releaseKeysFileUnreadable(d.file)), 1);
  }
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const signers = `${lines.map((l) => (l.startsWith("taskbox-release ") ? l : `taskbox-release namespaces="taskbox-release" ${l.split(/\s+/).slice(0, 2).join(" ")}`)).join("\n")}\n`;
  const why = signersProblem(signers);
  if (why) return (d.say(guard.releaseKeysNotPinned(why)), 1);
  const fps = signerPrints(signers);
  d.say(guard.releaseKeysIn);
  for (const fp of fps) d.say(`  ${grouped(fp)}`);
  d.say(guard.releaseKeysCheck);
  if (!d.yes && (await d.ask(guard.releaseKeysAsk)).trim().toLowerCase() !== "yes") return (d.say(guardText.notPinnedNothingChanged), 1);
  const { readSigners } = await import("./update/box.ts");
  const was = readSigners(d.signersFile, signers, d.rootUid);
  writeOwnedText(d.signersFile, `${JSON.stringify({ v: 1, pinned: signers, ...(was.revoked ? { revoked: was.revoked } : {}) })}\n`, { mode: 0o644, owner: d.rootUid, ...(d.chown ? { chown: d.chown } : {}) });
  d.events.write({ type: "key.trusted", actor: guardText.adminActor(d.admin), subject: "box", text: guard.releaseKeysPinnedEvent(fps.length === 1 ? "key" : "keys", fps.join(", ")), data: { key: "release", fingerprints: fps } });
  d.say(guard.releaseKeysPinned(fps.join(", ")));
  return 0;
}
