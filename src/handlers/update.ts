// The controller's signed update and rollback through the agent spool. The signature names the version, so the update's yes is
// the person's touch. A rollback to an old-format install is an admin's at the box only.
import type { Answer, HandlerCtx, SignedHandler } from "../core/dispatch.ts";
import { cli } from "../copy/index.ts";
import { parseVersion } from "../release.ts";
import { startUpdateOp, type UpdateKind, updateArgsProblem } from "../update/start.ts";

const handler = (kind: UpdateKind): SignedHandler => ({
  action: kind,
  subject: () => "box",
  check: (args) => updateArgsProblem(kind, args) ?? (kind === "rollback" && typeof args.to === "string" && parseVersion(args.to)!.major < 3 ? cli.rollbackToV2 : undefined),
  apply: (c: HandlerCtx, r): Promise<Answer> => startUpdateOp(c, kind, r.statement.args, r.by.actor, { signed: true }),
});

export const handlers = { signed: [handler("update"), handler("rollback")] };
