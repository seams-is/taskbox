// Help and the version for the box and the controller, read first, before renames, settings or forwarding.
import { type CommandSpec, closest, didYouMean, EVERY, EXIT, expand, GLOBAL_FLAGS, type GlobalFlag, HELP_FLAGS, usage, VERSION_FLAGS } from "./command.ts";
import { envelope } from "./envelope.ts";
import { EXAMPLES, FLAG_HELP, OPTION_HELP } from "./helptext.ts";
import { availability, cli, common, controller, setup, update } from "./copy/index.ts";

export type Front = { kind: "help"; words: string[]; json: boolean } | { kind: "version"; json: boolean };
export type Where = "box" | "controller";
export interface HelpSet {
  where: Where;
  groups: { title: string; specs: CommandSpec[] }[];
  all: CommandSpec[];
}
type Row = [string, string];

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

export const withStatus = (argv: readonly string[]): string[] => (!argv.length || argv[0]!.startsWith("-") ? ["status", ...argv] : [...argv]);

export const hintOf = (p: { usage?: string; hint?: string }) => p.hint ?? p.usage ?? cli.typeHelpForCommands;

const byPath = (a: CommandSpec, b: CommandSpec) => (a.path.join(" ") < b.path.join(" ") ? -1 : 1);
const firstSentence = (s: string) => /^.*?\.(?= |$)/.exec(s)?.[0] ?? s;
const table = (rows: Row[], w = Math.max(0, ...rows.map(([a]) => a.length)) + 2) => rows.map(([a, b]) => `  ${a.padEnd(w)}${b}`.trimEnd());
const flagName = (f: GlobalFlag) => {
  const g = GLOBAL_FLAGS[f];
  return `${g.names.join(", ")}${"value" in g ? ` ${g.value}` : ""}`;
};
const everyFlag = (where: Where): Row[] => [
  [flagName("box"), where === "controller" ? cli.flagBoxController : FLAG_HELP.box],
  [flagName("quiet"), FLAG_HELP.quiet],
  [flagName("noInput"), FLAG_HELP.noInput],
];
const EXIT_ROWS: Row[] = [
  [String(EXIT.ok), cli.exitOk],
  [String(EXIT.failed), cli.exitFailed],
  [String(EXIT.usage), cli.exitUsage],
  [String(EXIT.timeout), cli.exitTimeout],
  [String(EXIT.denied), cli.exitDenied],
  [String(EXIT.interrupted), cli.exitInterrupted],
];
const MORE = cli.typeHelpCommand;

function top(set: HelpSet): string[] {
  const w = Math.max(...set.groups.flatMap((g) => g.specs.map((s) => s.path.join(" ").length))) + 2;
  const lines = [cli.helpHead(set.where === "box" ? cli.atThisBox : cli.onThisController), cli.helpUsage, set.where === "box" ? cli.bareBox : cli.bareController];
  for (const g of set.groups) if (g.specs.length) lines.push("", `${g.title}:`, ...table([...g.specs].sort(byPath).map((s) => [s.path.join(" "), firstSentence(s.summary)]), w));
  const options: Row[] = [["-h, --help", cli.helpFlagTop], ["-V, --version", cli.versionFlag], ...everyFlag(set.where)];
  return [...lines, "", cli.optionsForEvery, ...table(options), "", cli.exitCodes, ...table(EXIT_ROWS), "", MORE];
}

export function optionRows(s: CommandSpec, where: Where): Row[] {
  const flags = (s.flags ?? []).filter((f) => f !== "signed" && !EVERY.includes(f));
  return [...flags.map((f): Row => [flagName(f), FLAG_HELP[f]]), ...(s.options ?? []).map((o): Row => [`${o.name}${o.value ? ` ${o.value}` : ""}`, OPTION_HELP[`${s.path.join(" ")}|${o.name}`] ?? ""]), ...everyFlag(where), ["-h, --help", cli.helpFlagThis]];
}

export function examplesOf(s: CommandSpec): string[] {
  const own = EXAMPLES[s.path.join(" ")] ?? [`taskbox ${s.path.join(" ")}`];
  return own.length === 1 && (s.flags ?? []).includes("json") ? [own[0]!, `${own[0]} --json`] : [...own];
}

export const commandHelp = (s: CommandSpec, where: Where): string[] => [cli.commandHead(s.path.join(" "), s.summary), "", usage(s), "", cli.optionsHead, ...table(optionRows(s, where)), "", cli.examplesHead, ...examplesOf(s).map((e) => `  ${e}`)];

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
  if (nouns.length) return out([cli.nounHead(words[0]!), "", ...table(nouns.map((s) => [s.path.join(" "), firstSentence(s.summary)])), "", MORE], { command: words[0], commands: nouns.map((s) => s.path.join(" ")) });
  const near = closest(words[0]!, [...new Set(shown.map((s) => s.path[0]!))]);
  const line = cli.noCommand(words[0]!.replace(/[^\x20-\x7e]/g, "").slice(0, 40));
  return out([line, didYouMean(near && `taskbox help ${near}`)], null, { message: line, fix: near ? `taskbox help ${near}` : cli.helpCommandItself });
}

