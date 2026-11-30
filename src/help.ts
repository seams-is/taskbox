// Help and the version, the same on the box and the controller. Both read the line here first,
// before renames, settings or the controller's forwarding: -h, --help and help ask for help,
// -V, -v, --version and version for the version.
import { type CommandSpec, closest, didYouMean, EVERY, EXIT, expand, GLOBAL_FLAGS, type GlobalFlag, HELP_FLAGS, usage, VERSION_FLAGS } from "./command.ts";
import { envelope } from "./envelope.ts";
import { EXAMPLES, FLAG_HELP, OPTION_HELP } from "./helptext.ts";

export type Front = { kind: "help"; words: string[]; json: boolean } | { kind: "version"; json: boolean };

// What the line asks for before anything else is read, or undefined for a command to run.
export function front(argv: readonly string[]): Front | undefined {
  const all = expand(argv);
  const cut = all.indexOf("--");
  const before = cut < 0 ? all : all.slice(0, cut);
  const json = before.includes("--json");
  const lead = (ws: string[]) => {
    const i = ws.findIndex((w) => w.startsWith("-"));
    return i < 0 ? ws : ws.slice(0, i);
  };
  if (before[0] === "help") return { kind: "help", words: lead(before.slice(1)), json };
  if (before.some((w) => HELP_FLAGS.includes(w))) return { kind: "help", words: lead(before), json };
  if ((before[0] === "version" && before.slice(1).every((w) => w.startsWith("-"))) || before.some((w) => VERSION_FLAGS.includes(w))) return { kind: "version", json };
  return undefined;
}

// A bare taskbox, or one with only flags, is taskbox status.
export const withStatus = (argv: readonly string[]): string[] => (!argv.length || argv[0]!.startsWith("-") ? ["status", ...argv] : [...argv]);

// The version line: taskbox v3.0.0, from the install record's tag.
export const TAG = /^v\d{1,4}\.\d{1,4}\.\d{1,4}(-rc\.\d{1,4})?$/;
export const versionLine = (tag: unknown): string => (typeof tag === "string" && TAG.test(tag) ? `taskbox ${tag}` : "taskbox (version not known)");

export type Where = "box" | "controller";
export interface HelpSet {
  where: Where;
  groups: { title: string; specs: CommandSpec[] }[];
  all: CommandSpec[]; // every command help may show, internal ones included
}

const firstSentence = (s: string) => {
  const m = /^.*?\.(?= |$)/.exec(s);
  return m ? m[0] : s;
};

function table(rows: [string, string][], indent = "  "): string[] {
  const w = Math.max(0, ...rows.map(([a]) => a.length)) + 2;
  return rows.map(([a, b]) => `${indent}${a.padEnd(w)}${b}`.trimEnd());
}

const EXIT_LINES: [string, string][] = [
  [String(EXIT.ok), "It worked."],
  [String(EXIT.failed), "It failed. taskbox check also exits 1 when a check fails."],
  [String(EXIT.usage), "The command line was wrong."],
  [String(EXIT.timeout), "It ran out of time."],
  [String(EXIT.denied), "It was denied."],
  [String(EXIT.interrupted), "It was stopped with Ctrl-C."],
];

const flagName = (f: GlobalFlag) => {
  const g = GLOBAL_FLAGS[f];
  return `${g.names.join(", ")}${"value" in g ? ` ${g.value}` : ""}`;
};
const boxHelp = (where: Where) => (where === "controller" ? "The paired box it runs on, or all for a read. Your default box when left out." : FLAG_HELP.box);
const COMMON: [string, string][] = [
  ["-h, --help", "Shows help for taskbox or a command."],
  ["-V, --version", "Shows taskbox's version."],
  [flagName("quiet"), FLAG_HELP.quiet],
  [flagName("noInput"), FLAG_HELP.noInput],
];

