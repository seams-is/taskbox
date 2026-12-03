import { workspaces as workspacesText } from "../copy/index.ts";
// The workspace state and its rules, with no I/O. The guard is the only writer. Approver steps arrive
// signed; the agent's are unsigned, and none gives anyone more of the box.

export const SIZES = ["light", "heavy", "whole"] as const;
export type Size = (typeof SIZES)[number];
export const SIZE_WORD: Record<Size, string> = { light: workspacesText.sizeLight, heavy: workspacesText.sizeHeavy, whole: workspacesText.sizeWhole };
const RANK: Record<Size, number> = { light: 1, heavy: 2, whole: 3 };
export const isSize = (v: unknown): v is Size => typeof v === "string" && (SIZES as readonly string[]).includes(v);
export const fitsIn = (a: Size, b: Size) => RANK[a] <= RANK[b];

export const STATES = ["requested", "approved", "denied", "expired", "withdrawn", "starting", "ready", "saving", "paused", "ending", "ended", "failed"] as const;
export type State = (typeof STATES)[number];
export const isState = (v: unknown): v is State => typeof v === "string" && (STATES as readonly string[]).includes(v);
export const FINAL: readonly State[] = ["denied", "expired", "withdrawn", "ended", "failed"];
// The pool account may run anything only in these: the gate opens, and the guard leaves its processes.
export const OPEN: readonly State[] = ["ready", "saving"];
export const HOLDS: readonly State[] = ["starting", "ready", "saving", "ending"];
export const KEEPS: readonly State[] = ["approved", "starting", "ready", "saving", "paused", "ending"];

// off and noboot are the box's own, with no signature. Only a signed resume brings it back.
export const PAUSED_BY = ["owner", "restart", "disk", "memory", "quiet", "off", "noboot"] as const;
export type PausedBy = (typeof PAUSED_BY)[number];
export const PAUSED_WORD: Record<PausedBy, string> = { owner: workspacesText.pausedByApprover, restart: workspacesText.pausedByRestart, disk: workspacesText.pausedDiskFloor, memory: workspacesText.pausedMemory, quiet: workspacesText.pausedNoWord, off: workspacesText.pausedWorkspacesOff, noboot: workspacesText.pausedBootUnread };