export function answerFront(argv: readonly string[], set: () => HelpSet, tag: () => unknown, now: number, out: (l: string) => void, err: (l: string) => void): number | undefined {
  const asked = front(argv);
  if (asked?.kind === "version") {
    const t = tag();
    const known = typeof t === "string" && /^v\d{1,4}\.\d{1,4}\.\d{1,4}(-rc\.\d{1,4})?$/.test(t) ? t : null;
    const line = known ? cli.versionLine(known) : cli.versionNotKnown;
    out(asked.json ? JSON.stringify(envelope({ command: "version", box: null, at: now, exit: EXIT.ok, lines: [line], result: { version: known } })) : line);
    return EXIT.ok;
  }
  if (!asked) return undefined;
  const h = helpFor(set(), asked.words, now);
  if (asked.json) out(h.json);
  else for (const l of h.lines) (h.exit ? err : out)(l);
  return h.exit;
}

// -w clears and redraws only at a terminal with TERM not dumb; elsewhere plain snapshots, so a pipe or a log gets no escapes.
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

// Every command's lines end with a Now / Did / Next record. --json keeps all three; text shows none of the labels.
// Text drops Now and a generic line, and prints a specific Did or Next as a plain line: Did only when the command printed nothing of its own.
// A blank line is held until a line shows. The watch screen's own first line, "Now: ... Next: ...", is the screen's, so it stays.
const forJsonOnly = new Set<string>();
// A next step --json keeps and text leaves out: the state's own next after another command, or a step the command already printed.
export const jsonOnly = (next: string) => (forJsonOnly.add(next), next);
// Lines that say nothing a person can act on.
const GENERIC = new Set<string>([common.nothingToDo, common.nothingChanged, availability.nextAfterResume, availability.nextAfterStart, controller.nothingToDo, controller.updateNothingToDo, controller.trialsNothingToDo, setup.installNextNothing, update.nextNothing, setup.statusNextCheck, controller.typeCheckNext, controller.checkNextFix, controller.boxAddFixFirstFail]);
const NOTHING_FIRST = /^Nothing to do[.:] +/;
const BARE = /^taskbox [\w@./ -]+$/;
export function plainNext(next: string): string {
  const t = next.trim();
  if (!t || GENERIC.has(t) || forJsonOnly.has(t)) return "";
  // A bare command is one to type.
  if (BARE.test(t)) return cli.typeCommand(t);
  if (!NOTHING_FIRST.test(t)) return t;
  const rest = t.replace(NOTHING_FIRST, "");
  return /^[a-z]/.test(rest) && !rest.startsWith("taskbox") ? `${rest[0]!.toUpperCase()}${rest.slice(1)}` : rest;
}
const plainDid = (did: string) => (/^Nothing\b/.test(did.trim()) ? "" : did.trim());
export interface TextOptions {
  quiet: boolean;
  drop?: (line: string) => boolean;
}
// One state for stdout and stderr, since a failure's record goes to stderr after its lines on stdout.
export function textSinks(out: (l: string) => void, err: (l: string) => void, o: TextOptions): { out: (l: string) => void; err: (l: string) => void } {
  let held = false;
  let printed = false;
  const sink = (to: (l: string) => void) => (l: string) => {
    if (l === "" && !held) return void (held = true);
    if (o.drop?.(l)) return;
    const screen = l.startsWith(common.nowLabel) && l.includes(`. ${common.nextLabel}`, common.nowLabel.length);
    let line: string = l;
    if (!screen && l.startsWith(common.nowLabel)) return;
    if (l.startsWith(common.didLabel)) line = printed || o.quiet ? "" : plainDid(l.slice(common.didLabel.length));
    else if (!screen && l.startsWith(common.nextLabel)) line = o.quiet ? "" : plainNext(l.slice(common.nextLabel.length));
    if (!line) return;
    if (held && printed) to("");
    held = false;
    printed = true;
    to(line);
  };
  return { out: sink(out), err: sink(err) };
}
export const footerFilter = (out: (l: string) => void, o: TextOptions) => textSinks(out, out, o).out;

export function emit(lines: readonly string[], exit: number, out: (l: string) => void, err: (l: string) => void): void {
  const now = exit ? lines.findLastIndex((l) => l.startsWith(common.nowLabel)) : -1;
  const at = now < 0 ? lines.length : now > 0 && lines[now - 1] === "" ? now - 1 : now;
  lines.forEach((l, i) => (i < at ? out : err)(l));
}
