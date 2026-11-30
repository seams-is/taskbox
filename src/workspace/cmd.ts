// The workspace commands at the box (src/cmd/workspace.ts holds their names and flags). Readers read
// root's workspaces.json, which every account may read. The agent's steps are unsigned requests in
// the agent spool (core/asker.ts), and the owner's arrive signed, through the cli's --signed hook;
// the guard's handlers (handlers/workspace.ts) apply both. Nothing here writes root's state.
import type { BoxCtx, ErrorBody, Outcome } from "../command.ts";
import { duration, EXIT } from "../command.ts";
import { dirname } from "node:path";
import { loadConfig } from "../config.ts";
import { ask, askDeps, nonceOf } from "../core/asker.ts";
import { onInterrupt, type Interrupt } from "../opcmd.ts";
import { CLAIMS_SUBJECT, type ClaimAction, claimFor, nextProof, proofWord, signRequest } from "./claim.ts";
import { boxHold } from "./flows.ts";
import { agentOf, type Do, doFor, find, isFinal, type Workspace, type WsState } from "./model.ts";
import { framesDir, parseAct, readFrame } from "./screenvm.ts";
import { ruleLines } from "./standing.ts";
import { readStateFile } from "./read.ts";
import { rulesOf } from "./rules.ts";
import { expiry, listLines, problem, stateOf, statusLines, workspaceJson } from "./show.ts";
import type { StateRead } from "./store.ts";

const err = (code: ErrorBody["code"], message: string, who: ErrorBody["who"] = null): ErrorBody => ({ code, message, fix: null, who });
const WAIT_MS = 2_000;
const read = (c: BoxCtx): StateRead => readStateFile(c.own.workspaces, c.deps.rootUid ?? 0);
const rulesFor = (c: BoxCtx) => {
  try {
    return rulesOf(loadConfig(c.own.app), {});
  } catch {
    return undefined;
  }
};

function failed(c: BoxCtx, line: string, code: ErrorBody["code"] = "failed", who: ErrorBody["who"] = null): Outcome {
  c.say(line);
  return { exit: code === "usage" ? EXIT.usage : code === "expired" || code === "denied" ? EXIT.denied : EXIT.failed, error: err(code, line, who) };
}

// One unsigned request to the guard through the agent spool, and its outcome said.
async function send(c: BoxCtx, kind: string, body: Record<string, unknown>): Promise<{ ok: true; id: string; said: string } | { ok: false; out: Outcome }> {
  const d = { ...askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid), waiting: () => c.say("Waiting for the box's guard, which takes requests in turn.") };
  const r = await ask(d, kind, body);
  if ("no" in r) return { ok: false, out: failed(c, r.no, "failed", "at-the-box") };
  if (!r.outcome) return { ok: false, out: failed(c, r.left === "gone" ? `The request (${r.id}) left the spool with no answer from the guard. taskbox events says whether it applied.` : `The box's guard hasn't read the request (${r.id}), so it may be down. taskbox check at the box says why.`, "failed", "at-the-box") };
  if (!r.outcome.ok) return { ok: false, out: failed(c, r.outcome.said, r.outcome.code ?? "failed") };
  return { ok: true, id: r.id, said: r.outcome.said };
}

// The agent's duties, as request prints them.
export function duties(name: string, progressMinutes: number): string[] {
  return [
    `Report with taskbox workspace progress ${name} "<words>" at least every ${progressMinutes} minutes.`,
    `When progress answers save, save, then type taskbox workspace progress ${name} "<what you saved>" --saved; when it answers downsize, drop to Light work, then add --downsized.`,
    `Type taskbox workspace end ${name} when you're done, and CI has its room back.`,
    "Files move through workspace connect or git: SFTP is off.",
  ];
}

// The claim key's store when an agent asks at the box itself: its own account's home. From the
// controller, the controller keeps the key and sends --claim and --proof.
export const HERE = "here";
const homeOf = (c: BoxCtx) => (typeof c.env.HOME === "string" && c.env.HOME.startsWith("/") ? c.env.HOME : undefined);
function claimHere(c: BoxCtx, agent: string): string | undefined {
  const home = homeOf(c);
  if (!home) return undefined;
  try {
    return claimFor(home, HERE, agent).pub;
  } catch {
    return undefined;
  }
}
function proofHere(c: BoxCtx, action: ClaimAction, id: string): string | undefined {
  if (typeof c.opts.proof === "string") return c.opts.proof;
  const home = homeOf(c);
  if (!home) return undefined;
  try {
    const p = nextProof(home, HERE, action, id, c.ops.sys.now());
    return p ? proofWord(p) : undefined;
  } catch {
    return undefined;
  }
}

