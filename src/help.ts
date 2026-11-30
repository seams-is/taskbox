// Help and the version, one path for the box and the controller. Both read the line here first,
// before renames, settings or the controller's forwarding: -h, --help and help ask for help,
// -V, -v, --version and version for the version.
import { type CommandSpec, closest, didYouMean, EVERY, EXIT, expand, GLOBAL_FLAGS, type GlobalFlag, HELP_FLAGS, usage, VERSION_FLAGS } from "./command.ts";
import { envelope } from "./envelope.ts";
import { EXAMPLES, FLAG_HELP, OPTION_HELP } from "./helptext.ts";

export type Front = { kind: "help"; words: string[]; json: boolean } | { kind: "version"; json: boolean };
export type Where = "box" | "controller";
export interface HelpSet {
  where: Where;
  groups: { title: string; specs: CommandSpec[] }[];
  all: CommandSpec[]; // every command help may show, internal ones included
}
type Row = [string, string];

// What the line asks for before anything else is read, or undefined for a command to run.
export function front(argv: readonly string[]): Front | undefined {
  const all = expand(argv);
  const before = all.includes("--") ? all.slice(0, all.indexOf("--")) : all;
  const json = before.includes("--json");
  const lead = (ws: string[]) => (ws.some((w) => w.startsWith("-")) ? ws.slice(0, ws.findIndex((w) => w.startsWith("-"))) : ws);
  if (before[0] === "help") return { kind: "help", words: lead(before.slice(1)), json };
  if (before.some((w) => HELP_FLAGS.includes(w))) return { kind: "help", words: lead(before), json };
  if ((before[0] === "version" && before.slice(1).every((w) => w.startsWith("-"))) || before.some((w) => VERSION_FLAGS.includes(w))) return { kind: "version", json };
  return undefined;
}

// A bare taskbox, or one with only flags, is taskbox status.
export const withStatus = (argv: readonly string[]): string[] => (!argv.length || argv[0]!.startsWith("-") ? ["status", ...argv] : [...argv]);

// The second line of a usage error: a hint, or the usage line.
export const hintOf = (p: { usage?: string; hint?: string }) => p.hint ?? p.usage ?? "Type taskbox help for the commands.";

const byPath = (a: CommandSpec, b: CommandSpec) => (a.path.join(" ") < b.path.join(" ") ? -1 : 1);
const firstSentence = (s: string) => /^.*?\.(?= |$)/.exec(s)?.[0] ?? s;
const table = (rows: Row[], w = Math.max(0, ...rows.map(([a]) => a.length)) + 2) => rows.map(([a, b]) => `  ${a.padEnd(w)}${b}`.trimEnd());
const flagName = (f: GlobalFlag) => {
  const g = GLOBAL_FLAGS[f];
  return `${g.names.join(", ")}${"value" in g ? ` ${g.value}` : ""}`;
};
const everyFlag = (where: Where): Row[] => [
  [flagName("box"), where === "controller" ? "The paired box it runs on, or all for a read. Your default box when left out." : FLAG_HELP.box],
  [flagName("quiet"), FLAG_HELP.quiet],
  [flagName("noInput"), FLAG_HELP.noInput],
];
const EXIT_ROWS: Row[] = [
  [String(EXIT.ok), "It worked."],
  [String(EXIT.failed), "It failed. taskbox check also exits 1 when a check fails."],
  [String(EXIT.usage), "The command line was wrong."],
  [String(EXIT.timeout), "It ran out of time."],
  [String(EXIT.denied), "It was denied."],
  [String(EXIT.interrupted), "It was stopped with Ctrl-C."],
];
const MORE = "Type taskbox help COMMAND for its options and examples.";

// taskbox help: every command a person may type, by group, one a line, sorted, with what it does.
function top(set: HelpSet): string[] {
  const w = Math.max(...set.groups.flatMap((g) => g.specs.map((s) => s.path.join(" ").length))) + 2;
  const lines = [`taskbox: the commands ${set.where === "box" ? "at this box" : "on this controller"}.`, "Usage: taskbox [COMMAND] [OPTIONS]", set.where === "box" ? "A bare taskbox shows the box's status, as taskbox status does." : "A bare taskbox shows the status of your boxes."];
  for (const g of set.groups) if (g.specs.length) lines.push("", `${g.title}:`, ...table([...g.specs].sort(byPath).map((s) => [s.path.join(" "), firstSentence(s.summary)]), w));
  const options: Row[] = [["-h, --help", "Shows help for taskbox or a command."], ["-V, --version", "Shows taskbox's version."], ...everyFlag(set.where)];
  return [...lines, "", "Options for every command:", ...table(options), "", "Exit codes:", ...table(EXIT_ROWS), "", MORE];
}

// The options a command takes, each with its names, value and one line.
export function optionRows(s: CommandSpec, where: Where): Row[] {
  const flags = (s.flags ?? []).filter((f) => f !== "signed" && !EVERY.includes(f));
  return [...flags.map((f): Row => [flagName(f), FLAG_HELP[f]]), ...(s.options ?? []).map((o): Row => [`${o.name}${o.value ? ` ${o.value}` : ""}`, OPTION_HELP[`${s.path.join(" ")}|${o.name}`] ?? ""]), ...everyFlag(where), ["-h, --help", "Shows this help."]];
}

