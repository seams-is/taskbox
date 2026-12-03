// A signed clear runs in the guard's pass only once the account runs nothing. An account a workspace
// keeps (approved to ending, or paused) is never cleared: it is ended first.
import { readPoolRecord } from "../pin.ts";
import type { PoolAccount } from "./box.ts";
import { deleteMoved, type HandoverDeps, moveAside } from "./handover.ts";
import { AGENT, KEEPS, own, type Step, type WsState } from "./model.ts";
import { workspaces } from "../copy/index.ts";

export const CLEARING_MAX = 8;

export function askClear(s: WsState, agent: string): { ok: true; state: WsState; said: string; steps: Step[] } | { ok: false; why: string } {
  if (!AGENT.test(agent)) return { ok: false, why: workspaces.signedClearTakes };
  const users = Object.entries(s.accounts).filter(([, a]) => a.agent === agent).map(([u]) => u);
  if (!users.length) return { ok: false, why: workspaces.signedClearNoAccount(agent) };
  const busy = s.workspaces.find((w) => w.agent === agent && w.user && KEEPS.includes(w.state));
  if (busy) return { ok: false, why: workspaces.signedClearBusy(busy.name, busy.state, busy.user) };
  const list = s.clearing ?? [];
  if (list.includes(agent)) return { ok: true, state: s, said: workspaces.signedClearAlready(agent), steps: [] };
  if (list.length >= CLEARING_MAX) return { ok: false, why: workspaces.signedClearTooMany };
  return { ok: true, state: { ...s, clearing: [...list, agent] }, said: workspaces.signedClearNext(agent, users.join(", ")), steps: [{ name: agent, type: "clear-asked", text: workspaces.signedClearEvent(agent, users.join(", ")) }] };
}

export async function clearAsked(o: { h: HandoverDeps; poolRecord: string; pool: readonly PoolAccount[]; emptyNow: Map<string, boolean>; state: WsState; apply: (fn: (s: WsState) => { state: WsState; steps: Step[] }) => Promise<unknown>; problems: string[] }): Promise<void> {
  const list = o.state.clearing ?? [];
  if (!list.length) return;
  const rec = readPoolRecord(o.poolRecord, o.h.rootUid ?? 0);
  for (const agent of list) {
    const users = Object.entries(o.state.accounts).filter(([, a]) => a.agent === agent).map(([u]) => u);
    const busy = o.state.workspaces.some((w) => w.agent === agent && w.user && KEEPS.includes(w.state));
    if (busy) {
      await o.apply((s) => ({ state: { ...s, clearing: (s.clearing ?? []).filter((x) => x !== agent) }, steps: [{ name: agent, type: "clear-dropped", text: workspaces.signedClearDropped(agent) }] }));
      continue;
    }
    const done: string[] = [];
    let wait = false;
    for (const user of users) {
      const a = o.pool.find((x) => x.name === user);
      const gid = rec !== "bad" ? rec.groups[user]?.gid : undefined;
      if (!a || gid === undefined || o.emptyNow.get(user) !== true) {
        wait = true;
        continue;
      }
      const why = moveAside(o.h, { user, uid: a.uid, gid });
      if (why) {
        o.problems.push(workspaces.signedClearNotCleared(agent, user, why));
        wait = true;
        continue;
      }
      const left = await deleteMoved(o.h, user);
      if (left.length) o.problems.push(workspaces.signedClearLeft(agent, user, left.length));
      done.push(user);
    }
    await o.apply((s) => {
      const accounts = { ...s.accounts };
      for (const u of done) if (own(accounts, u)?.agent === agent) delete accounts[u];
      const still = wait && done.length < users.length;
      const steps: Step[] = done.length ? [{ name: agent, type: "cleared", text: workspaces.signedClearDone(agent, done.join(", "), done.length === 1 ? workspaces.theAccountIs : workspaces.theAccountsAre) }] : [];
      return { state: { ...s, accounts, clearing: still ? (s.clearing ?? []) : (s.clearing ?? []).filter((x) => x !== agent) }, steps };
    });
  }
}
