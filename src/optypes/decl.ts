// Each op type declared once: phases, point of no return, restart behaviour, who may start it, cancel and way back (core/ops.ts OpType). One file per package, exporting `optypes`, and one line in index.ts.
// Cancel runs in the guard, the one writer of root's ops; a type with none can't be cancelled, and its wayBack is said instead.
import type { Answer, HandlerCtx } from "../core/dispatch.ts";
import type { Op, OpType } from "../core/ops.ts";

export type Starter = "owner" | "service" | "admin";

export interface OpDecl extends OpType {
  who: readonly Starter[];
  wayBack: string;
  // The loop reads its record before each step: the service account cancels by ending that record, since the guard never writes in the service's home.
  byLoop?: true;
  cancel?(c: HandlerCtx, op: Op, actor: string): Promise<Answer>;
}
