// The workspace flows on top of the core model (model.ts): downsize to Light, pause now, the
// immediate stop for memory and its resume, and what the box reports for the hold lease. Pure,
// as model.ts is: every step takes the state and the time and returns a new one.
import { clockOf, find, HOLDS, holdOf, move, pausedNow, put, type Result, type Rules, SIZE_WORD, type Step, type Workspace, type WsState } from "./model.ts";

const no = (why: string, code?: "not-found" | "busy" | "usage"): Result => ({ ok: false, why, ...(code ? { code } : {}) });
const label = (w: Pick<Workspace, "name" | "size">) => `${w.name} (${SIZE_WORD[w.size]})`;

// pause --to light: a ready Heavy or Whole is asked to drop to Light work. progress answers downsize.
export function downsize(s: WsState, o: { name: string }, r: Rules, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(`No workspace ${o.name}.`, "not-found");
  if (w.state !== "ready") return no(`${w.name} is ${w.state}. --to light is for a ready workspace.`);
  if (w.size === "light") return no(`${w.name} is Light already.`);
  const st = put(s, move(w, "saving", now, { saveAskedAt: now, pausedBy: "owner", to: "light" }));
  return { ok: true, state: st, name: w.name, said: `Asked ${w.agent} to drop ${w.name} to Light. CI gets the rest by ${clockOf(now + r.progressMs + r.saveMs)} at the latest.`, steps: [{ name: w.name, type: "saving", text: `${w.name} asked to drop to Light, by an approver` }] };
}

// The workspace at Light, ready again in the same account: its hold shrinks and CI gets the rest.
function atLight(s: WsState, w: Workspace, r: Rules, now: number, done: boolean): { state: WsState; steps: Step[] } {
  const next = move(w, "ready", now, { size: "light", hold: holdOf("light", r), to: null, saveAskedAt: null, pausedBy: null });
  const text = done ? `${w.name} dropped to Light; CI has the rest` : `${w.name} held to Light: ${w.agent} didn't say it had dropped within the save time, so Light's caps hold it now`;
  return { state: put(s, next), steps: [{ name: w.name, type: "ready", text }] };
}

// The agent says it dropped to Light: progress --saved --downsized.
export function downsized(s: WsState, o: { name: string; agent: string }, r: Rules, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(`No workspace ${o.name}.`, "not-found");
  if (w.agent !== o.agent) return no(`${w.name} is ${w.agent}'s. ${o.agent} can't act on it.`);
  if (w.state !== "saving" || w.to !== "light") return no(`${w.name} is ${w.state}. --downsized answers a downsize the box asked for.`);
  const a = atLight(s, w, r, now, true);
  return { ok: true, state: a.state, name: w.name, said: `${w.name} is Light now. CI has the rest of the box.`, steps: a.steps };
}

// On each pass, before the core's own time rules: a downsize not made within saveMs is held to
// Light anyway (its caps are Light's from then), and never paused for it.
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

// pause --now: stopped at once, unsaved, after the owner's typed yes on the controller.
export function pauseNow(s: WsState, o: { name: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(`No workspace ${o.name}.`, "not-found");
  if (!["approved", "starting", "ready", "saving"].includes(w.state)) return no(`${w.name} is ${w.state}, so there is nothing to pause.`);
  const p = pausedNow(s, w, "owner", now, w.state === "ready" || w.state === "saving" ? false : null);
  return p.ok ? { ...p, said: `${w.name} paused now, unsaved: its processes stop on the guard's next pass, and CI has its room back.` } : p;
}

// Memory past 150% of the size, or macOS at its highest memory pressure: every process of the
// workspace's account is stopped at once (SIGSTOP), and the workspace is paused, keeping its hold:
// its pages are still there. resume continues it.
export function freeze(s: WsState, o: { name: string; text: string }, now: number): { state: WsState; steps: Step[] } {
  const w = find(s, o.name);
  if (!w || (w.state !== "ready" && w.state !== "saving")) return { state: s, steps: [] };
  const text = o.text.replace(/[^\x20-\x7e]/g, " ").slice(0, 100);
  const next = move(w, "paused", now, { pausedBy: "memory", frozen: { at: now, text }, saved: null, saveAskedAt: null, order: null, to: null });
  return { state: put(s, next), steps: [{ name: w.name, type: "paused", text: `${w.name} stopped at once: ${text}` }] };
}

// resume of a workspace stopped for memory: ready again in the same boot, its processes continued.
// One stopped before a restart has no processes left, so it goes back in the queue (model.resume).
export function thaw(s: WsState, o: { name: string; by: string }, boot: string | null, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(`No workspace ${o.name}.`, "not-found");
  if (w.state !== "paused" || !w.frozen) return no(`${w.name} wasn't stopped for its memory.`);
  if (!boot || w.boot !== boot) return no(`${w.name} was stopped before a restart, so it resumes from the queue.`);
  const next = move(w, "ready", now, { frozen: null, pausedBy: null, approvedAt: now, by: o.by.slice(0, 120) });
  return { ok: true, state: put(s, next), name: w.name, said: `${w.name} continues where it stopped.`, steps: [{ name: w.name, type: "resumed", text: `${w.name} continued by ${o.by}`.slice(0, 240) }] };
}

// connect with a claim proof: the gate of a workspace bound to a claim key opens a session only within
// REACH_MS of its agent's last proved connect, so another agent that reaches the pool account over
// Tailscale SSH, with no proof by the key, gets no shell.
export const REACH_MS = 60_000;
export function reach(s: WsState, o: { name: string; agent: string }, now: number): Result {
  const w = find(s, o.name);
  if (!w) return no(`No workspace ${o.name}.`, "not-found");
  if (w.agent !== o.agent) return no(`${w.name} is ${w.agent}'s. ${o.agent} can't act on it.`);
  if (w.state !== "ready" && w.state !== "saving") return no(`${w.name} is ${w.state}: connect works while it is ready or saving.`);
  return { ok: true, state: put(s, { ...w, reach: { at: now } }), name: w.name, said: `${w.name} runs as ${w.user}: its gate opens a session within a minute.`, steps: [] };
}
// Why the gate stays shut for a bound workspace with no proved connect in time, or undefined.
export function reachWhy(w: Workspace, now: number): string | undefined {
  if (!w.claim) return undefined;
  const at = w.reach?.at;
  if (at !== undefined && now >= at && now - at <= REACH_MS) return undefined;
  return `${w.name} is bound to its agent's claim key: type taskbox workspace connect ${w.name} from where that key lives, then connect within a minute.`;
}

// What the box reports for the hold lease (hold.ts BoxView): a Whole holding room, since its owner's
// last OK, and whether a request waits for the owner.
export function boxHold(s: WsState | undefined): { hold?: { since: number; why: string }; requestWaiting: boolean } {
  if (!s) return { requestWaiting: false };
  const whole = s.workspaces.filter((w) => w.size === "whole" && HOLDS.includes(w.state)).sort((a, b) => (a.approvedAt ?? a.at) - (b.approvedAt ?? b.at))[0];
  const requestWaiting = s.workspaces.some((w) => w.state === "requested");
  return whole ? { hold: { since: whole.approvedAt ?? whole.changedAt, why: `workspace ${label(whole)}` }, requestWaiting } : { requestWaiting };
}