// The request's claim key and its proof over the box's claims nonce: the controller's, sent with
// --claim and --proof, else this account's own kept at the box. With neither it is refused: every
// workspace is bound to a key its asker holds.
async function claimAndProof(c: BoxCtx, agent: string, size: string): Promise<{ claim: string; proof: string } | { why: string }> {
  if (typeof c.opts.claim === "string" || typeof c.opts.proof === "string") {
    return typeof c.opts.claim === "string" && typeof c.opts.proof === "string" ? { claim: c.opts.claim, proof: c.opts.proof } : { why: "--claim and --proof go together." };
  }
  const home = homeOf(c);
  let k: { pub: string; pem: string };
  try {
    if (!home) throw new Error("no home");
    k = claimFor(home, HERE, agent);
  } catch {
    return { why: "A workspace request needs its agent's claim key, and this account can't keep one. Ask from the controller, which keeps it: taskbox workspace request --box NAME." };
  }
  const n = await nonceOf(askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid), CLAIMS_SUBJECT);
  if (!n.ok) return { why: n.why };
  return { claim: k.pub, proof: signRequest(k.pem, agent, size, n.nonce, c.ops.sys.now()) };
}

export async function requestRun(c: BoxCtx): Promise<Outcome> {
  // The owner's own Whole comes signed, through the --signed hook: unsigned there is nobody to sign.
  if (typeof c.opts.as !== "string") return failed(c, "The owner's own Whole is signed with Touch ID: run taskbox workspace request --size whole --why TEXT from the controller.", "denied");
  const agent = c.opts.as;
  const size = (c.opts.size as string | undefined) ?? "light";
  let r: Awaited<ReturnType<typeof send>> | undefined;
  // A nonce that moved on (another request applied first) is fetched and signed again, once.
  for (let i = 0; i < 2; i++) {
    const cp = await claimAndProof(c, agent, size);
    if ("why" in cp) return failed(c, cp.why, "denied");
    r = await send(c, "workspace-request", { agent, size, why: c.opts.why as string, ...cp, ...(c.opts.screen === true ? { screen: true } : {}) });
    if (r.ok || typeof c.opts.proof === "string" || (r.out as { error?: ErrorBody }).error?.code !== "stale-state") break;
  }
  if (!r) return failed(c, "The request wasn't sent.");
  if (!r.ok) return r.out;
  const st = stateOf(read(c));
  const w = st?.workspaces.find((x) => x.rq === r.id);
  c.say(r.said);
  if (!w) return { exit: EXIT.ok, changed: true, result: { request: r.id } };
  const rules = rulesFor(c);
  const pm = rules ? Math.round(rules.progressMs / 60_000) : 10;
  for (const l of duties(w.name, pm)) c.say(l);
  return { exit: EXIT.ok, changed: true, result: { id: w.name, state: w.state, size: w.size, expires: rules ? expiry(w, rules) : null, duties: duties(w.name, pm) }, next: `taskbox workspace wait ${w.name} --for ready` };
}

export async function listRun(c: BoxCtx): Promise<Outcome> {
  const state = typeof c.opts.state === "string" ? c.opts.state : undefined;
  const draw = () => {
    const r = read(c);
    const p = problem(r);
    return { r, lines: p ? [p] : listLines(stateOf(r), c.ops.sys.now(), state) };
  };
  const first = draw();
  if (c.flags.watch) {
    const { watching } = await import("../cmd/job.ts");
    await watching(c, async () => draw().lines, () => true);
    return 0;
  }
  for (const l of first.lines) c.say(l);
  const s = stateOf(first.r);
  const rules = rulesFor(c);
  const list = s ? s.workspaces.filter((w) => (state ? w.state === state : true)) : [];
  // hold and requestWaiting: what the controller's notifier mirrors to the hold lease (hold.ts BoxView).
  const h = boxHold(s);
  return { exit: EXIT.ok, result: { workspaces: s ? list.map((w) => workspaceJson(s, w, c.ops.sys.now(), rules)) : [], hold: h.hold ? { since: new Date(h.hold.since).toISOString(), why: h.hold.why } : null, requestWaiting: h.requestWaiting } };
}

