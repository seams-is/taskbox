// Nothing here writes root's state: the agent's steps are unsigned requests in the agent spool, and
// signed ones arrive through the cli's --signed hook. The guard's handlers apply both.
import type { BoxCtx, ErrorBody, Outcome } from "../command.ts";
import { duration, EXIT } from "../command.ts";
import { dirname } from "node:path";
import { loadConfig } from "../config.ts";
import { ask, askDeps, nonceOf } from "../core/asker.ts";
import { onInterrupt, type Interrupt } from "../opcmd.ts";
import { CLAIMS_SUBJECT, type ClaimAction, claimFor, nextProof, proofWord, signRequest } from "./claim.ts";
import { agentOf, type Do, doFor, find, isFinal, screenOpen, type Workspace, type WsState } from "./model.ts";
import { keysDir, readKey } from "./screenkey.ts";
import { readStateFile } from "./read.ts";
import { rulesOf } from "./rules.ts";
import { expiry, listLines, problem, stateOf, statusLines, workspaceJson } from "./show.ts";
import type { StateRead } from "./store.ts";
import { workspaces as workspacesText } from "../copy/index.ts";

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

async function send(c: BoxCtx, kind: string, body: Record<string, unknown>): Promise<{ ok: true; id: string; said: string } | { ok: false; out: Outcome }> {
  const d = { ...askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid), waiting: () => c.say(workspacesText.waitingForGuard) };
  const r = await ask(d, kind, body);
  if ("no" in r) return { ok: false, out: failed(c, r.no, "failed", "at-the-box") };
  if (!r.outcome) return { ok: false, out: failed(c, r.left === "gone" ? workspacesText.requestLeftSpool(r.id) : workspacesText.requestNotRead(r.id), "failed", "at-the-box") };
  if (!r.outcome.ok) return { ok: false, out: failed(c, r.outcome.said, r.outcome.code ?? "failed") };
  return { ok: true, id: r.id, said: r.outcome.said };
}

export function duties(name: string, progressMinutes: number): string[] {
  return [
    workspacesText.dutyReport(name, progressMinutes),
    workspacesText.dutyProgress(name),
    workspacesText.dutyEnd(name),
    workspacesText.dutyFiles,
  ];
}

export const HERE = "here";
const homeOf = (c: BoxCtx) => (typeof c.env.HOME === "string" && c.env.HOME.startsWith("/") ? c.env.HOME : undefined);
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

// With neither it is refused: every workspace is bound to a key its asker holds.
async function claimAndProof(c: BoxCtx, agent: string, size: string): Promise<{ claim: string; proof: string } | { why: string }> {
  if (typeof c.opts.claim === "string" || typeof c.opts.proof === "string") {
    return typeof c.opts.claim === "string" && typeof c.opts.proof === "string" ? { claim: c.opts.claim, proof: c.opts.proof } : { why: workspacesText.claimAndProof };
  }
  const home = homeOf(c);
  let k: { pub: string; pem: string };
  try {
    if (!home) throw new Error("no home");
    k = claimFor(home, HERE, agent);
  } catch {
    return { why: workspacesText.requestNeedsClaimKey };
  }
  const n = await nonceOf(askDeps(c.root, c.uid, c.ops.sys, c.deps.rootUid), CLAIMS_SUBJECT);
  if (!n.ok) return { why: n.why };
  return { claim: k.pub, proof: signRequest(k.pem, agent, size, n.nonce, c.ops.sys.now()) };
}

export async function requestRun(c: BoxCtx): Promise<Outcome> {
  if (typeof c.opts.as !== "string") return failed(c, workspacesText.requestWholeSigned, "denied");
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
  if (!r) return failed(c, workspacesText.requestNotSent);
  if (!r.ok) return r.out;
  const st = stateOf(read(c));
  const w = st?.workspaces.find((x) => x.rq === r.id);
  c.say(r.said);
  if (!w) return { exit: EXIT.ok, changed: true, result: { request: r.id } };
  const rules = rulesFor(c);
  const pm = rules ? Math.round(rules.progressMs / 60_000) : 10;
  for (const l of duties(w.name, pm)) c.say(l);
  return { exit: EXIT.ok, changed: true, result: { id: w.name, state: w.state, size: w.size, expires: rules ? expiry(w, rules) : null, duties: duties(w.name, pm) }, next: workspacesText.nextWait(w.name) };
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
  return { exit: EXIT.ok, result: { workspaces: s ? list.map((w) => workspaceJson(s, w, c.ops.sys.now(), rules)) : [] } };
}

