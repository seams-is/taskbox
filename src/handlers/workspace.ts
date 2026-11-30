// Workspace requests, from the agent spool (core/dispatch.ts), applied by the guard to root's
// workspaces.json through the one lock (workspace/write.ts).
//
// Unsigned, from the agent account, giving nobody more of the box:
// - workspace-request: an agent asks, as the name it gives;
// - workspace-progress: the agent's words, and --saved after a save was asked;
// - workspace-end: the agent ends its own, by name;
// - workspace-deny: the owner says no, which gives nobody anything.
// Signed by the owner, each naming the workspace as its subject, so its nonce makes each statement
// work once: workspace.approve (with its size), workspace.pause, workspace.resume, workspace.end.
//
// The box-side approval check is here and in model.ts approve: only a signed statement approves; a
// request that has expired, a size bigger than asked, and workspaces that are off are refused. The
// signer is the event's actor, never anything the request says.
import type { Answer, HandlerCtx, SignedHandler, UnsignedHandler } from "../core/dispatch.ts";
import type { Args, Verified } from "../core/statement.ts";
import { rootStateOf } from "../core/paths.ts";
import { onNow } from "../workspace/box.ts";
import { CLAIM, type ClaimAction, CLAIMS_SUBJECT, checkProof, checkRequest, parseProof, REQUEST_PROOF } from "../workspace/claim.ts";
import { currentNonce, rotated, updateNonces } from "../core/nonces.ts";
import { downsize, downsized, pauseNow, reach, thaw } from "../workspace/flows.ts";
import { askClear } from "../workspace/signedclear.ts";
import { lstatSync } from "node:fs";
import { AGENT, approve, cleanWords, end, find, screenOpen, isFinal, isSize, NAME, ownWhole, pause, PERSON, progress, put, request, resume, type Result, type Size, saved, STEP_MAX, deny as denyStep, type WsState, type Step } from "../workspace/model.ts";
import { readStateFile } from "../workspace/read.ts";
import { grantScreen, keysDir, newKey, writeKey } from "../workspace/screenkey.ts";
import { rulesOf } from "../workspace/rules.ts";
import { change } from "../workspace/write.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const keysAre = (b: Record<string, unknown>, keys: string[]) => Object.keys(b).sort().join(",") === [...keys].sort().join(",");
// The keys a body must have, and those it may: a body from before the flows has none of the optional ones.
const keysIn = (b: Record<string, unknown>, must: string[], may: string[]) => must.every((k) => Object.hasOwn(b, k)) && Object.keys(b).every((k) => must.includes(k) || may.includes(k));
const words = (v: unknown) => typeof v === "string" && cleanWords(v) === v;

// The rules for steps that need no budget: requests, approvals, pauses.
const rules = (c: HandlerCtx) => rulesOf(c.cfg, {});

