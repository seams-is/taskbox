// The command registry: every file in src/cmd/ exports `commands`, a list of CommandSpec. cli.ts runs them, shell.ts lets the agent account run
// those marked shell, and elevate.ts re-runs those marked root through sudo. src/cmd/index.ts imports every file, so the compiled engine reads nothing from disk.
import { commandFiles } from "./cmd/index.ts";
import { type CommandSpec, GLOBAL_FLAGS, HELP_FLAGS, parse, type Parsed, VERSION_FLAGS } from "./command.ts";

import { cli } from "./copy/index.ts";
import { ACTION } from "./core/statement.ts";

export interface CommandFile {
  file: string;
  module: { commands?: unknown };
}
const WORD = /^[a-z][a-z0-9-]{0,30}$/;
const ALL_NAMES = new Set<string>([...Object.values(GLOBAL_FLAGS).flatMap((g) => [...g.names]), ...HELP_FLAGS, ...VERSION_FLAGS, "--answers"]);

// No path is a verb with words of its own that a longer path starts with: `release NAME` beside `release list` would read `list` as a name.
export function registryProblem(specs: readonly CommandSpec[]): string | undefined {
  const seen = new Set<string>();
  for (const s of specs) {
    const key = s.path.join(" ");
    if (!s.path.length || !s.path.every((w) => WORD.test(w))) return `a command's path isn't words: ${JSON.stringify(s.path)}`;
    if (seen.has(key)) return `two commands are taskbox ${key}`;
    seen.add(key);
    if (!s.run === !s.early) return `taskbox ${key} needs one of run and early`;
    for (const f of s.flags ?? []) if (!(f in GLOBAL_FLAGS)) return `taskbox ${key} names a global flag that isn't one: ${f}`;
    const own = new Set<string>();
    for (const o of s.options ?? []) {
      if (!/^--[a-z][a-z0-9-]*$/.test(o.name)) return `taskbox ${key}'s flag ${o.name} isn't a long flag`;
      if (ALL_NAMES.has(o.name)) return `taskbox ${key}'s flag ${o.name} is a global flag`;
      if (own.has(o.name)) return `taskbox ${key} has ${o.name} twice`;
      own.add(o.name);
    }
    if (s.args && (s.args.min < 0 || s.args.max < s.args.min)) return `taskbox ${key}'s words are out of order`;
    if (s.root && s.shell) return `taskbox ${key} can't be both root's and the agent shell's`;
    if (s.answer && !(s.flags ?? []).includes("json")) return `taskbox ${key} has an answer but no --json`;
    if ((s.flags ?? []).includes("signed")) {
      if (!s.shell || s.raw || s.early || s.first) return `taskbox ${key} takes --signed, so it must be the agent shell's, with no raw words, early or first`;
      if (!ACTION.test(s.path.join("."))) return `taskbox ${key} takes --signed, and a statement can't name ${s.path.join(".")}`;
      if ((s.options ?? []).some((o) => o.name === "--words")) return `taskbox ${key} takes --signed, so it can't have a flag named --words`;
    }
  }
  for (const s of specs) {
    if (!s.args?.max && !s.raw) continue;
    const longer = specs.find((t) => t !== s && t.path.length > s.path.length && s.path.every((w, i) => t.path[i] === w));
    if (longer) return `taskbox ${s.path.join(" ")} takes words, and taskbox ${longer.path.join(" ")} starts with it`;
  }
  return undefined;
}

export function loadRegistry(files: readonly CommandFile[] = commandFiles): CommandSpec[] {
  const specs: CommandSpec[] = [];
  for (const { file, module: m } of [...files].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))) {
    if (!Array.isArray(m.commands)) throw new Error(`src/cmd/${file} exports no commands`);
    specs.push(...(m.commands as CommandSpec[]));
  }
  const why = registryProblem(specs);
  if (why) throw new Error(`The command registry: ${why}`);
  return specs;
}

let cached: CommandSpec[] | undefined;
export function registry(): CommandSpec[] {
  cached ??= loadRegistry();
  return cached;
}

export const parseLine = (argv: readonly string[], specs: readonly CommandSpec[] = registry()): Parsed => parse(specs, argv);

export const shellCommands = (specs = registry()) => specs.filter((s) => s.shell);
export const pathOf = (s: CommandSpec) => s.path.join(" ");
export const firstWords = (specs: readonly CommandSpec[]) => [...new Set(specs.map((s) => s.path[0]!))];

export function commandList(specs: readonly CommandSpec[] = registry()): string {
  const shown = specs.filter((s) => !s.internal);
  return cli.commandList(firstWords(shown.filter((s) => !s.root)).join(", "), firstWords(shown.filter((s) => s.root)).join(", "));
}