// A label, never a proof: every agent on the controller shares one user.
export const AGENT = /^[a-z][a-z0-9]{0,15}$/;
// A request under them could be read as an approver's or the box's.
export const RESERVED: readonly string[] = ["owner", "taskbox", "admin", "root", "service", "rule"];
export const NAME = /^[a-z][a-z0-9]{0,15}-[1-9][0-9]{0,8}$/;
export const NAME_SEQ_MAX = 999_999_999;
export const agentOf = (name: string) => name.slice(0, name.lastIndexOf("-"));
// Only a shape: root's pool.json says which accounts are taskbox's.
export const POOL_USER = /^[A-Za-z][A-Za-z0-9._-]{0,30}[1-8]$/;
export const BOOT = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const WORDS_RE = /^[A-Za-z0-9 .,:_/'+=%@()-]{1,100}$/;
export const WORDS_MAX = 100;
export const STEP_MAX = 1_000_000_000;
export const RQ = /^rq_[0-9A-HJKMNP-TV-Z]{26}$/;

export const NO_KEY = workspacesText.noKey;

export const MAX_WORKSPACES = 100;
export const FRESH_MS = 3 * 60_000;

export interface Hold {
  memoryMB: number;
  cpus: number;
}

// Words carry no authority.
export interface Word {
  at: number;
  text: string;
  step: { n: number; m: number } | null;
}

export interface Workspace {
  name: string;
  agent: string;
  asked: Size;
  size: Size;
  why: string;
  state: State;
  user: string | null;
  clear: boolean;
  hold: Hold | null;
  at: number;
  changedAt: number;
  approvedAt: number | null;
  by: string | null;
  order: number | null;
  saveAskedAt: number | null;
  pausedBy: PausedBy | null;
  saved: boolean | null;
  reason: string | null;
  endedBy: "owner" | "agent" | null;
  boot: string | null;
  word: Word | null;
  rq: string | null;
  to?: "light" | null;
  frozen?: { at: number; text: string } | null;
  claim?: { key: string; n: number } | null;
  usage?: { memoryMB: number; cpu: number; at: number } | null;
  reach?: { at: number } | null;
  own?: true | null;
  // Granted only by an approver's signed approve with --screen, and usable only while open.
  screen?: "asked" | "granted" | null;
}

export interface FenceNote {
  ok: boolean;
  why: string;
}
export interface ProofNote {
  user: string;
  at: number;
  ok: boolean;
  why: string;
}
// Display only: no decision reads it.
export interface WsNotes {
  waiting: { name: string; why: string }[];
}
export const NOTE_MAX = 200;

export interface AccountUse {
  agent: string;
  usedAt: number;
  key?: string; // so another agent claiming the name gets none
}

export interface WsState {
  v: 1;
  boot: string | null;
  beat: number | null;
  nameSeq: number;
  orderSeq: number;
  workspaces: Workspace[];
  accounts: Record<string, AccountUse>;
  fence?: FenceNote;
  proof?: ProofNote;
  notes?: WsNotes;
  clearing?: string[];
}

export const STATE_V = 1;
export const emptyState = (): WsState => ({ v: 1, boot: null, beat: null, nameSeq: 0, orderSeq: 0, workspaces: [], accounts: {} });

// Own keys only, so "constructor" reads as missing.
export const own = <T>(o: Record<string, T>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined);

export interface Rules {
  requestMs: number;
  maxRequests: number;
  progressMs: number;
  quietMs: number;
  saveMs: number;
  approvalMs: number;
  keepMs: number;
  sizes: Record<Size, { memoryMB: number; cpus: number; maxAtOnce: number }>;
  budget: { memoryMB?: number; cpus?: number };
}

export interface Step {
  name: string;
  type: string;
  text: string;
}

export type Code = "not-found" | "busy" | "expired" | "usage" | "denied";
export type Result = { ok: true; state: WsState; name: string; said: string; steps: Step[] } | { ok: false; why: string; code?: Code };
const no = (why: string, code?: Code): Result => ({ ok: false, why, ...(code ? { code } : {}) });
const yes = (state: WsState, name: string, said: string, steps: Step[]): Result => ({ ok: true, state, name, said, steps });

export const find = (s: WsState, name: string) => s.workspaces.find((w) => w.name === name);
export const isFinal = (w: Pick<Workspace, "state">) => FINAL.includes(w.state);

// Unknown keys on the state and on each workspace survive every step: the spreads keep them.
export function put(s: WsState, w: Workspace): WsState {
  return { ...s, workspaces: s.workspaces.map((x) => (x.name === w.name ? w : x)) };
}
export function move(w: Workspace, state: State, now: number, more: Partial<Workspace> = {}): Workspace {
  return { ...w, ...more, state, changedAt: now };
}

export function cleanWords(v: string): string | undefined {
  const t = v.replace(/\s+/g, " ").trim();
  return WORDS_RE.test(t) ? t : undefined;
}

const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const hours = (ms: number) => Math.max(1, Math.round(ms / 3_600_000));
export const clockOf = (at: number) => workspacesText.clockUtc(new Date(at).toISOString().slice(11, 16));
const label = (w: Pick<Workspace, "name" | "size">) => workspacesText.labelOf(w.name, SIZE_WORD[w.size]);
const gbOf = (mb: number) => workspacesText.gigabytes((mb / 1024).toFixed(1));

export function request(s: WsState, o: { agent: string; size: Size; why: string; rq?: string; screen?: boolean }, r: Rules, now: number): Result {
  if (!AGENT.test(o.agent)) return no(workspacesText.agentNameFormat, "usage");
  if (RESERVED.includes(o.agent)) return no(workspacesText.agentIsApprover(o.agent), "usage");
  if (!isSize(o.size)) return no(workspacesText.sizesAre(SIZES.join(", ")), "usage");
  const why = cleanWords(o.why);
  if (!why) return no(workspacesText.whyFormat(WORDS_MAX), "usage");
  const waiting = s.workspaces.filter((w) => w.state === "requested").length;
  if (waiting >= r.maxRequests) return no(workspacesText.requestsWait(waiting, r.maxRequests), "busy");
  if (s.workspaces.filter((w) => !isFinal(w)).length >= MAX_WORKSPACES) return no(workspacesText.workspacesLive(MAX_WORKSPACES), "busy");
  const n = s.nameSeq + 1;
  if (n > NAME_SEQ_MAX) return no(workspacesText.numbersUsed, "busy");
  const w: Workspace = { name: `${o.agent}-${n}`, agent: o.agent, asked: o.size, size: o.size, why, state: "requested", user: null, clear: false, hold: null, at: now, changedAt: now, approvedAt: null, by: null, order: null, saveAskedAt: null, pausedBy: null, saved: null, reason: null, endedBy: null, boot: null, word: null, rq: o.rq !== undefined && RQ.test(o.rq) ? o.rq : null, ...(o.screen ? { screen: "asked" as const } : {}) };
  const st = trim({ ...s, nameSeq: n, workspaces: [...s.workspaces, w] });
  return yes(st, w.name, workspacesText.requestAsks(w.name, SIZE_WORD[o.size], o.screen ? workspacesText.withScreen : "", clockOf(now + r.requestMs)), [{ name: w.name, type: "requested", text: workspacesText.requestEvent(o.agent, label(w), why).slice(0, 240) }]);
}

function trim(s: WsState): WsState {
  let drop = s.workspaces.length - MAX_WORKSPACES;
  if (drop <= 0) return s;
  return { ...s, workspaces: s.workspaces.filter((w) => !(drop > 0 && isFinal(w) && drop--)) };
}

export function approve(s: WsState, o: { name: string; size: Size; by: string; pool: readonly string[]; screen?: boolean }, r: Rules, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (w.state !== "requested") return no(workspacesText.nothingToApprove(w.name, w.state), w.state === "expired" ? "expired" : undefined);
  if (now - w.at > r.requestMs) return no(workspacesText.expiredNobody(w.name, hours(r.requestMs)), "expired");
  if (!isSize(o.size) || !fitsIn(o.size, w.asked)) return no(workspacesText.approveAtAsked(w.name, SIZE_WORD[w.asked]), "usage");
  if (o.screen && w.screen !== "asked") return no(workspacesText.noScreenAsked(w.name), "usage");
  if (!o.pool.length) return no(workspacesText.noPoolAccountStart);
  const screen = w.screen === "asked" ? { screen: o.screen ? ("granted" as const) : null } : {};
  const next = move(w, "approved", now, { size: o.size, approvedAt: now, by: o.by.slice(0, 120), order: s.orderSeq + 1, ...screen });
  const smaller = workspacesText.approvedHow(o.size !== w.asked ? workspacesText.approvedSmaller(SIZE_WORD[o.size], w.agent, SIZE_WORD[w.asked]) : "", w.screen === "asked" ? (o.screen ? workspacesText.withDesktop : workspacesText.withNoScreen) : "");
  const st = assign(put({ ...s, orderSeq: s.orderSeq + 1 }, next), o.pool, now);
  const got = find(st.state, w.name)!;
  const last = got.user ? own(s.accounts, got.user)?.agent : undefined;
  const where = got.user ? workspacesText.approvedWhere(got.user, got.clear ? workspacesText.approvedClears(last ?? workspacesText.lastAgent, got.user) : "") : workspacesText.approvedPoolFull;
  return yes(st.state, w.name, workspacesText.approvedText(w.name, smaller, where), [{ name: w.name, type: "approved", text: workspacesText.approvedEvent(w.name, smaller, o.by).slice(0, 240) }, ...st.steps]);
}

// No signature: a denial gives nobody anything, so the box can't tell whose it is.
export function deny(s: WsState, o: { name: string; reason: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (w.state !== "requested") return no(workspacesText.denyNotRequest(w.name, w.state));
  const reason = o.reason === "" ? "" : cleanWords(o.reason);
  if (reason === undefined) return no(workspacesText.reasonFormat(WORDS_MAX), "usage");
  const st = put(s, move(w, "denied", now, { reason }));
  return yes(st, w.name, workspacesText.deniedText(w.name, reason ? workspacesText.stateDeniedReason(reason) : ""), [{ name: w.name, type: "denied", text: workspacesText.deniedEvent(w.name, reason ? workspacesText.stateDeniedReason(reason) : "") }]);
}

export function end(s: WsState, o: { name: string; by: "owner" | "agent"; agent?: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (o.by === "agent" && o.agent !== w.agent) return no(workspacesText.notYours(w.name, w.agent, o.agent));
  if (isFinal(w)) return no(workspacesText.endedAlready(w.name, w.state));
  if (w.state === "ending") return no(workspacesText.endingAlready(w.name));
  const who = o.by === "owner" ? workspacesText.anApprover : w.agent;
  if (w.state === "requested" || w.state === "approved" || w.state === "starting") {
    const st = put(s, move(w, "withdrawn", now, { endedBy: o.by, order: null, hold: null, saveAskedAt: null }));
    return yes(st, w.name, workspacesText.withdrawnText(w.name, who), [{ name: w.name, type: "withdrawn", text: workspacesText.withdrawnEvent(w.name, who) }]);
  }
  if (w.state === "paused") {
    const st = put(s, move(w, "ended", now, { endedBy: o.by, hold: null, saveAskedAt: null }));
    return yes(st, w.name, workspacesText.endedText(w.name, who, w.user ? workspacesText.filesStay(w.user) : ""), [{ name: w.name, type: "ended", text: workspacesText.endedEvent(w.name, who) }]);
  }
  const st = put(s, move(w, "ending", now, { endedBy: o.by, saveAskedAt: null }));
  return yes(st, w.name, workspacesText.endingText(w.name, w.user ? workspacesText.filesStay(w.user) : ""), [{ name: w.name, type: "ending", text: workspacesText.endingEvent(w.name, who) }]);
}

export function pause(s: WsState, o: { name: string }, r: Rules, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (w.state === "ready") {
    const st = put(s, move(w, "saving", now, { saveAskedAt: now, pausedBy: "owner" }));
    return yes(st, w.name, workspacesText.saveAsked(w.agent, w.name, clockOf(now + r.progressMs + r.saveMs)), [{ name: w.name, type: "saving", text: workspacesText.saveAskedEvent(w.name) }]);
  }
  if (w.state === "approved" || w.state === "starting") return pausedNow(s, w, "owner", now);
  if (w.state === "saving") return no(workspacesText.savingAlready(w.name));
  return no(workspacesText.pauseNothing(w.name, w.state));
}

export function pausedNow(s: WsState, w: Workspace, by: PausedBy, now: number, saved: boolean | null = null): Result {
  const st = put(s, move(w, "paused", now, { pausedBy: by, order: null, hold: null, saved, saveAskedAt: null, ...(w.to ? { to: null } : {}) }));
  return yes(st, w.name, workspacesText.pausedText(w.name, PAUSED_WORD[by]), [{ name: w.name, type: "paused", text: workspacesText.pausedEvent(w.name, PAUSED_WORD[by], saved === false ? workspacesText.unsaved : "") }]);
}

export function saved(s: WsState, o: { name: string; agent: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (w.agent !== o.agent) return no(workspacesText.notYours(w.name, w.agent, o.agent));
  if (w.state !== "saving") return no(workspacesText.savedNotAsked(w.name, w.state));
  const r = pausedNow(s, w, w.pausedBy ?? "owner", now, true);
  return r.ok ? { ...r, said: workspacesText.savedAndPaused(w.name) } : r;
}

export function resume(s: WsState, o: { name: string; by: string; pool: readonly string[] }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (w.state !== "paused") return no(workspacesText.resumeNotPaused(w.name, w.state));
  const next = move(w, "approved", now, { pausedBy: null, saved: null, order: s.orderSeq + 1, approvedAt: now, by: o.by.slice(0, 120) });
  const st = assign(put({ ...s, orderSeq: s.orderSeq + 1 }, next), o.pool, now);
  return yes(st.state, w.name, workspacesText.resumesWhenFree(w.name), [{ name: w.name, type: "resumed", text: workspacesText.resumedEvent(w.name, o.by).slice(0, 240) }, ...st.steps]);
}

export type Do = "continue" | "save" | "downsize" | "stop";
export function doFor(w: Workspace | undefined): Do {
  if (!w) return "stop";
  if (w.state === "saving") return w.to ? "downsize" : "save";
  if (w.state === "ready" || w.state === "requested" || w.state === "approved" || w.state === "starting") return "continue";
  return "stop";
}

export function progress(s: WsState, o: { name: string; agent: string; text: string; step: { n: number; m: number } | null }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspacesText.noWorkspace(o.name), "not-found");
  if (w.agent !== o.agent) return no(workspacesText.notYours(w.name, w.agent, o.agent));
  const text = cleanWords(o.text);
  if (!text) return no(workspacesText.wordsFormat(WORDS_MAX), "usage");
  if (o.step && !(Number.isSafeInteger(o.step.n) && Number.isSafeInteger(o.step.m) && o.step.n >= 0 && o.step.m >= 1 && o.step.n <= o.step.m && o.step.m <= STEP_MAX)) return no(workspacesText.stepFormat, "usage");
  if (isFinal(w)) return yes(s, w.name, workspacesText.stopState(w.name, w.state), []);
  const st = put(s, { ...w, word: { at: now, text, step: o.step } });
  const d = doFor(w);
  return yes(st, w.name, d === "save" ? workspacesText.saveThenReport(w.name) : d === "downsize" ? workspacesText.dropThenReport(w.name) : d === "stop" ? workspacesText.stopState(w.name, w.state) : workspacesText.notedFor(w.name), []);
}

export function assign(s: WsState, pool: readonly string[], now: number): { state: WsState; steps: Step[] } {
  let st = s;
  const steps: Step[] = [];
  for (const w of queued(st).filter((x) => x.user === null)) {
    const kept = new Set(st.workspaces.filter((x) => x.user !== null && KEEPS.includes(x.state)).map((x) => x.user!));
    const free = pool.filter((u) => !kept.has(u));
    if (!free.length) break;
    // Under the same claim key only, when either has one: a name is a label.
    const same = (a: AccountUse | undefined) => a !== undefined && a.agent === w.agent && (a.key ?? null) === (w.claim?.key ?? null);
    const mine = free.find((u) => same(own(st.accounts, u)));
    const unused = free.find((u) => own(st.accounts, u) === undefined);
    const oldest = [...free].sort((a, b) => (own(st.accounts, a)?.usedAt ?? 0) - (own(st.accounts, b)?.usedAt ?? 0) || pool.indexOf(a) - pool.indexOf(b))[0]!;
    const user = mine ?? unused ?? oldest;
    const prev = own(st.accounts, user);
    const clear = prev !== undefined && !same(prev);
    st = put({ ...st, accounts: { ...st.accounts, [user]: { agent: w.agent, usedAt: now, ...(w.claim ? { key: w.claim.key } : {}) } } }, { ...w, user, clear });
    steps.push({ name: w.name, type: "account", text: workspacesText.givenEvent(w.name, user, clear ? workspacesText.givenClears(prev!.agent, user) : "") });
  }
  return { state: st, steps };
}

// A person's own Whole approves itself with the same Touch ID touch, and has no pool fence.
export const OWNER_AGENT = "owner";
export const PERSON = /^[a-z_][a-z0-9_.-]{0,31}$/;
export function ownWhole(s: WsState, o: { user: string; why: string; by: string; rq?: string }, r: Rules, now: number): Result {
  if (!PERSON.test(o.user)) return no(workspacesText.notPersonAccount, "usage");
  const why = cleanWords(o.why);
  if (!why) return no(workspacesText.whyFormat(WORDS_MAX), "usage");
  if (s.workspaces.some((w) => w.own && !isFinal(w))) return no(workspacesText.ownWholeLive, "busy");
  if (s.workspaces.filter((w) => !isFinal(w)).length >= MAX_WORKSPACES) return no(workspacesText.workspacesLive(MAX_WORKSPACES), "busy");
  const n = s.nameSeq + 1;
  if (n > NAME_SEQ_MAX) return no(workspacesText.numbersUsed, "busy");
  const w: Workspace = { name: `${OWNER_AGENT}-${n}`, agent: OWNER_AGENT, asked: "whole", size: "whole", why, state: "approved", user: o.user, clear: false, hold: null, at: now, changedAt: now, approvedAt: now, by: o.by.slice(0, 120), order: s.orderSeq + 1, saveAskedAt: null, pausedBy: null, saved: null, reason: null, endedBy: null, boot: null, word: null, rq: o.rq !== undefined && RQ.test(o.rq) ? o.rq : null, own: true };
  const st = trim({ ...s, nameSeq: n, orderSeq: s.orderSeq + 1, workspaces: [...s.workspaces, w] });
  void r;
  return yes(st, w.name, workspacesText.wholeApproved(w.name, o.user), [{ name: w.name, type: "approved", text: workspacesText.wholeEvent(w.name, o.user, o.by).slice(0, 240) }]);
}

export function seen(s: WsState, name: string, text: string, now: number): WsState {
  const w = find(s, name);
  if (!w?.own || !OPEN.includes(w.state)) return s;
  if (w.word && now - w.word.at < 60_000) return s;
  return put(s, { ...w, word: { at: now, text: cleanWords(text) ?? workspacesText.wordInUse, step: null } });
}

export const screenOpen = (w: Pick<Workspace, "screen" | "state" | "own">): boolean => w.screen === "granted" && OPEN.includes(w.state) && !w.own;

export function cleared(s: WsState, name: string): WsState {
  const w = find(s, name);
  return w?.clear ? put(s, { ...w, clear: false }) : s;
}

export const queued = (s: WsState) => s.workspaces.filter((w) => w.state === "approved").sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

export function held(s: WsState): { memoryMB: number; cpus: number; whole: boolean } {
  let memoryMB = 0;
  let cpus = 0;
  let whole = false;
  for (const w of s.workspaces.filter((x) => HOLDS.includes(x.state) || (x.state === "paused" && x.frozen))) {
    if (w.size === "whole") whole = true;
    memoryMB += w.hold?.memoryMB ?? 0;
    cpus += w.hold?.cpus ?? 0;
  }
  return { memoryMB, cpus, whole };
}

export function holdOf(size: Size, r: Rules): Hold {
  if (size === "whole") return { memoryMB: r.budget.memoryMB ?? 0, cpus: r.budget.cpus ?? 0 };
  return { memoryMB: r.sizes[size].memoryMB, cpus: r.sizes[size].cpus };
}

// In queue order, so a Whole asked first is never passed by later Lights.
export function whyNotStart(s: WsState, w: Workspace, r: Rules): string | null {
  if (w.state !== "approved") return null;
  const live = s.workspaces.filter((x) => x.name !== w.name && HOLDS.includes(x.state));
  const ahead = queued(s).filter((x) => (x.order ?? 0) < (w.order ?? 0) && (x.size === w.size || x.size === "whole" || w.size === "whole"));
  if (ahead.length) return workspacesText.nextAfter(ahead.map((x) => x.name).join(", "));
  if (!w.user) return workspacesText.poolInUse;
  const whole = live.find((x) => x.size === "whole");
  if (whole) return workspacesText.hasWholeBox(label(whole));
  if (w.size === "whole" && live.length) return workspacesText.holdsRoom(live.map(label).join(", "), live.length === 1 ? "holds" : "hold");
  const same = live.filter((x) => x.size === w.size);
  if (same.length >= r.sizes[w.size].maxAtOnce) return workspacesText.atMostRuns(r.sizes[w.size].maxAtOnce, SIZE_WORD[w.size], same.map((x) => x.name).join(", "), same.length === 1 ? "runs" : "run");
  if (w.size !== "whole" && r.budget.memoryMB !== undefined) {
    const need = holdOf(w.size, r).memoryMB;
    if (need > r.budget.memoryMB) return workspacesText.sizeOverVmBudget(SIZE_WORD[w.size], gbOf(need), gbOf(r.budget.memoryMB));
    const h = held(s);
    if (h.memoryMB + need > r.budget.memoryMB) return workspacesText.workspacesHold(gbOf(h.memoryMB), gbOf(r.budget.memoryMB));
  }
  return null;
}

export function start(s: WsState, r: Rules, now: number): { state: WsState; steps: Step[] } {
  let st = s;
  const steps: Step[] = [];
  for (const w of queued(s)) {
    const cur = find(st, w.name)!;
    if (whyNotStart(st, cur, r) !== null) continue;
    st = put(st, move(cur, "starting", now, { order: null, hold: holdOf(cur.size, r) }));
    steps.push({ name: w.name, type: "starting", text: workspacesText.startingHeld(label(cur)) });
  }
  return { state: st, steps };
}

export function ready(s: WsState, name: string, boot: string, now: number): Result {
  const w = find(s, name);
  if (!w) return no(workspacesText.noWorkspace(name), "not-found");
  if (w.state !== "starting") return no(workspacesText.readyOnlyFromStarting(w.name, w.state));
  if (w.clear) return no(workspacesText.accountHoldsFiles(w.name));
  const st = put(s, move(w, "ready", now, { boot, word: null }));
  return yes(st, w.name, workspacesText.isReady(w.name), [{ name: w.name, type: "ready", text: workspacesText.readyEvent(label(w), w.user) }]);
}

export function ended(s: WsState, name: string, now: number): { state: WsState; steps: Step[] } {
  const w = find(s, name);
  if (!w || w.state !== "ending") return { state: s, steps: [] };
  return { state: put(s, move(w, "ended", now, { hold: null })), steps: [{ name, type: "ended", text: workspacesText.endedByEvent(name, w.endedBy === "owner" ? workspacesText.anApprover : w.agent, w.user ? workspacesText.filesStayShort(w.user) : "") }] };
}

export function failed(s: WsState, name: string, why: string, now: number): { state: WsState; steps: Step[] } {
  const w = find(s, name);
  if (!w || isFinal(w)) return { state: s, steps: [] };
  const r = cleanWords(why.replace(/[^A-Za-z0-9 .,:_/'+=%@()-]/g, " ").slice(0, WORDS_MAX)) ?? workspacesText.couldntMakeReady;
  return { state: put(s, move(w, "failed", now, { reason: r, order: null, hold: null, saveAskedAt: null })), steps: [{ name, type: "failed", text: workspacesText.failedEvent(name, r) }] };
}

export function tick(s: WsState, r: Rules, now: number): { state: WsState; steps: Step[] } {
  let st = s;
  const steps: Step[] = [];
  for (const w of s.workspaces) {
    if (w.state === "requested" && now - w.at > r.requestMs) {
      const why = workspacesText.nobodyApproved(hours(r.requestMs));
      st = put(st, move(w, "expired", now, { reason: why }));
      steps.push({ name: w.name, type: "expired", text: workspacesText.expiredEvent(w.name, why) });
    } else if (w.state === "approved" && w.approvedAt !== null && now - w.approvedAt > r.approvalMs) {
      const why = workspacesText.approvalDidntStart(hours(r.approvalMs));
      st = put(st, move(w, "expired", now, { order: null, reason: why }));
      steps.push({ name: w.name, type: "expired", text: workspacesText.expiredEvent(w.name, why) });
    } else if (w.state === "ready") {
      const q = quietFor(w, now);
      if (q !== null && q >= r.quietMs) {
        st = put(st, move(w, "saving", now, { saveAskedAt: now, pausedBy: "quiet" }));
        steps.push({ name: w.name, type: "saving", text: workspacesText.saveNoWord(w.name, w.agent, mins(q)) });
      }
    } else if (w.state === "saving" && w.saveAskedAt !== null && now - w.saveAskedAt > r.saveMs) {
      const p = pausedNow(st, w, w.pausedBy ?? "owner", now, false);
      if (p.ok) {
        st = p.state;
        steps.push(...p.steps);
      }
    }
  }
  const keep = st.workspaces.filter((w) => !(isFinal(w) && now - w.changedAt > r.keepMs));
  if (keep.length !== st.workspaces.length) st = { ...st, workspaces: keep };
  return { state: st, steps };
}

export function quietFor(w: Workspace, now: number): number | null {
  if (!OPEN.includes(w.state)) return null;
  return Math.max(0, now - Math.max(w.word?.at ?? 0, w.changedAt));
}

// After a restart nothing holds, and approvals are kept. The same boot again changes nothing.
export function onBoot(s: WsState, boot: string, now: number): { state: WsState; steps: Step[] } {
  if (s.boot === boot) return { state: s, steps: [] };
  let st: WsState = { ...s, boot };
  const steps: Step[] = [];
  for (const w of s.workspaces) {
    if (w.state === "starting" || OPEN.includes(w.state)) {
      st = put(st, move(w, "paused", now, { pausedBy: "restart", order: null, hold: null, saved: null, saveAskedAt: null }));
      steps.push({ name: w.name, type: "paused", text: workspacesText.restartPaused(w.name, clockOf(now)) });
    } else if (w.state === "paused" && w.frozen) {
      st = put(st, move(w, "paused", now, { pausedBy: "restart", frozen: null, hold: null }));
      steps.push({ name: w.name, type: "paused", text: workspacesText.restartPaused(w.name, clockOf(now)) });
    } else if (w.state === "ending") {
      const e = ended(st, w.name, now);
      st = e.state;
      steps.push(...e.steps);
    }
  }
  return { state: st, steps };
}

// With workspaces off or no boot stamp, waiting ones pause too, so an old approval never starts by
// itself once a new key is pinned.
export function boxPause(s: WsState, by: "disk" | "off" | "noboot", now: number): { state: WsState; steps: Step[] } {
  const states: readonly State[] = by === "disk" ? ["starting", "ready", "saving"] : ["approved", "starting", "ready", "saving"];
  let st = s;
  const steps: Step[] = [];
  for (const w of s.workspaces.filter((x) => states.includes(x.state))) {
    const p = pausedNow(st, w, by, now, w.state === "saving" ? false : null);
    if (p.ok) {
      st = p.state;
      steps.push(...p.steps);
    }
  }
  return { state: st, steps };
}

export function openFor(s: WsState, user: string, boot: string, now: number): { ws: Workspace } | { why: string } {
  if (!fresh(s, now)) return { why: workspacesText.stateStale };
  const w = s.workspaces.find((x) => x.user === user && OPEN.includes(x.state));
  if (!w) {
    const k = s.workspaces.find((x) => x.user === user && KEEPS.includes(x.state));
    return { why: k ? workspacesText.isState(k.name, k.state) : workspacesText.noWorkspaceOpen(user) };
  }
  if (w.boot !== boot) return { why: workspacesText.wentReadyBefore(w.name) };
  return { ws: w };
}

export const fresh = (s: WsState, now: number) => s.beat !== null && now - s.beat <= FRESH_MS && s.beat - now <= FRESH_MS;

export function floorWhy(freeBytes: number | undefined, floorGB: number | undefined, name: string): string | undefined {
  if (floorGB === undefined) return workspacesText.settingsUnreadableFloor;
  if (freeBytes === undefined) return workspacesText.diskUnreadable;
  return freeBytes / 1e9 < floorGB ? workspacesText.diskBelowFloor(floorGB, name) : undefined;
}

export function parseBoot(out: string): string | undefined {
  const t = out.trim();
  return BOOT.test(t) ? t : undefined;
}

export function stateLine(w: Workspace): string {
  if (w.state === "paused" && w.frozen) return workspacesText.statePausedStopped(w.frozen.text);
  if (w.state === "paused" && w.pausedBy) return workspacesText.statePausedLine(PAUSED_WORD[w.pausedBy], w.saved === false ? workspacesText.unsaved : "");
  if (w.state === "saving") return w.to ? workspacesText.stateSavingLight : w.pausedBy === "quiet" ? workspacesText.stateSavingNoWord : w.pausedBy === "memory" ? workspacesText.stateSavingMemory : workspacesText.stateSavingApprover;
  // A denial is unsigned (anyone in the agent account can send one), so its words say so.
  if (w.state === "denied") return workspacesText.stateDenied(w.reason ? workspacesText.stateDeniedReason(w.reason) : "");
  if ((w.state === "expired" || w.state === "failed") && w.reason) return workspacesText.stateReason(w.state, w.reason);
  if (w.state === "ended" || w.state === "withdrawn") return workspacesText.stateBy(w.state, w.endedBy === "owner" ? workspacesText.anApprover : w.agent);
  if (w.state === "approved" && w.size !== w.asked) return workspacesText.stateApprovedAsked(w.size, w.asked);
  return w.state;
}
