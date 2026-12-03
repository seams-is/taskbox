// Small helpers the files in src/cmd/ share. Nothing here loads the box: see command.ts.
import { type BoxCtx, type ErrorBody, EXIT, type Outcome } from "./command.ts";
import { cli, common } from "./copy/index.ts";
import type { OpsDeps } from "./ops.ts";

export async function captured(c: BoxCtx, f: (ops: OpsDeps) => Promise<number>): Promise<{ lines: string[]; exit: number }> {
  const lines: string[] = [];
  const exit = await f({ ...c.ops, say: (l) => lines.push(l) });
  return { lines, exit };
}

// Anything but exactly one JSON line, a stray text line among them, is unreadable.
export function oneJsonLine(lines: readonly string[]): Record<string, unknown> | undefined {
  const line = lines.filter((l) => l.trim() !== "");
  try {
    const v = line.length === 1 ? (JSON.parse(line[0]!) as unknown) : undefined;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {}
  return undefined;
}
export const UNREADABLE = { answers: 3, kind: "error", error: "unreadable" };

export async function v3Answer(c: BoxCtx, f: (ops: OpsDeps) => Promise<number>): Promise<{ v3: Record<string, unknown>; exit: number }> {
  const r = await captured(c, f);
  const v = oneJsonLine(r.lines);
  return v ? { v3: v, exit: r.exit } : { v3: UNREADABLE, exit: 1 };
}

export const err = (code: ErrorBody["code"], message: string, who: ErrorBody["who"] = null): ErrorBody => ({ code, message, fix: null, who });

export async function typedYes(c: Pick<BoxCtx, "flags" | "deps" | "ask" | "say">, what: string, prompt: string): Promise<Outcome | undefined> {
  if (c.flags.yes !== undefined) return undefined;
  if (c.deps.terminal?.() === false) {
    const line = cli.typedYesNoTerminal(what);
    c.say(line);
    return { exit: EXIT.usage, error: err("usage", line, "at-the-box") };
  }
  if ((await c.ask(`${prompt ? `${prompt} ` : ""}${cli.typeYesToGoOn}`)).trim().toLowerCase() === "yes") return undefined;
  c.say(common.nothingChanged);
  return { exit: EXIT.failed, did: common.nothingChanged };
}

export async function settingsOf(c: BoxCtx, withBox = true) {
  const { loadConfig } = await import("./config.ts");
  try {
    return withBox ? loadConfig(c.p.app, c.p.boxSettings) : loadConfig(c.p.app);
  } catch {
    return undefined;
  }
}

export async function overSsh(c: BoxCtx): Promise<boolean> {
  if (c.env.SSH_CONNECTION || c.env.SSH_CLIENT) return true;
  const { cameOverSsh } = await import("./ops.ts");
  return cameOverSsh(c.ops.sys);
}