// taskbox help: every command a person may type, by group, one a line, with what it does.
function top(set: HelpSet): string[] {
  const rows = set.groups.map((g) => ({ title: g.title, rows: [...g.specs].sort((a, b) => (a.path.join(" ") < b.path.join(" ") ? -1 : 1)).map((s) => [s.path.join(" "), firstSentence(s.summary)] as [string, string]) }));
  const w = Math.max(...rows.flatMap((g) => g.rows.map(([a]) => a.length)));
  const lines = [
    set.where === "box" ? "taskbox: the commands at this box." : "taskbox: the commands on this controller.",
    "Usage: taskbox [COMMAND] [OPTIONS]",
    set.where === "box" ? "A bare taskbox shows the box's status, as taskbox status does." : "A bare taskbox shows the status of your boxes.",
  ];
  for (const g of rows) if (g.rows.length) lines.push("", `${g.title}:`, ...table(g.rows.map(([a, b]) => [a.padEnd(w), b])));
  lines.push("", "Options for every command:", ...table([...COMMON, [flagName("box"), boxHelp(set.where)]]));
  lines.push("", "Exit codes:", ...table(EXIT_LINES));
  lines.push("", "Type taskbox help COMMAND for its options and examples.");
  return lines;
}

// taskbox help job: one noun's commands.
function noun(set: HelpSet, word: string): string[] {
  const specs = set.all.filter((s) => s.path[0] === word && !s.internal).sort((a, b) => (a.path.join(" ") < b.path.join(" ") ? -1 : 1));
  return [`taskbox ${word}: its commands.`, "", ...table(specs.map((s) => [s.path.join(" "), firstSentence(s.summary)])), "", "Type taskbox help COMMAND for its options and examples."];
}

// The options a command takes, each with its names, value and one line.
export function optionRows(s: CommandSpec, where: Where): [string, string][] {
  const key = s.path.join(" ");
  const flags = (s.flags ?? []).filter((f) => f !== "signed" && !EVERY.includes(f));
  return [
    ...flags.map((f) => [flagName(f), FLAG_HELP[f]] as [string, string]),
    ...(s.options ?? []).map((o) => [`${o.name}${o.value ? ` ${o.value}` : ""}`, OPTION_HELP[`${key}|${o.name}`] ?? ""] as [string, string]),
    [flagName("box"), boxHelp(where)],
    [flagName("quiet"), FLAG_HELP.quiet],
    [flagName("noInput"), FLAG_HELP.noInput],
    ["-h, --help", "Shows this help."],
  ];
}

// taskbox status --help: what it does, how to type it, its options and examples.
export function commandHelp(s: CommandSpec, where: Where): string[] {
  const examples = EXAMPLES[s.path.join(" ")] ?? [`taskbox ${s.path.join(" ")}`];
  return [`taskbox ${s.path.join(" ")}: ${s.summary}`, "", usage(s), "", "Options:", ...table(optionRows(s, where)), "", "Examples:", ...examples.map((e) => `  ${e}`)];
}

export interface HelpOut {
  exit: number;
  lines: string[]; // stdout on success, stderr on an error
  json: string; // the same as one envelope
}

// Help for the words after help, or before --help.
export function helpFor(set: HelpSet, words: readonly string[], now: number): HelpOut {
  let spec: CommandSpec | undefined;
  for (const s of set.all) if (s.path.every((w, i) => words[i] === w) && (!spec || s.path.length > spec.path.length)) spec = s;
  const ok = (command: string, lines: string[], result: Record<string, unknown>): HelpOut => ({ exit: EXIT.ok, lines, json: JSON.stringify(envelope({ command, box: null, at: now, exit: EXIT.ok, lines, result })) });
  if (!words.length) {
    const shown = set.groups.flatMap((g) => g.specs);
    return ok("help", top(set), { commands: shown.map((s) => ({ command: s.path.join(" "), summary: s.summary, usage: usage(s) })) });
  }
  if (spec) return ok("help", commandHelp(spec, set.where), { command: spec.path.join(" "), summary: spec.summary, usage: usage(spec), options: optionRows(spec, set.where).map(([names, help]) => ({ names, help })), examples: EXAMPLES[spec.path.join(" ")] ?? [] });
  const first = words[0]!;
  if (set.all.some((s) => s.path.length > 1 && s.path[0] === first && !s.internal)) return ok("help", noun(set, first), { command: first, commands: set.all.filter((s) => s.path[0] === first && !s.internal).map((s) => s.path.join(" ")) });
  const clean = first.replace(/[^\x20-\x7e]/g, "").slice(0, 40);
  const line = `No command ${clean}.`;
  const near = closest(first, [...new Set(set.all.filter((s) => !s.internal).map((s) => s.path[0]!))]);
  const hint = didYouMean(near && `taskbox help ${near}`);
  const lines = [line, hint];
  return { exit: EXIT.usage, lines, json: JSON.stringify(envelope({ command: "help", box: null, at: now, exit: EXIT.usage, lines, error: { code: "usage", message: line, fix: near ? `taskbox help ${near}` : "taskbox help", who: null } })) };
}

