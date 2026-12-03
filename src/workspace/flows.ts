import { clockOf, find, holdOf, move, pausedNow, put, type Result, type Rules, type Step, type Workspace, type WsState } from "./model.ts";
import { workspaces } from "../copy/index.ts";

const no = (why: string, code?: "not-found" | "busy" | "usage"): Result => ({ ok: false, why, ...(code ? { code } : {}) });

export function downsize(s: WsState, o: { name: string }, r: Rules, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspaces.noWorkspace(o.name), "not-found");
  if (w.state !== "ready") return no(workspaces.downsizeNotReady(w.name, w.state));
  if (w.size === "light") return no(workspaces.downsizeAlready(w.name));
  const st = put(s, move(w, "saving", now, { saveAskedAt: now, pausedBy: "owner", to: "light" }));
  return { ok: true, state: st, name: w.name, said: workspaces.downsizeAsked(w.agent, w.name, clockOf(now + r.progressMs + r.saveMs)), steps: [{ name: w.name, type: "saving", text: workspaces.downsizeAskedEvent(w.name) }] };
}

function atLight(s: WsState, w: Workspace, r: Rules, now: number, done: boolean): { state: WsState; steps: Step[] } {
  const next = move(w, "ready", now, { size: "light", hold: holdOf("light", r), to: null, saveAskedAt: null, pausedBy: null });
  const text = done ? workspaces.downsizeDone(w.name) : workspaces.downsizeHeld(w.name, w.agent);
  return { state: put(s, next), steps: [{ name: w.name, type: "ready", text }] };
}

export function downsized(s: WsState, o: { name: string; agent: string }, r: Rules, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspaces.noWorkspace(o.name), "not-found");
  if (w.agent !== o.agent) return no(workspaces.notYours(w.name, w.agent, o.agent));
  if (w.state !== "saving" || w.to !== "light") return no(workspaces.downsizedNotAsked(w.name, w.state));
  const a = atLight(s, w, r, now, true);
  return { ok: true, state: a.state, name: w.name, said: workspaces.downsizedNow(w.name), steps: a.steps };
}

// A downsize not made within saveMs is held to Light anyway, and never paused for it.
export function flowsTick(s: WsState, r: Rules, now: number): { state: WsState; steps: Step[] } {
  let st = s;
  const steps: Step[] = [];
  for (const w of s.workspaces) {
    if (w.state === "saving" && w.to === "light" && w.saveAskedAt !== null && now - w.saveAskedAt > r.saveMs) {
      const a = atLight(st, w, r, now, false);
      st = a.state;
      steps.push(...a.steps);
    }
  }
  return { state: st, steps };
}

export function pauseNow(s: WsState, o: { name: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspaces.noWorkspace(o.name), "not-found");
  if (!["approved", "starting", "ready", "saving"].includes(w.state)) return no(workspaces.pauseNothing(w.name, w.state));
  const p = pausedNow(s, w, "owner", now, w.state === "ready" || w.state === "saving" ? false : null);
  return p.ok ? { ...p, said: workspaces.pauseNow(w.name) } : p;
}

// Paused keeping its hold: its pages are still there.
export function freeze(s: WsState, o: { name: string; text: string }, now: number): { state: WsState; steps: Step[] } {
  const w = find(s, o.name);
  if (!w || (w.state !== "ready" && w.state !== "saving")) return { state: s, steps: [] };
  const text = o.text.replace(/[^\x20-\x7e]/g, " ").slice(0, 100);
  const next = move(w, "paused", now, { pausedBy: "memory", frozen: { at: now, text }, saved: null, saveAskedAt: null, order: null, to: null });
  return { state: put(s, next), steps: [{ name: w.name, type: "paused", text: workspaces.pauseStoppedAtOnce(w.name, text) }] };
}

// One stopped before a restart has no processes left, so it goes back in the queue.
export function thaw(s: WsState, o: { name: string; by: string }, boot: string | null, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspaces.noWorkspace(o.name), "not-found");
  if (w.state !== "paused" || !w.frozen) return no(workspaces.resumeNotStopped(w.name));
  if (!boot || w.boot !== boot) return no(workspaces.resumeFromQueue(w.name));
  const next = move(w, "ready", now, { frozen: null, pausedBy: null, approvedAt: now, by: o.by.slice(0, 120) });
  return { ok: true, state: put(s, next), name: w.name, said: workspaces.resumeContinues(w.name), steps: [{ name: w.name, type: "resumed", text: workspaces.resumeEvent(w.name, o.by).slice(0, 240) }] };
}

// So another agent that reaches the pool account over Tailscale SSH, with no proof by the key,
// gets no shell.
export const REACH_MS = 60_000;
export function reach(s: WsState, o: { name: string; agent: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(workspaces.noWorkspace(o.name), "not-found");
  if (w.agent !== o.agent) return no(workspaces.notYours(w.name, w.agent, o.agent));
  if (w.state !== "ready" && w.state !== "saving") return no(workspaces.connectWhileReadyDot(w.name, w.state));
  return { ok: true, state: put(s, { ...w, reach: { at: now } }), name: w.name, said: workspaces.connectGate(w.name, w.user), steps: [] };
}
export function reachWhy(w: Workspace, now: number): string | undefined {
  if (!w.claim) return undefined;
  const at = w.reach?.at;
  if (at !== undefined && now >= at && now - at <= REACH_MS) return undefined;
  return workspaces.connectClaimKey(w.name);
}

