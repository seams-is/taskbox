// The one look taskbox prints in: styled lines, the same in a command's output and on the live screen.
// Colour, the terminal and NO_COLOR are decided here and nowhere else.
import type { Light } from "../peers.ts";

export type Tone = "ok" | "wait" | "bad" | "dim" | "bold" | "pick" | "";
export type Seg = [text: string, tone?: Tone];
export type Line = Seg[];

const SGR: Record<Exclude<Tone, "">, string> = { ok: "32", wait: "33", bad: "31", dim: "2", bold: "1", pick: "7" };
export const TONE: Record<Light, Tone> = { green: "ok", amber: "wait", red: "bad", grey: "dim" };

// NO_COLOR set to anything but "" turns colour off, as does TERM=dumb.
export const colours = (env: Record<string, string | undefined>) => !env.NO_COLOR && env.TERM !== "dumb";
// Colour for printed output: only to a terminal, and only when colours() allows it.
export const colourOn = (tty: boolean | undefined, env: Record<string, string | undefined>) => tty === true && colours(env);

// One line as text, cut to the width by characters and never wrapped. Styles go on after the cut, so a cut never splits one.
export function paint(line: Line, width: number, colour: boolean): string {
  let left = Math.max(0, width);
  let out = "";
  for (const [text, tone] of line) {
    if (left <= 0) break;
    const chars = [...text.replace(/[\x00-\x1f\x7f]/g, " ")];
    const cut = chars.length > left ? [...chars.slice(0, Math.max(0, left - 1)), "…"].join("") : chars.join("");
    left -= Math.min(chars.length, left);
    out += colour && tone ? `\x1b[${SGR[tone]}m${cut}\x1b[0m` : cut;
  }
  return out;
}

// One line as plain text, with no style.
export const plain = (line: Line) => line.map((s) => s[0]).join("");

// Prints lines one by one through say, coloured or not, never cut.
export const printer = (say: (l: string) => void, colour: boolean) => (...lines: Line[]) => lines.forEach((l) => say(paint(l, Infinity, colour).trimEnd()));

// A title line: bold, with dim text beside it.
export const title = (text: string, aside = ""): Line => [[text, "bold"], ...(aside ? ([["  "], [aside, "dim"]] as Line) : [])];

// A ● light and its state word in the light's colour, the word padded to w so columns line up.
export const light = (l: Light, word: string, w = 0): Line => [["● ", TONE[l]], [word.padEnd(w), TONE[l]]];

// A row's result: ✓ name, ✗ name: reason, ! name: reason, or ? name: reason; a fix goes indented under it.
const MARK = { ok: ["✓ ", "ok"], fail: ["✗ ", "bad"], warn: ["! ", "wait"], ask: ["? ", "wait"] } as const satisfies Record<string, Seg>;
export const result = (how: keyof typeof MARK, name: string, reason = "", fix = ""): Line[] => [
  [[...MARK[how]], [name, how === "ok" ? "" : "bold"], ...(reason ? ([[`: ${reason}`]] as Line) : [])],
  ...(fix ? [[[`  Fix: ${fix}`, "wait"]] as Line] : []),
];

// Key and value rows, the values lined up after the longest key.
export const pairs = (rows: readonly (readonly [string, string])[]): Line[] => {
  const w = Math.max(0, ...rows.map(([k]) => k.length)) + 2;
  return rows.map(([k, v]) => [[`${k}:`.padEnd(w + 1), "dim"], [v]]);
};

// Secondary text, dimmed.
export const dim = (text: string): Line => [[text, "dim"]];

// Work under way: "doing X…".
export const doing = (what: string): Line => [[`${what}…`, "dim"]];

// The one line at the end: green when all is well, red when not.
export const summary = (text: string, ok: boolean): Line => [[text, ok ? "ok" : "bad"]];

// Lines pushed in by n spaces.
export const indent = (lines: Line[], n = 2): Line[] => lines.map((l) => (l.length ? [[" ".repeat(n)], ...l] : l));