export async function statusRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const draw = (): { lines: string[]; s?: WsState; w?: Workspace } => {
    const r = read(c);
    const p = problem(r);
    if (p) return { lines: [p] };
    const s = stateOf(r);
    const w = s ? find(s, id) : undefined;
    if (!s || !w) return { lines: [workspacesText.noWorkspaceList(id)] };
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

// Exits 0 reached, 3 at --timeout, 4 denied or expired, 1 ended, withdrawn or failed, 130 at Ctrl-C.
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
      if (!w) return failed(c, workspacesText.noWorkspaceHere(id), "not-found");
      const line = workspacesText.workspaceLine(id, lineFor(w));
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
        c.say(workspacesText.waitStopped(id));
        return { exit: EXIT.interrupted, result };
      }
      if (limit && c.ops.sys.now() - start >= limit) {
        const t = workspacesText.waitTimeout(id, w.state);
        c.say(t);
        return { exit: EXIT.timeout, result, error: err("timeout", t, "waits") };
      }
      await c.ops.sys.sleep(WAIT_MS);
    }
  } finally {
    if (!o.interrupt) interrupt.off();
  }
}

function lineFor(w: Workspace): string {
  if (w.state === "approved" && w.size !== w.asked) return workspacesText.stateApproved(w.size, w.asked);
  if (w.state === "denied") return workspacesText.stateDenied(w.reason ? workspacesText.stateDeniedReason(w.reason) : "");
  if (w.state === "expired") return workspacesText.stateExpired(w.reason ?? workspacesText.stateExpiredWhy);
  if (w.state === "ready") return workspacesText.stateReady(w.user, w.name);
  if (w.state === "paused") return workspacesText.statePaused(w.pausedBy ? workspacesText.statePausedBy(w.pausedBy === "owner" ? workspacesText.pausedByApprover : workspacesText.pausedByNamed(w.pausedBy)) : "");
  return w.state;
}

// Exit 0 in every case: over SSH an exit code can't be trusted, so the agent reads result.do.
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
  const said = r.ok ? r.said : workspacesText.progressNotTaken;
  c.say(said);
  return { exit: EXIT.ok, changed: r.ok, result: { do: d, id, state: w?.state ?? null } };
}

export async function endRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const proof = proofHere(c, "end", id);
  const r = await send(c, "workspace-end", { name: id, agent: agentOf(id), ...(proof ? { proof } : {}) });
  if (!r.ok) return r.out;
  c.say(r.said);
  return { exit: EXIT.ok, changed: true, result: { id } };
}

export async function denyRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const r = await send(c, "workspace-deny", { name: id, reason: typeof c.opts.reason === "string" ? c.opts.reason : "" });
  if (!r.ok) return r.out;
  c.say(r.said);
  return { exit: EXIT.ok, changed: true, result: { id } };
}

export async function connectRun(c: BoxCtx): Promise<Outcome> {
  const id = c.args[0]!;
  const s = stateOf(read(c));
  const w = s ? find(s, id) : undefined;
  if (!w) return failed(c, workspacesText.noWorkspaceHere(id), "not-found");
  if (w.state !== "ready" && w.state !== "saving") return failed(c, workspacesText.connectWhileReady(id, w.state));
  // A person's own Whole: Screen Sharing to their account, which asks that account's password.
  if (w.own) {
    if (c.opts.screen !== true) return failed(c, workspacesText.connectOwnWhole(id, w.user), "usage");
    c.say(workspacesText.connectScreenAtBox(id, w.user));
    return { exit: EXIT.ok, result: { id, account: w.user, state: w.state, size: w.size, screen: true } };
  }
  if (c.opts.screen === true && !screenOpen(w)) return failed(c, w.screen === "asked" || w.screen === "granted" ? workspacesText.connectNoScreenNow(id) : workspacesText.connectNoScreen(id), "denied");
  if (!w.claim) return failed(c, workspacesText.connectNotBound(id), "denied");
  const proof = proofHere(c, "connect", id);
  if (!proof) return failed(c, workspacesText.connectNoClaimHere(id), "denied");
  const sent = await send(c, "workspace-connect", { name: id, agent: agentOf(id), proof, ...(c.opts.screen === true ? { screen: true } : {}) });
  if (!sent.ok) return sent.out;
  if (c.opts.screen === true) {
    const key = readKey(keysDir(dirname(c.own.workspaces)), sent.id, c.uid);
    if (!key) return failed(c, workspacesText.connectPasswordUnread(id));
    c.say(sent.said);
    return { exit: EXIT.ok, result: { id, account: w.user, state: w.state, size: w.size, screen: true, password: key } };
  }
  c.say(workspacesText.connectShell(id, w.user));
  return { exit: EXIT.ok, result: { id, account: w.user, state: w.state } };
}