// Each step's events, by the actor that took it.
function tell(c: HandlerCtx, steps: readonly Step[], actor: string): void {
  for (const s of steps) {
    try {
      c.events.write({ type: `workspace.${s.type}`, subject: s.name, actor, text: s.text });
    } catch (e) {
      c.log(`a workspace event couldn't be written: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
  }
}

// One model step under the state's lock, its events told, and its answer.
async function step(c: HandlerCtx, actor: string, fn: (s: WsState) => Result): Promise<Answer> {
  const r = await change<Result>({ rootUid: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) }, c.p.workspaces, (s) => {
    const res = fn(s);
    return res.ok ? { state: res.state, value: res } : { value: res };
  });
  if (!r.ok) {
    c.log(`a workspace request couldn't apply: ${r.why}`);
    return { ok: false, code: "failed", said: `The box's workspaces state can't be used now, so nothing changed. taskbox check at the box says why.` };
  }
  const out = r.value;
  if (!out.ok) return { ok: false, code: out.code ?? "failed", said: out.why };
  if (r.unsaved) c.log(r.unsaved);
  tell(c, out.steps, actor);
  return { ok: true, said: out.said };
}

// Workspaces off refuses everything that asks for one or gives one; ending and denying still work.
function off(c: HandlerCtx): Answer | undefined {
  const on = onNow({ cfg: c.cfg, p: c.p, rootUid: c.rootUid });
  return on.on ? undefined : { ok: false, code: "failed", said: on.why };
}

const agentActor = (agent: string) => `agent ${agent}`;

// A request carries its agent's claim key and a proof by it, over the box's claims nonce
// (workspace/claim.ts): so the workspace, and the pool account's files, are bound to a key whose
// private half the asker holds. The nonce moves on before the request applies, so a proof works
// once. Every request waits for a person's signed approval.
const requestKind: UnsignedHandler = {
  kind: "workspace-request",
  check: (b) => (keysIn(b, ["agent", "size", "why", "claim", "proof"], ["screen"]) && typeof b.agent === "string" && AGENT.test(b.agent) && isSize(b.size) && words(b.why) && typeof b.claim === "string" && CLAIM.test(b.claim) && typeof b.proof === "string" && REQUEST_PROOF.test(b.proof) && (b.screen === undefined || b.screen === true) ? undefined : "a workspace request names its agent, a size and why, and carries its claim key and a proof by it"),
  async apply(c, r) {
    const no = off(c);
    if (no) return no;
    const b = r.body as { agent: string; size: Size; why: string; claim: string; proof: string; screen?: true };
    const own = { rootUid: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) };
    // Checked and the nonce moved on under the nonces' lock, before anything applies.
    let proved: ReturnType<typeof checkRequest>;
    try {
      proved = await updateNonces(c.state.nonces, own, (n) => {
        const ck = checkRequest(b.claim, b.agent, b.size, currentNonce(n, CLAIMS_SUBJECT), b.proof, c.now);
        return { state: ck.ok ? rotated(n, CLAIMS_SUBJECT, c.now).state : n, out: ck };
      });
    } catch (e) {
      c.log(`the claims nonce couldn't be used: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      return { ok: false, code: "failed", said: "The box's nonces can't be used now, so nothing changed. taskbox check at the box says why." };
    }
    if (!proved.ok) return { ok: false, code: proved.stale ? "stale-state" : "denied", said: `${proved.why[0]!.toUpperCase()}${proved.why.slice(1)}. Nothing changed.` };
    // Every request waits for a person's signed approval.
    return step(c, agentActor(b.agent), (s) => {
      const res = request(s, { agent: b.agent, size: b.size, why: b.why, rq: r.id, ...(b.screen ? { screen: true } : {}) }, rules(c), c.now);
      if (!res.ok) return res;
      const w = find(res.state, res.name)!;
      return { ...res, state: put(res.state, { ...w, claim: { key: b.claim, n: 0 } }) };
    });
  },
};

// A workspace's agent steps need a proof by its claim key, for that step, and keep the proof's
// counter, so a proof works once. One with no claim key (the owner's own, or one from before claim
// keys) takes no unsigned agent step: the owner ends it, signed.
function claimed(s: WsState, name: string, action: ClaimAction, proof: unknown, now: number): { ok: true; state: WsState } | { ok: false; why: string } {
  const w = find(s, name);
  if (!w) return { ok: true, state: s };
  if (!w.claim) return { ok: false, why: `${name} isn't bound to an agent's claim key, so only a signed step from the controller changes it.` };
  const ck = checkProof(w.claim, action, name, parseProof(proof), now);
  if (!ck.ok) return { ok: false, why: `${ck.why[0]!.toUpperCase()}${ck.why.slice(1)}.` };
  return { ok: true, state: put(s, { ...w, claim: { key: w.claim.key, n: ck.n } }) };
}
const PROOF_OK = (v: unknown) => v === undefined || parseProof(v) !== undefined;

const STEP = (v: unknown) => v === null || (isObj(v) && keysAre(v, ["n", "m"]) && Number.isSafeInteger(v.n) && Number.isSafeInteger(v.m) && (v.n as number) >= 0 && (v.m as number) >= 1 && (v.n as number) <= (v.m as number) && (v.m as number) <= STEP_MAX);
const progressKind: UnsignedHandler = {
  kind: "workspace-progress",
  check: (b) => (keysIn(b, ["name", "agent", "text", "step", "saved"], ["downsized", "proof"]) && typeof b.name === "string" && NAME.test(b.name) && typeof b.agent === "string" && AGENT.test(b.agent) && words(b.text) && STEP(b.step) && typeof b.saved === "boolean" && (b.downsized === undefined || typeof b.downsized === "boolean") && PROOF_OK(b.proof) ? undefined : "a progress names its workspace, its agent, words, a step or null, and whether it saved"),
  async apply(c, r) {
    const b = r.body as { name: string; agent: string; text: string; step: { n: number; m: number } | null; saved: boolean; downsized?: boolean; proof?: string };
    return step(c, agentActor(b.agent), (s0) => {
      const cl = claimed(s0, b.name, "progress", b.proof, c.now);
      if (!cl.ok) return { ok: false, why: cl.why, code: "denied" as const };
      const s = cl.state;
      if (!b.saved) return progress(s, b, c.now);
      const sv = b.downsized ? downsized(s, b, rules(c), c.now) : saved(s, b, c.now);
      if (!sv.ok) return sv;
      const p = progress(sv.state, b, c.now);
      return p.ok ? { ...p, said: sv.said, steps: [...sv.steps, ...p.steps] } : p;
    });
  },
};

const endKind: UnsignedHandler = {
  kind: "workspace-end",
  check: (b) => (keysIn(b, ["name", "agent"], ["proof"]) && typeof b.name === "string" && NAME.test(b.name) && typeof b.agent === "string" && AGENT.test(b.agent) && PROOF_OK(b.proof) ? undefined : "an end names its workspace and its agent"),
  async apply(c, r) {
    const b = r.body as { name: string; agent: string; proof?: string };
    return step(c, agentActor(b.agent), (s0) => {
      const cl = claimed(s0, b.name, "end", b.proof, c.now);
      if (!cl.ok) return { ok: false, why: cl.why, code: "denied" as const };
      return end(cl.state, { name: b.name, by: "agent", agent: b.agent }, c.now);
    });
  },
};

// connect: the agent proves its claim key, and the gate of a bound workspace opens a session for a
// minute. With screen, for a workspace an approver gave a screen, while it is ready or saving: its
// pool account gets a fresh password and a place on Screen Sharing's list (screenkey.ts), and the
// password goes to a file only the agent account reads, named by this request.
const connectKind: UnsignedHandler = {
  kind: "workspace-connect",
  check: (b) => (keysIn(b, ["name", "agent", "proof"], ["screen"]) && typeof b.name === "string" && NAME.test(b.name) && typeof b.agent === "string" && AGENT.test(b.agent) && parseProof(b.proof) !== undefined && (b.screen === undefined || b.screen === true) ? undefined : "a connect names its workspace, its agent and a proof"),
  async apply(c, r) {
    const b = r.body as { name: string; agent: string; proof: string; screen?: true };
    let user: string | null = null;
    const res = await step(c, agentActor(b.agent), (s0) => {
      const cl = claimed(s0, b.name, "connect", b.proof, c.now);
      if (!cl.ok) return { ok: false, why: cl.why, code: "denied" as const };
      const w = find(cl.state, b.name);
      if (b.screen && w && w.agent === b.agent && !screenOpen(w)) return { ok: false, why: w.screen === "granted" ? `${w.name} is ${w.state}: its screen works while it is ready or saving.` : `${w.name} has no screen. An approver gives one with taskbox workspace approve ${w.name} --screen, when its request asks for one.`, code: "denied" as const };
      user = w?.user ?? null;
      return reach(cl.state, b, c.now);
    });
    if (!res.ok || !b.screen) return res;
    const pool = onNow({ cfg: c.cfg, p: c.p, rootUid: c.rootUid }).pool;
    if (!user || !pool.includes(user)) return { ok: false, code: "failed", said: `${b.name}'s account isn't one of the box's pool accounts, so it gets no screen.` };
    const st = rootStateOf(c.p);
    let reader: number;
    try {
      reader = lstatSync(st.agentSpool).uid;
    } catch {
      return { ok: false, code: "failed", said: "The agent account's spool can't be read, so no screen was given. taskbox check at the box says why." };
    }
    const key = newKey();
    const why = await grantScreen(c.sys, user, key);
    if (why) {
      c.log(`a screen couldn't be given: ${why}`);
      return { ok: false, code: "failed", said: `${b.name}'s screen couldn't be opened: ${why}.` };
    }
    try {
      writeKey(keysDir(st.dir), r.id, key, { owner: c.rootUid, reader, ...(c.chown ? { chown: c.chown } : {}), now: c.now });
    } catch (e) {
      c.log(`a screen key couldn't be kept: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      return { ok: false, code: "failed", said: `${b.name}'s screen key couldn't be kept on the box. taskbox check at the box says why.` };
    }
    tell(c, [{ name: b.name, type: "screen", text: `${b.name}'s screen opened as ${user}, for its agent ${b.agent}` }], agentActor(b.agent));
    return { ok: true, said: `${b.name}'s screen opens as ${user}, with a password made for this connect.` };
  },
};

const denyKind: UnsignedHandler = {
  kind: "workspace-deny",
  check: (b) => (keysAre(b, ["name", "reason"]) && typeof b.name === "string" && NAME.test(b.name) && (b.reason === "" || words(b.reason)) ? undefined : "a deny names its workspace and a reason, or none"),
  async apply(c, r) {
    const b = r.body as { name: string; reason: string };
    return step(c, "controller (unsigned)", (s) => denyStep(s, b, c.now));
  },
};

// The signed steps. Each names the workspace in its words, and takes only the flags listed.
const idOf = (a: Args): string | undefined => (Array.isArray(a.words) && a.words.length === 1 && typeof a.words[0] === "string" && NAME.test(a.words[0]) ? a.words[0] : undefined);
const argsAre = (a: Args, more: string[]) => Object.keys(a).every((k) => k === "words" || more.includes(k)) && idOf(a) !== undefined;
// A subject exists, so a nonce may be made for it: a workspace the state holds that isn't over.
function exists(path: string, rootUid: number): (subject: string) => boolean {
  return (subject) => {
    const r = readStateFile(path, rootUid);
    if (r.kind !== "ok") return false;
    const w = find(r.state, subject);
    return !!w && !isFinal(w);
  };
}

function signed(action: string, more: string[], why: string, apply: (c: HandlerCtx, name: string, args: Args, by: Verified) => Promise<Answer>, existsIn?: { path: string; rootUid: number }): SignedHandler {
  return {
    action,
    subject: idOf,
    check: (a) => (argsAre(a, more) ? undefined : why),
    ...(existsIn ? { exists: exists(existsIn.path, existsIn.rootUid) } : {}),
    apply: (c, r) => apply(c, idOf(r.statement.args)!, r.statement.args, r.by),
  };
}

// The handlers, with exists bound to the box's own state. Tests build their own with handlersFor.
export function handlersFor(o: { state: string; rootUid: number }) {
  const at = { path: o.state, rootUid: o.rootUid };
  return {
    unsigned: [requestKind, progressKind, endKind, denyKind, connectKind],
    signed: [
      signed(
        "workspace.approve",
        ["size", "screen"],
        "approve takes the workspace's id, --size and --screen",
        async (c, name, a, by) => {
          const no = off(c);
          if (no) return no;
          if (a.screen !== undefined && a.screen !== true) return { ok: false, code: "usage", said: "--screen takes no value." };
          const cur = readStateFile(c.p.workspaces, c.rootUid);
          const asked = cur.kind === "ok" ? find(cur.state, name)?.asked : undefined;
          const size = a.size === undefined ? asked : a.size;
          if (!isSize(size)) return { ok: false, code: "usage", said: a.size === undefined ? `No workspace ${name}.` : "The size is light, heavy or whole." };
          const pool = onNow({ cfg: c.cfg, p: c.p, rootUid: c.rootUid }).pool;
          return step(c, by.actor, (s) => approve(s, { name, size, by: by.actor, pool, ...(a.screen === true ? { screen: true } : {}) }, rules(c), c.now));
        },
        at,
      ),
      signed(
        "workspace.pause",
        ["to", "now"],
        "pause takes the workspace's id, --to light or --now",
        async (c, name, a, by) => {
          if (a.to !== undefined && a.to !== "light") return { ok: false, code: "usage", said: "--to takes light." };
          if (a.to !== undefined && a.now !== undefined) return { ok: false, code: "usage", said: "--to light and --now don't go together: one downsizes, the other stops it now." };
          if (a.now !== undefined && a.now !== true) return { ok: false, code: "usage", said: "--now takes no value." };
          if (a.to === "light") return step(c, by.actor, (s) => downsize(s, { name }, rules(c), c.now));
          if (a.now === true) return step(c, by.actor, (s) => pauseNow(s, { name }, c.now));
          return step(c, by.actor, (s) => pause(s, { name }, rules(c), c.now));
        },
        at,
      ),
      signed(
        "workspace.resume",
        [],
        "resume takes the workspace's id",
        async (c, name, _a, by) => {
          const no = off(c);
          if (no) return no;
          const pool = onNow({ cfg: c.cfg, p: c.p, rootUid: c.rootUid }).pool;
          // One stopped at once for memory in this boot continues where it stopped.
          return step(c, by.actor, (s) => (find(s, name)?.frozen && find(s, name)?.boot === s.boot ? thaw(s, { name, by: by.actor }, s.boot, c.now) : resume(s, { name, by: by.actor, pool }, c.now)));
        },
        at,
      ),
      signed("workspace.end", ["force"], "end takes the workspace's id and --force", async (c, name, _a, by) => step(c, by.actor, (s) => end(s, { name, by: "owner" }, c.now)), at),
      ownRequest,
      clearHandler,
    ],
  };
}

// workspace request --size whole, signed: the owner's own Whole (scenario 19). The one touch signs
// it and approves it. It runs in a person account from accounts.people: the one named with --user,
// or the box's only person. Only a Whole is ever owner-signed; no pool workspace is.
const OWN_ARGS = ["size", "why", "user"];
const ownRequest: SignedHandler = {
  action: "workspace.request",
  subject: (a) => (a.words === undefined ? "box" : undefined),
  check: (a) => (Object.keys(a).every((k) => OWN_ARGS.includes(k)) && a.size === "whole" && typeof a.why === "string" && words(a.why) && (a.user === undefined || (typeof a.user === "string" && PERSON.test(a.user))) ? undefined : "the owner's own request is --size whole with --why, and may name --user"),
  async apply(c, r) {
    const a = r.statement.args as { why: string; user?: string };
    const people = c.cfg.accounts.people;
    const user = a.user ?? (people.length === 1 ? people[0] : undefined);
    if (!user) return { ok: false, code: "usage", said: people.length ? `The box has ${people.length} people: name the account with --user (${people.join(", ")}).` : "The box names no person in accounts.people, so the owner's own Whole has no account to run in." };
    if (!people.includes(user)) return { ok: false, code: "usage", said: `${user} isn't one of the box's people (accounts.people).` };
    return step(c, r.by.actor, (s) => ownWhole(s, { user, why: a.why, by: r.by.actor, rq: r.id }, rules(c), c.now));
  },
};

// workspace clear AGENT, signed: the guard clears that agent's idle pool files on its next pass.
// Its subject is the box: an agent's name has no nonce of its own.
const clearHandler: SignedHandler = {
  action: "workspace.clear",
  subject: (a) => (Array.isArray(a.words) && a.words.length === 1 && typeof a.words[0] === "string" && AGENT.test(a.words[0]) ? "box" : undefined),
  check: (a) => (Object.keys(a).every((k) => k === "words") && Array.isArray(a.words) && a.words.length === 1 ? undefined : "clear takes an agent's name"),
  apply: (c, r) => {
    const agent = (r.statement.args.words as string[])[0]!;
    return step(c, r.by.actor, (s) => {
      const x = askClear(s, agent);
      return x.ok ? { ok: true, state: x.state, name: agent, said: x.said, steps: x.steps } : { ok: false, why: x.why };
    });
  },
};

// The box's own state path: the agent spool's pass reads the handlers with it.
const BOX_STATE = "/opt/taskbox-state/workspaces.json";
export const handlers = handlersFor({ state: BOX_STATE, rootUid: 0 });
