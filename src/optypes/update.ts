// update and rollback (update/run.ts): signed, at the box by an admin, or begun by the guard for an auto-update.
// Cancelled before the swap the op ends and its child resumes the box; past it only rollback goes back. After a restart a pre-swap update is cancelled and a post-swap one carries on with its proof (passes/update.ts).
import type { Op } from "../core/ops.ts";
import { ROLLBACK_PHASES, UPDATE_PHASES } from "../update/run.ts";
import type { OpDecl } from "./decl.ts";

const past = (op: Op, phase: string) => op.phases.indexOf(op.phase) >= op.phases.indexOf(phase);
const cancel: OpDecl["cancel"] = async (c, op, actor) => (await import("../opcancel.ts")).endAsCancelled(c, op, actor);

export const optypes: OpDecl[] = [
  { type: "update", phases: UPDATE_PHASES, pointOfNoReturn: "swap", onBoot: (op) => (past(op, "swap") ? "resume" : "cancel"), who: ["owner", "admin", "service"], wayBack: "taskbox rollback goes back to the install before.", cancel },
  { type: "rollback", phases: ROLLBACK_PHASES, pointOfNoReturn: "swap", onBoot: (op) => (past(op, "swap") ? "resume" : "cancel"), who: ["owner", "admin"], wayBack: "taskbox update goes forward again.", cancel },
];