// The version, as a line or one envelope.
export function versionOut(tag: unknown, json: boolean, now: number): string {
  const line = versionLine(tag);
  return json ? JSON.stringify(envelope({ command: "version", box: null, at: now, exit: EXIT.ok, lines: [line], result: { version: typeof tag === "string" && TAG.test(tag) ? tag : null } })) : line;
}

// The second line of a usage error: a hint, or the usage line.
export const hintOf = (p: { usage?: string; hint?: string }) => p.hint ?? p.usage ?? "Type taskbox help for the commands.";

// What -w draws: the screen cleared and drawn again at a terminal; plain snapshots anywhere else.
export function redraws(o: { tty: boolean | undefined; term: string | undefined }): boolean {
  return o.tty === true && o.term !== "dumb" && o.term !== undefined && o.term !== "";
}
export function screenDraw(o: { tty: boolean | undefined; term: string | undefined; write: (s: string) => void }): (lines: string[]) => void {
  let first = true;
  return redraws(o)
    ? (lines) => o.write(`\x1b[H\x1b[2J${lines.join("\n")}\n`)
    : (lines) => {
        o.write(`${first ? "" : "\n"}${lines.join("\n")}\n`);
        first = false;
      };
}

// The footer lines dropped for -q, and a read's "Did: Nothing changed." in text: each line through
// out, the footer's blank line held until the next shows it isn't the footer's.
export function footerFilter(out: (l: string) => void, o: { quiet: boolean }): (l: string) => void {
  let held = false;
  return (l) => {
    // The watch screen's own first line, "Now: ... Next: ...", isn't the footer.
    const footer = /^(Now|Did|Next): /.test(l) && !/^Now: .*\. Next: /.test(l);
    if (l === "" && !held) {
      held = true;
      return;
    }
    const drop = (footer && o.quiet) || l === "Did: Nothing changed.";
    if (held && !(o.quiet && footer)) out("");
    held = false;
    if (!drop) out(l);
  };
}

// -w's draw for a box command: the screen cleared at a terminal that takes it, plain snapshots one
// after another through say anywhere else, so a pipe or a log gets no escapes.
export function drawFor(c: { deps: { redraws?(): boolean }; say(l: string): void }): (lines: string[]) => void {
  if (c.deps.redraws?.()) return (lines) => void process.stdout.write(`\x1b[H\x1b[2J${lines.join("\n")}\n`);
  let first = true;
  return (lines) => {
    if (!first) c.say("");
    first = false;
    for (const l of lines) c.say(l);
  };
}

// A finished command's text: all on stdout when it worked; after a failure its footer, from the
// blank line before Now, goes to stderr.
export function emit(lines: readonly string[], exit: number, out: (l: string) => void, err: (l: string) => void): void {
  let at = lines.length;
  if (exit !== 0) {
    const now = lines.findLastIndex((l) => l.startsWith("Now: "));
    if (now >= 0) at = now > 0 && lines[now - 1] === "" ? now - 1 : now;
  }
  lines.forEach((l, i) => (i < at ? out : err)(l));
}
