// The asking side of a spool. Root decides what each request is worth: nothing here gives anyone
// more of the box.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../clock.ts";
import type { BoxCtx, ErrorBody, Outcome as CmdOutcome } from "../command.ts";
import { EXIT } from "../command.ts";
import { type Rand, realRand } from "./ids.ts";
import { currentNonce, readNonces, SUBJECT } from "./nonces.ts";
import { rootState } from "./paths.ts";
import { type Outcome, readOutcome, REQUEST_FOR_MS, spoolProblem, writeSpoolFile } from "./spool.ts";
import { argsOf, parseStatement, splitSigned } from "./statement.ts";
import { HANDLER_MS, isSignedWord, NONCE, SIGNED } from "./word.ts";
import { guard as guardText } from "../copy/index.ts";

// As long as a request can wait in the spool and in a handler. Counted in polls, so a clock step moves
// nothing, and "the guard may be down" is said only of a request the guard never took.
export const POLL_MS = 200;
export const POLLS = Math.ceil((REQUEST_FOR_MS + HANDLER_MS + 10_000) / POLL_MS);
export const SAY_WAITING = 50;

export interface AskDeps {
  spool: string;
  outcomes: string;
  nonces: string;
  uid: number; // the spool must be this user's own
  rootUid?: number;
  clock: Pick<Clock, "now">;
  sleep(ms: number): Promise<void>;
  rand?: Rand;
  polls?: number;
  waiting?(): void;
}

export const askDeps = (root: string, uid: number, clock: Pick<Clock, "now" | "sleep">, rootUid = 0): AskDeps => {
  const s = rootState(root);
  return { spool: s.agentSpool, outcomes: s.outcomes("agent"), nonces: s.nonces, uid, rootUid, clock, sleep: (ms) => clock.sleep(ms) };
};
const waited = (d: AskDeps) => guardText.askWaited(((d.polls ?? POLLS) * POLL_MS) / 1000);

// Only an outcome says what the guard did.
export type Asked = { id: string; outcome: Outcome; left?: undefined } | { id: string; outcome: undefined; left: "unread" | "gone" } | { no: string };

export async function ask(d: AskDeps, kind: string, body: Record<string, unknown>): Promise<Asked> {
  const bad = spoolProblem(d.spool, d.uid, d.rootUid ?? 0);
  if (bad) return { no: guardText.askSpoolProblem(bad) };
  let w: { id: string; file: string };
  try {
    w = writeSpoolFile(d.spool, kind, body, d.clock, d.rand ?? realRand);
  } catch (e) {
    return { no: guardText.askNotWritten(String((e as Error)?.message ?? e).slice(0, 120)) };
  }
  for (let i = 0; i <= (d.polls ?? POLLS); i++) {
    if (i) await d.sleep(POLL_MS);
    if (i === SAY_WAITING) d.waiting?.();
    const o = readOutcome(d.outcomes, w.id, d.rootUid ?? 0);
    if (o.kind === "ok") return { id: w.id, outcome: o.value };
  }
  return { id: w.id, outcome: undefined, left: existsSync(join(d.spool, w.file)) ? "unread" : "gone" };
}

const FIX: Partial<Record<string, string>> = {
  "stale-state": guardText.askNonceMoved,
  expired: guardText.askSignAgain,
  signature: guardText.askSignWithPinned,
};

function outcomeOf(d: AskDeps, id: string, o: Outcome | undefined, what: string, left?: "unread" | "gone"): { exit: number; result: Record<string, unknown>; changed?: boolean; error?: ErrorBody } {
  if (!o && left === "gone") return { exit: EXIT.failed, result: { request: id }, error: { code: "failed", message: guardText.askDropped(what[0]!.toUpperCase(), what.slice(1), id, waited(d)), fix: guardText.askDroppedFix, who: "at-the-box" } };
  if (!o) return { exit: EXIT.failed, result: { request: id }, error: { code: "failed", message: guardText.askNotRead(what, id, waited(d)), fix: guardText.askNotReadFix, who: "at-the-box" } };
  // The whole line: the envelope cuts to 120 characters, and a sealed answer (a sign-in link) is longer.
  const result = { request: id, ...(o.op ? { op: o.op } : {}), said: o.said };
  if (o.ok) return { exit: EXIT.ok, changed: true, result };
  const code = o.code ?? "failed";
  return { exit: code === "expired" ? EXIT.denied : EXIT.failed, result, error: { code, message: o.said, fix: FIX[code] ?? null, who: null } };
}

export async function sendSigned(c: Pick<BoxCtx, "spec" | "args" | "opts" | "flags" | "say">, d: AskDeps): Promise<CmdOutcome> {
  const word = c.flags.signed;
  const parts = isSignedWord(word) ? splitSigned(word) : undefined;
  if (!parts || !parseStatement(parts.statement)) {
    const message = guardText.askSignedShape;
    c.say(message);
    return { exit: EXIT.usage, error: { code: "usage", message, fix: null, who: null } };
  }
  const action = c.spec.path.join(".");
  const r = await ask({ ...d, waiting: () => c.say(guardText.askWaiting) }, SIGNED, { word, action, args: argsOf(c) });
  if ("no" in r) {
    c.say(r.no);
    return { exit: EXIT.failed, error: { code: "failed", message: r.no, fix: guardText.askSendFromController, who: null } };
  }
  const out = outcomeOf(d, r.id, r.outcome, guardText.askTheSigned(action), r.left);
  c.say(out.error ? out.error.message : r.outcome!.said);
  if (r.outcome?.op) c.say(guardText.askItsOp(r.outcome.op));
  return out;
}

export const signedRun = (c: BoxCtx): Promise<CmdOutcome> => sendSigned(c, askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid));

export type NonceRead = { ok: true; nonce: string; made: boolean } | { ok: false; code: "not-found" | "failed"; why: string };
export async function nonceOf(d: AskDeps, subject: string): Promise<NonceRead> {
  if (!SUBJECT.test(subject)) return { ok: false, code: "not-found", why: guardText.askNonceSubject };
  const read = (): string | undefined => {
    const n = readNonces(d.nonces, d.rootUid ?? 0);
    return n.kind === "ok" ? currentNonce(n.value, subject) : undefined;
  };
  const have = read();
  if (have) return { ok: true, nonce: have, made: false };
  const r = await ask(d, NONCE, { subject });
  if ("no" in r) return { ok: false, code: "failed", why: r.no };
  if (!r.outcome) return { ok: false, code: "failed", why: r.left === "gone" ? guardText.askNonceDropped(waited(d)) : guardText.askNonceNotRead(waited(d)) };
  if (!r.outcome.ok) return { ok: false, code: r.outcome.code === "not-found" ? "not-found" : "failed", why: r.outcome.said };
  const made = read();
  return made ? { ok: true, nonce: made, made: true } : { ok: false, code: "failed", why: guardText.askNonceUnreadable };
}

export async function nonceRun(c: BoxCtx): Promise<CmdOutcome> {
  const subject = c.args[0]!;
  const r = await nonceOf(askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid), subject);
  if (!r.ok) {
    c.say(r.why);
    return { exit: EXIT.failed, error: { code: r.code, message: r.why, fix: null, who: null } };
  }
  c.say(r.nonce);
  return { exit: EXIT.ok, changed: r.made, result: { subject, nonce: r.nonce } };
}