// A command's examples: its own, or taskbox and its path; one alone is shown with --json too.
export function examplesOf(s: CommandSpec): string[] {
  const own = EXAMPLES[s.path.join(" ")] ?? [`taskbox ${s.path.join(" ")}`];
  return own.length === 1 && (s.flags ?? []).includes("json") ? [own[0]!, `${own[0]} --json`] : own;
}

// taskbox status --help: what it does, how to type it, its options and examples.
export const commandHelp = (s: CommandSpec, where: Where): string[] => [`taskbox ${s.path.join(" ")}: ${s.summary}`, "", usage(s), "", "Options:", ...table(optionRows(s, where)), "", "Examples:", ...examplesOf(s).map((e) => `  ${e}`)];

// Help for the words after help, or before --help: its lines, exit, and the same as one envelope.
export function helpFor(set: HelpSet, words: readonly string[], now: number): { exit: number; lines: string[]; json: string } {
  const out = (lines: string[], result: Record<string, unknown> | null, error: { message: string; fix: string } | null = null) => {
    const exit = error ? EXIT.usage : EXIT.ok;
    return { exit, lines, json: JSON.stringify(envelope({ command: "help", box: null, at: now, exit, lines, result, error: error && { code: "usage", ...error, who: null } })) };
  };
  const spec = set.all.filter((s) => s.path.every((w, i) => words[i] === w)).sort((a, b) => b.path.length - a.path.length)[0];
  if (!words.length) return out(top(set), { commands: set.groups.flatMap((g) => g.specs).map((s) => ({ command: s.path.join(" "), summary: s.summary, usage: usage(s) })) });
  if (spec) return out(commandHelp(spec, set.where), { command: spec.path.join(" "), summary: spec.summary, usage: usage(spec), options: optionRows(spec, set.where).map(([names, help]) => ({ names, help })), examples: examplesOf(spec) });
  const shown = set.all.filter((s) => !s.internal);
  const nouns = shown.filter((s) => s.path.length > 1 && s.path[0] === words[0]).sort(byPath);
  if (nouns.length) return out([`taskbox ${words[0]}: its commands.`, "", ...table(nouns.map((s) => [s.path.join(" "), firstSentence(s.summary)])), "", MORE], { command: words[0], commands: nouns.map((s) => s.path.join(" ")) });
  const near = closest(words[0]!, [...new Set(shown.map((s) => s.path[0]!))]);
  const line = `No command ${words[0]!.replace(/[^\x20-\x7e]/g, "").slice(0, 40)}.`;
  return out([line, didYouMean(near && `taskbox help ${near}`)], null, { message: line, fix: near ? `taskbox help ${near}` : "taskbox help" });
}

// Help or the version, when the line asks for one: printed, and its exit. Undefined for a command.
// tag: this install's release, such as v3.0.0, from its install record.
export function answerFront(argv: readonly string[], set: () => HelpSet, tag: () => unknown, now: number, out: (l: string) => void, err: (l: string) => void): number | undefined {
  const asked = front(argv);
  if (asked?.kind === "version") {
    const t = tag();
    const known = typeof t === "string" && /^v\d{1,4}\.\d{1,4}\.\d{1,4}(-rc\.\d{1,4})?$/.test(t) ? t : null;
    const line = known ? `taskbox ${known}` : "taskbox (version not known)";
    out(asked.json ? JSON.stringify(envelope({ command: "version", box: null, at: now, exit: EXIT.ok, lines: [line], result: { version: known } })) : line);
    return EXIT.ok;
  }
  if (!asked) return undefined;
  const h = helpFor(set(), asked.words, now);
  if (asked.json) out(h.json);
  else for (const l of h.lines) (h.exit ? err : out)(l);
  return h.exit;
}

// What -w draws: the screen cleared and drawn again when stdout is a terminal and TERM isn't dumb;
// plain snapshots one after another anywhere else, so a pipe or a log gets no escapes.
export const redraws = (tty: boolean | undefined, term: string | undefined) => tty === true && !!term && term !== "dumb";
export function screenDraw(redraw: boolean, say: (l: string) => void, write: (s: string) => void = (s) => void process.stdout.write(s)): (lines: string[]) => void {
  let first = true;
  return (lines) => {
    if (redraw) return write(`\x1b[H\x1b[2J${lines.join("\n")}\n`);
    if (!first) say("");
    first = false;
    for (const l of lines) say(l);
  };
}

// The footer lines dropped for -q, and a read's "Did: Nothing changed." in text: each line through
// out, the footer's blank line held until the next shows it isn't the footer's. The watch screen's
// own first line, "Now: ... Next: ...", isn't the footer.
export function footerFilter(out: (l: string) => void, o: { quiet: boolean }): (l: string) => void {
  let held = false;
  return (l) => {
    if (l === "" && !held) return void (held = true);
    const footer = /^(Now|Did|Next): /.test(l) && !/^Now: .*\. Next: /.test(l);
    if (held && !(o.quiet && footer)) out("");
    held = false;
    if (!((footer && o.quiet) || l === "Did: Nothing changed.")) out(l);
  };
}

// A finished command's text: all on stdout when it worked; after a failure its footer, from the
// blank line before Now, goes to stderr.
export function emit(lines: readonly string[], exit: number, out: (l: string) => void, err: (l: string) => void): void {
  const now = exit ? lines.findLastIndex((l) => l.startsWith("Now: ")) : -1;
  const at = now < 0 ? lines.length : now > 0 && lines[now - 1] === "" ? now - 1 : now;
  lines.forEach((l, i) => (i < at ? out : err)(l));
}
