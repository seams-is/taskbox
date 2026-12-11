// A command that needs the person here: sent once, and when the engine says so (needs-person), asked of Taskbox,
// which asks for Touch ID or the password and sends it again with the yes.
import type { Ctx } from "./main.ts";
import { say } from "../copy/copy.ts";

export async function withPerson(c: Ctx, r: Record<string, unknown>, event: Record<string, unknown>, mac: string, also: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  if (r.ok || r.code !== "needs-person") return r;
  c.io.out(say("person.asking", { mac }));
  return c.io.call({ op: "ask-person", event, ...also });
}
