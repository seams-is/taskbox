// op cancel, as the guard applies it, whoever asks: signed from the controller, the service account from its spool, an admin at the box
// from root's admin spool. The op's type says who may cancel it and how (src/optypes/); one it can't cancel, or past its point of no return, is refused.
import type { Answer, HandlerCtx } from "./core/dispatch.ts";
import { isId } from "./core/ids.ts";
import { cancel, opEvent, pastNoReturn, readOp, writeOp } from "./core/ops.ts";
import type { Args } from "./core/statement.ts";
import type { OpDecl, Starter } from "./optypes/decl.ts";
import { opDecls } from "./optypes/index.ts";
import { cli } from "./copy/index.ts";

export const opIdOf = (a: Args | Record<string, unknown>): string | undefined => (Array.isArray(a.words) && a.words.length === 1 && isId("op", a.words[0]) ? (a.words[0] as string) : undefined);
export function cancelProblem(a: Record<string, unknown>, admin = false): string | undefined {
  const keys = Object.keys(a).sort().join(",");
  if (keys !== (admin ? "admin,words" : "words") || !opIdOf(a)) return cli.cancelTakesOneId;
  if (admin && !(typeof a.admin === "string" && /^[a-z_][a-z0-9_.-]{0,31}$/.test(a.admin))) return cli.cancelNamesAdmin;
  return undefined;
}

const WHERE: Record<Starter, string> = { owner: cli.whereOwner, service: cli.whereService, admin: cli.whereAdmin };
const list = (xs: readonly string[]) => (xs.length < 2 ? (xs[0] ?? cli.nobody) : cli.listOr(xs.slice(0, -1).join(", "), xs.at(-1)!));

export async function cancelOp(c: HandlerCtx, id: string, role: Starter, actor: string, decls: readonly OpDecl[] = opDecls()): Promise<Answer> {
  const ops = { dir: c.state.ops, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) };
  const r = readOp(ops, id);
  if (r.kind !== "ok") return { ok: false, code: "not-found", said: cli.cancelNoOp(id) };
  const op = r.value;
  if (op.state !== "running") return { ok: true, said: cli.cancelEnded(op.type, op.state), op: id };
  const d = decls.find((x) => x.type === op.type);
  if (!d) return { ok: false, code: "failed", said: cli.cancelNotDeclared(op.type), op: id };
  if (!d.who.includes(role)) return { ok: false, code: "denied", said: cli.cancelWho(op.type, list(d.who.map((w) => WHERE[w]))), op: id };
  if (!d.cancel || !op.cancellable) return { ok: false, code: "failed", said: cli.cancelCant(op.type, d.wayBack), op: id };
  if (pastNoReturn(op)) return { ok: false, code: "failed", said: cli.cancelPast(op.type, op.pointOfNoReturn, d.wayBack), op: id };
  const a = await d.cancel(c, op, actor);
  return { ...a, op: id };
}

export async function endAsCancelled(c: HandlerCtx, op: { id: string; type: string }, actor: string): Promise<Answer> {
  const ops = { dir: c.state.ops, owner: c.rootUid, ...(c.chown ? { chown: c.chown } : {}) };
  const r = readOp(ops, op.id);
  if (r.kind !== "ok") return { ok: false, code: "not-found", said: cli.cancelNoOp(op.id) };
  const done = cancel(r.value, c.now, actor);
  if (!done.ok) return { ok: false, code: "failed", said: done.why };
  writeOp(ops, done.op);
  const e = opEvent(r.value, done.op);
  if (e) c.events.write(e);
  return { ok: true, said: cli.cancelled(op.type, op.id) };
}