export async function statusRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const draw = (): { lines: string[]; s?: WsState; w?: Workspace } => {
    const r = read(c);
    const p = problem(r);
    if (p) return { lines: [p] };
    const s = stateOf(r);
    const w = s ? find(s, id) : undefined;
    if (!s || !w) return { lines: [`No workspace ${id} on this box. taskbox workspace list shows them.`] };
    return { lines: statusLines(s, w, c.ops.sys.now()), s, w };
  };
  if (c.flags.watch) {
    const { watching } = await import("../cmd/job.ts");
    await watching(c, async () => draw().lines, () => true);
    return 0;
  }
  const d = draw();
  if (!d.s || !d.w) return failed(c, d.lines[0]!, read(c).kind === "ok" || read(c).kind === "missing" ? "not-found" : "failed");
  for (const l of d.lines) c.say(l);
  return { exit: EXIT.ok, result: { workspace: workspaceJson(d.s, d.w, c.ops.sys.now(), rulesFor(c)) } };
}

// wait: one line per change of state, until the state asked for. 0 reached, 3 at --timeout, 4
// denied or expired, 1 once it ended, was withdrawn or failed, 130 at Ctrl-C (it carries on).
export async function waitRun(c: BoxCtx, o: { interrupt?: Interrupt } = {}): Promise<Outcome> {
  const id = c.args[0]!;
  const want = (c.opts.for as string | undefined) ?? "ready";
  const limit = typeof c.flags.timeout === "string" ? duration(c.flags.timeout)! : 0;
  const start = c.ops.sys.now();
  const interrupt = o.interrupt ?? onInterrupt();
  const changes: { state: string; line: string }[] = [];
  let last = "";
  try {
    for (;;) {
      const r = read(c);
      const p = problem(r);
      if (p) return failed(c, p, "failed", "at-the-box");
      const s = stateOf(r);
      const w = s ? find(s, id) : undefined;
      if (!w) return failed(c, `No workspace ${id} on this box.`, "not-found");
      const line = `${id}: ${lineFor(w)}`;
      if (line !== last) {
        c.say(line);
        changes.push({ state: w.state, line });
        last = line;
      }
      const result = { id, state: w.state, changes };
      if (w.state === want || (want === "ended" && isFinal(w))) return { exit: EXIT.ok, result };
      if (w.state === "denied" || w.state === "expired") return { exit: EXIT.denied, result, error: err(w.state, line) };
      if (isFinal(w)) return { exit: EXIT.failed, result, error: err("failed", line) };
      if (interrupt.hit()) {
        c.say(`Stopped waiting. ${id} carries on. taskbox workspace wait ${id} waits again.`);
        return { exit: EXIT.interrupted, result };
      }
      if (limit && c.ops.sys.now() - start >= limit) {
        const t = `${id} is ${w.state} at the timeout. taskbox workspace wait ${id} waits again.`;
        c.say(t);
        return { exit: EXIT.timeout, result, error: err("timeout", t, "waits") };
      }
      await c.ops.sys.sleep(WAIT_MS);
    }
  } finally {
    if (!o.interrupt) interrupt.off();
  }
}

// The words wait prints for a state, such as "approved as light (you asked for heavy)".
function lineFor(w: Workspace): string {
  if (w.state === "approved" && w.size !== w.asked) return `approved as ${w.size} (you asked for ${w.asked})`;
  if (w.state === "denied") return `denied (unsigned)${w.reason ? `: ${w.reason}` : ""}`;
  if (w.state === "expired") return `expired: ${w.reason ?? "nobody approved it in time"}`;
  if (w.state === "ready") return `ready in ${w.user}. taskbox workspace connect ${w.name} works now.`;
  if (w.state === "paused") return `paused${w.pausedBy ? ` ${w.pausedBy === "owner" ? "by an approver" : `(${w.pausedBy})`}` : ""}`;
  return w.state;
}

// progress: the agent's words, and the box's answer in result.do. Exit 0 in every case: over SSH an
// exit code can't be trusted, so the agent reads result.do.
export async function progressRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const text = c.args[1]!;
  const stepOpt = typeof c.opts.step === "string" ? /^(\d{1,10})\/(\d{1,10})$/.exec(c.opts.step) : null;
  const step = stepOpt ? { n: Number(stepOpt[1]), m: Number(stepOpt[2]) } : null;
  const proof = proofHere(c, "progress", id);
  const r = await send(c, "workspace-progress", { name: id, agent: agentOf(id), text, step, saved: c.opts.saved === true, ...(c.opts.downsized === true ? { downsized: true } : {}), ...(proof ? { proof } : {}) });
  const s = stateOf(read(c));
  const w = s ? find(s, id) : undefined;
  const d: Do = r.ok ? doFor(w) : "save";
  const said = r.ok ? r.said : "The box didn't take the progress, so save: CI gets the box back if the box can't hear you.";
  c.say(said);
  return { exit: EXIT.ok, changed: r.ok, result: { do: d, id, state: w?.state ?? null } };
}

