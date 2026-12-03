// The guard's side of a signed connect begin. The statement carries the hash of each App's state (the codes
// GitHub sends the controller's browser carry the states themselves). Nothing secret comes back to the controller.
import { github } from "./copy/index.ts";
import { bootId } from "./core/boot.ts";
import { CHILD_BUN, runChild } from "./core/child.ts";
import type { Answer, HandlerCtx } from "./core/dispatch.ts";
import { opEvent } from "./core/ops.ts";
import { openControllerConnect } from "./connectflow.ts";

export const CONNECT_CHILD = "/opt/taskbox/app/src/connectchild.ts";
const HEX64 = /^[0-9a-f]{64}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export function beginArgsProblem(a: Record<string, unknown>): string | undefined {
  const extra = Object.keys(a).filter((k) => k !== "runner" && k !== "source" && k !== "jobs" && k !== "timeout");
  if (extra.length) return github.beginTakesNo(extra[0]!);
  if (typeof a.runner !== "string" || !HEX64.test(a.runner) || typeof a.source !== "string" || !HEX64.test(a.source) || a.runner === a.source) return github.connectCarriesOneHashPerApp;
  if (a.jobs !== undefined && !(typeof a.jobs === "string" && REPO.test(a.jobs))) return github.jobsIsRepo;
  return undefined;
}

export async function startControllerConnect(c: HandlerCtx, a: Record<string, unknown>, actor: string, run = runChild): Promise<Answer> {
  const ops = { dir: c.state.ops, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) };
  const o = openControllerConnect({ ops, now: c.now, actor, params: { ...(typeof a.jobs === "string" ? { jobs: a.jobs } : {}) }, stateHashes: { runner: a.runner, source: a.source } });
  if ("why" in o) return { ok: false, code: "busy", said: o.why };
  const e = opEvent(undefined, o.op);
  if (e) c.events.write(e);
  const boot = await bootId(c.sys);
  try {
    const after = await run({ sys: c.sys, ops, events: c.events, log: c.log, boot: boot ?? "" }, o.op, CHILD_BUN, [CONNECT_CHILD], { events: ["connect."] });
    if (after.state !== "running") return { ok: false, code: "failed", said: github.connectCouldntStart(after.why ?? github.jobDidntStart), op: o.op.id };
  } catch (err) {
    c.log(github.logChildDidntStart(o.op.id, String((err as Error)?.message ?? err).slice(0, 200)));
    return { ok: false, code: "failed", said: github.connectCouldntStartJob, op: o.op.id };
  }
  return { ok: true, said: github.connectStarted(o.op.id), op: o.op.id };
}
