// A controller's poll: the notifier leaves one in the agent spool each run and the guard records when each controller last polled in root's polls.json (its one writer), so the box knows which controller polled most recently.
import type { Answer, HandlerCtx, UnsignedHandler } from "../core/dispatch.ts";
import { isObj, updateOwnedJson } from "../core/rootfile.ts";
import { guard as guardText } from "../copy/index.ts";

export const CONTROLLER_ID = /^[0-9a-f]{16}$/;
export const POLLS_KEPT = 8;
export interface Polls {
  v: 1;
  polls: { controller: string; at: number }[];
}
const empty = (): Polls => ({ v: 1, polls: [] });
export function parsePolls(v: unknown): Polls | string {
  if (!isObj(v) || v.v !== 1 || !Array.isArray(v.polls) || v.polls.length > POLLS_KEPT) return guardText.pollsNotFile;
  for (const p of v.polls) if (!isObj(p) || typeof p.controller !== "string" || !CONTROLLER_ID.test(p.controller) || !Number.isSafeInteger(p.at)) return guardText.pollNotRead;
  return v as unknown as Polls;
}

const poll: UnsignedHandler = {
  kind: "poll",
  check: (b) => (Object.keys(b).join(",") === "controller" && typeof b.controller === "string" && CONTROLLER_ID.test(b.controller) ? undefined : guardText.pollNamesController),
  async apply(c: HandlerCtx, r): Promise<Answer> {
    const id = r.body.controller as string;
    await updateOwnedJson(c.state.polls, { owner: c.rootUid, max: 8_192 }, parsePolls, empty, (s): { state: Polls; out: undefined } => ({ state: { v: 1 as const, polls: [{ controller: id, at: c.now }, ...s.polls.filter((p) => p.controller !== id)].slice(0, POLLS_KEPT) }, out: undefined }), { mode: 0o644, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) });
    return { ok: true, said: guardText.pollKept };
  },
};

export const handlers = { unsigned: [poll] };