// end: the agent's own, unsigned. The owner's comes signed, through the --signed hook.
export async function endRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const proof = proofHere(c, "end", id);
  const r = await send(c, "workspace-end", { name: id, agent: agentOf(id), ...(proof ? { proof } : {}) });
  if (!r.ok) return r.out;
  c.say(r.said);
  return { exit: EXIT.ok, changed: true, result: { id } };
}

// deny: unsigned, since a denial gives nobody anything.
export async function denyRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const r = await send(c, "workspace-deny", { name: id, reason: typeof c.opts.reason === "string" ? c.opts.reason : "" });
  if (!r.ok) return r.out;
  c.say(r.said);
  return { exit: EXIT.ok, changed: true, result: { id } };
}

// connect at the box: the account to reach while it is ready or saving. The controller opens the
// shell or runs the command over Tailscale SSH as that account; the account's own gate decides.
export async function connectRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const s = stateOf(read(c));
  const w = s ? find(s, id) : undefined;
  if (!w) return failed(c, `No workspace ${id} on this box.`, "not-found");
  if (w.state !== "ready" && w.state !== "saving") return failed(c, `${id} is ${w.state}: connect works while it is ready or saving.`);
  // The owner's own Whole: Screen Sharing to its person account, which asks that account's password.
  if (w.own) {
    if (c.opts.screen !== true) return failed(c, `${id} is the owner's own Whole, in ${w.user}: taskbox workspace connect ${id} --screen opens Screen Sharing to it.`, "usage");
    c.say(`${id} runs in ${w.user}, at the box's screen. From the controller, --screen opens Screen Sharing there; it asks ${w.user}'s password unless the controller's keychain holds it.`);
    return { exit: EXIT.ok, result: { id, account: w.user, state: w.state, size: w.size, screen: true } };
  }
  if (c.opts.screen === true) return failed(c, `${id} runs in a pool account, which has no screen: taskbox workspace connect ${id} opens a shell.`, "usage");
  // The gate opens only after a proof by the workspace's claim key.
  if (!w.claim) return failed(c, `${id} isn't bound to an agent's claim key, so nobody connects to it this way.`, "denied");
  const proof = proofHere(c, "connect", id);
  if (!proof) return failed(c, `${id} is bound to its agent's claim key, and none is kept here. Connect from where the request was made.`, "denied");
  const sent = await send(c, "workspace-connect", { name: id, agent: agentOf(id), proof });
  if (!sent.ok) return sent.out;
  c.say(`${id} runs as ${w.user}. From the controller, taskbox workspace connect ${id} opens a shell there over Tailscale SSH.`);
  return { exit: EXIT.ok, result: { id, account: w.user, state: w.state } };
}

// screen: one act in the workspace's own VM, through the guard, with a proof by its claim key. A
// shot's frame comes back as a JPEG in the result, which the controller saves as a file.
export async function screenRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const act = parseAct(c.args.slice(1));
  if ("why" in act) return failed(c, act.why, "usage");
  const proof = proofHere(c, "screen", id);
  if (!proof) return failed(c, `${id} is bound to its agent's claim key, and none is kept here. Drive its screen from where the request was made.`, "denied");
  const sent = await send(c, "workspace-screen", { name: id, agent: agentOf(id), proof, act });
  if (!sent.ok) return sent.out;
  c.say(sent.said);
  if (act.do !== "shot") return { exit: EXIT.ok, result: { id, act: act.do } };
  const f = readFrame(framesDir(dirname(c.own.workspaces)), sent.id, c.deps.rootUid ?? 0);
  if (!f) return failed(c, `${id}'s frame couldn't be read on the box. Ask for another.`);
  return { exit: EXIT.ok, result: { id, act: act.do, frame: { type: "jpeg", width: f.width, height: f.height, data: Buffer.from(f.jpeg).toString("base64") } } };
}

// rule list: the standing rules root's state holds.
export async function ruleListRun(c: BoxCtx): Promise<Outcome> {
  const r = read(c);
  const p = problem(r);
  if (p) return failed(c, p);
  const s = stateOf(r);
  const now = c.ops.sys.now();
  for (const l of ruleLines(s, now)) c.say(l);
  return { exit: EXIT.ok, result: { rules: (s?.rules ?? []).map((x) => ({ id: x.id, agent: x.agent, key: x.key, size: x.size, window: x.window, expires: new Date(x.expiresAt).toISOString(), signed: new Date(x.signedAt).toISOString(), by: x.by, uses: x.uses, live: x.expiresAt > now })) } };
}
