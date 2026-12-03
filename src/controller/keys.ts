// The controller's side of the key flows. Everything signed goes through one Signer, under taskbox-control.
import { github } from "../copy/index.ts";
import { createHash, randomBytes } from "node:crypto";
import { fingerprint } from "../approver.ts";
import { argsOf, signedWord, statementFor, statementText } from "../core/statement.ts";
import { parseAsk } from "../connectflow.ts";
import { keyOf } from "../approverkeys.ts";
import { LOGIN, openSealed, sealPair } from "../tsrotate.ts";

export type Signed = { ok: true; signature: string } | { ok: false; why: string };
export type Signer = (message: Uint8Array) => Promise<Signed>;
export type Answer = { exit: number; result?: Record<string, unknown> | null; error?: { code: string; message: string } | null; lines?: string[] };
export interface BoxLink {
  name: string;
  installId: string;
  paired?: import("./home.ts").Paired;
  run(words: string[]): Promise<Answer | undefined>;
}
export interface Deps {
  signer: Signer;
  say(line: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

function argsFor(words: string[], opts: Record<string, string>) {
  return argsOf({ args: words, opts, flags: {} });
}

// A nonce that moved on while signing is signed again once, never twice.
export async function signedRun(d: Deps, box: BoxLink, path: string[], words: string[], opts: Record<string, string>): Promise<Answer | { why: string }> {
  for (let tries = 0; tries < 2; tries++) {
    const n = await box.run(["nonce", "box", "--json"]);
    if (!n) return { why: github.awayBoxCantBeReached(box.name) };
    const nonce = n.result?.nonce;
    if (typeof nonce !== "string") return { why: github.awayGaveNoNonce(box.name, n.error?.message ?? github.awayAnswerHadNone) };
    const s = statementFor({ box: box.installId, action: path.join("."), args: argsFor(words, opts), subject: "box", nonce, now: d.now() });
    const sig = await d.signer(new TextEncoder().encode(statementText(s)));
    if (!sig.ok) return { why: sig.why };
    const line = [...path, ...words, ...Object.entries(opts).flatMap(([k, v]) => [`--${k}`, v]), "--signed", signedWord(s, sig.signature), "--json"];
    const a = await box.run(line);
    if (!a) return { why: github.awayBoxCantBeReached(box.name) };
    if (a.error?.code === "stale-state" && tries === 0) {
      d.say(github.awayNonceMovedWhileSigning(box.name));
      continue;
    }
    return a;
  }
  return { why: github.awayNonceMovedTwice(box.name) };
}

// making: a new Secure Enclave key beside the old one until every box pins it. A box that is offline or refuses keeps the old key, and is named.
export type BoxState = { box: string; state: "waiting" | "pinned" | "offline" | "refused"; why?: string; op?: string };
export async function rotateApprover(d: Deps & { boxes: BoxLink[]; makeNew(): Promise<{ key: string } | { why: string }> }): Promise<{ key?: string; boxes: BoxState[] }> {
  d.say(github.awayMakingKey);
  const made = await d.makeNew();
  if ("why" in made) return (d.say(github.awayNotRotated(made.why)), { boxes: [] });
  const b64 = made.key.split(" ")[1] ?? made.key;
  const fp = fingerprint(keyOf(b64));
  d.say(github.awayNewKeyIs(fp));
  const out: BoxState[] = [];
  for (const box of d.boxes) {
    const p = await pins(box);
    if (!p) {
      out.push({ box: box.name, state: "offline", why: github.awayBoxCantBeReached(box.name) });
      continue;
    }
    if (p.pinned.includes(fp)) {
      out.push({ box: box.name, state: "pinned" });
      continue;
    }
    const a = await signedRun(d, box, ["key", "rotate"], ["approver"], { new: b64 });
    if ("why" in a) out.push({ box: box.name, state: /reached/.test(a.why) ? "offline" : "refused", why: a.why });
    else if (a.error?.code === "needs-confirm") out.push({ box: box.name, state: "waiting", ...(typeof a.result?.op === "string" ? { op: a.result.op } : {}) });
    else if (a.exit === 0) out.push({ box: box.name, state: "pinned" });
    else out.push({ box: box.name, state: "refused", why: a.error?.message ?? github.awayExit(a.exit) });
  }
  for (const s of out) d.say(github.awayBoxState(s.box, s.state === "waiting" ? github.awayWaitsForConfirm(s.box, fp) : s.state === "pinned" ? github.awayPinsAlready : github.awayKeepsOld(s.state, s.why ? github.awayKeepsOldWhy(s.why) : "")));
  return { key: b64, boxes: out };
}

// A box with no key shows the fingerprint at key trust approver; a box that pins one waits for a paired controller to approve, then for confirm at its screen.
export async function offerAndWait(d: Deps & { box: BoxLink; key: string; waitMs?: number }): Promise<boolean> {
  const b64 = d.key.split(" ")[1] ?? d.key;
  const fp = fingerprint(keyOf(b64));
  const o = await d.box.run(["key", "offer", "approver", "--key", b64, "--json"]);
  if (!o || o.exit !== 0) return (d.say(github.awayDidntTakeOffer(d.box.name, o?.error?.message ?? github.awayCantBeReached)), false);
  const fresh = await pins(d.box);
  if (fresh === undefined) return (d.say(github.awayKeysCantBeRead(d.box.name)), false);
  if (fresh.pinned.includes(fp)) return (d.say(github.awayPinsThisKey(d.box.name)), true);
  d.say(fresh.pinned.length ? github.awayPinsAnotherKey(d.box.name, fp) : github.awayTrustApprover(fp));
  const limit = d.waitMs ?? 30 * 60_000;
  const until = d.now() + limit;
  for (let polls = 0; d.now() < until && polls * 5_000 < limit; polls++) {
    await d.sleep(5_000);
    const p = await pins(d.box);
    if (p?.pinned.includes(fp)) return (d.say(github.awayPinsFp(d.box.name, fp)), true);
  }
  d.say(github.awayNotPinnedYet(d.box.name, fp));
  return false;
}

async function pins(box: BoxLink): Promise<{ pinned: string[]; offered?: { b64: string; fp: string } } | undefined> {
  const a = await box.run(["key", "list", "--json"]);
  const rows = a?.result?.keys;
  if (!Array.isArray(rows)) return undefined;
  const ap = rows.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && (r as Record<string, unknown>).key === "approver");
  const pinned = ap.filter((r) => typeof r.fingerprint === "string" && r.offered === undefined).map((r) => r.fingerprint as string);
  const off = ap.find((r) => typeof r.offered === "string");
  return { pinned, ...(off ? { offered: { b64: off.offered as string, fp: fingerprint(keyOf(off.offered as string)) } } : {}) };
}

export async function approveSecond(d: Deps & { box: BoxLink }): Promise<boolean> {
  const p = await pins(d.box);
  if (!p) return (d.say(github.awayKeysCantBeRead(d.box.name)), false);
  if (!p.offered) return (d.say(github.awayNoOffer(d.box.name)), false);
  d.say(github.awayHoldsNewKey(d.box.name, p.offered.fp));
  const a = await signedRun(d, d.box, ["key", "add"], ["approver"], { new: p.offered.b64 });
  if ("why" in a) return (d.say(github.awayNotApproved(a.why)), false);
  if (a.error?.code !== "needs-confirm") return (d.say(a.error?.message ?? github.awayBoxPinsItAlready), a.exit === 0);
  d.say(github.awayApproved(d.box.name, p.offered.fp));
  return true;
}

// The box seals its sign-in link to a key made here for this request; only this process opens it.
export async function rotateTailscale(d: Deps & { box: BoxLink; open(url: string): void; waitMs?: number }): Promise<Answer | { why: string }> {
  const k = sealPair();
  const a = await signedRun(d, d.box, ["key", "rotate"], ["tailscale"], { seal: k.pub });
  if ("why" in a) return a;
  const op = a.result?.op;
  if (a.exit !== 0 || typeof op !== "string") return { why: a.error?.message ?? github.awayBoxStartedNoRotation };
  d.say(github.awayTailscaleDrains(d.box.name, op));
  const until = d.now() + (d.waitMs ?? 20 * 60_000);
  while (d.now() < until) {
    const s = await d.box.run(["op", "show", op, "--json"]);
    const rec = s?.result?.op as Record<string, unknown> | undefined;
    if (rec && rec.state !== "running") return { why: github.awayRotationEnded(String(rec.state), typeof rec.why === "string" ? github.awayRotationEndedWhy(rec.why) : "") };
    const sealed = s?.result?.sealed;
    if (typeof sealed === "string" && /^[A-Za-z0-9_-]{80,300}$/.test(sealed)) {
      const url = openSealed(k.priv, op, sealed);
      if (!url || !LOGIN.test(url)) return { why: github.awaySealedLinkBad };
      d.say(github.awayTailscalePage(d.box.name));
      d.open(url);
      return a;
    }
    await d.sleep(3_000);
  }
  return { why: github.awayNoSignInLink(op, d.box.name) };
}

export async function rotateAppKey(d: Deps & { box: BoxLink; role: "runner" | "source"; make(role: "runner" | "source", name: string, state: string): Promise<string | undefined>; open(url: string): void; waitMs?: number }): Promise<boolean> {
  const state = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(state).digest("hex");
  const a = await signedRun(d, d.box, ["key", "rotate"], [d.role], { state: hash });
  if ("why" in a) return (d.say(github.awayNotRotated(a.why)), false);
  const op = a.result?.op;
  if (a.exit !== 0 || typeof op !== "string") return (d.say(a.error?.message ?? github.awayBoxStartedNoRotationDot), false);
  const limit = d.waitMs ?? 60 * 60_000;
  const until = d.now() + limit;
  let gave = false;
  let opened = "";
  for (let polls = 0; d.now() < until && polls * 3_000 < limit; polls++) {
    const s = await d.box.run(["op", "show", op, "--json"]);
    const rec = s?.result?.op as Record<string, unknown> | undefined;
    if (rec && rec.state !== "running") return (d.say(github.awayRoleRotationEnded(d.role, String(rec.state))), rec.state === "succeeded");
    const ask = parseAsk((rec?.progress as Record<string, unknown> | undefined)?.text);
    if (ask && "make" in ask && !gave) {
      const code = await d.make(ask.make, ask.name, state);
      if (!code) return (d.say(github.awayNoAppMadeOldInUse), false);
      const g = await d.box.run(["key", "code", op, "--state", state, "--code", code, "--json"]);
      if (!g || g.exit !== 0) return (d.say(github.awayBoxDidntTakeCode(g?.error?.message ?? github.awayCantBeReached)), false);
      gave = true;
    } else if (ask && "open" in ask && ask.open !== opened) {
      opened = ask.open;
      d.open(ask.open);
    }
    await d.sleep(3_000);
  }
  d.say(github.awayStoppedWatchingRotation(op, d.box.name));
  return false;
}
