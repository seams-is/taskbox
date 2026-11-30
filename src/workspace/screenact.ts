// What an agent asks of its workspace's screen: one act, parsed from words, as the controller sends
// it over Screen Sharing (controller/vnc.ts). Pure, so the box's command table and the controller
// read the same rules. Keys are X keysyms, as the screen sharing protocol (RFC 6143) takes them.

export const COORD_MAX = 16_384;
export const TEXT_MAX = 500;
export const SCROLL_MAX = 100;
export type ScreenAct =
  | { do: "shot" }
  | { do: "move"; x: number; y: number }
  | { do: "click"; x: number; y: number; button: "left" | "right"; count: 1 | 2 }
  | { do: "type"; text: string }
  | { do: "key"; combo: string }
  | { do: "scroll"; dir: "up" | "down" | "left" | "right"; n: number };
export const USAGE = "shot; move X Y; click X Y; rclick X Y; dclick X Y; type TEXT; key COMBO (such as cmd+s or return); scroll up, down, left or right [N]";

const intWord = (w: string | undefined, lo: number, hi: number): number | undefined => (w !== undefined && /^(0|[1-9]\d{0,5})$/.test(w) && Number(w) >= lo && Number(w) <= hi ? Number(w) : undefined);
// Text to type: printable ASCII, tabs and new lines.
export const TEXT_RE = /^[\x20-\x7e\t\n]{1,500}$/;

// The words after the workspace's id, as one act, or why not.
export function parseAct(ws: readonly string[]): ScreenAct | { why: string } {
  const [verb, a, b, ...more] = ws;
  const no = { why: `The screen takes: ${USAGE}.` };
  if (more.length) return no;
  switch (verb) {
    case "shot":
      return a === undefined ? { do: "shot" } : no;
    case "move":
    case "click":
    case "rclick":
    case "dclick": {
      const x = intWord(a, 0, COORD_MAX);
      const y = intWord(b, 0, COORD_MAX);
      if (x === undefined || y === undefined) return { why: `${verb} takes X and Y, whole numbers from 0, in the frame's pixels.` };
      if (verb === "move") return { do: "move", x, y };
      return { do: "click", x, y, button: verb === "rclick" ? "right" : "left", count: verb === "dclick" ? 2 : 1 };
    }
    case "type":
      return a !== undefined && b === undefined && TEXT_RE.test(a) ? { do: "type", text: a } : { why: `type takes one TEXT: printable characters, tabs and new lines, at most ${TEXT_MAX}.` };
    case "key":
      return a !== undefined && b === undefined && keysOf(a) ? { do: "key", combo: a } : { why: "key takes one COMBO: a key such as return, tab, escape, left, f5 or a, with cmd+, shift+, alt+ or ctrl+ before it." };
    case "scroll": {
      const n = b === undefined ? 3 : intWord(b, 1, SCROLL_MAX);
      if (n === undefined || (a !== "up" && a !== "down" && a !== "left" && a !== "right")) return { why: `scroll takes up, down, left or right, and how many lines, 1 to ${SCROLL_MAX} (3 when left out).` };
      return { do: "scroll", dir: a, n };
    }
    default:
      return no;
  }
}

export function actWords(a: ScreenAct): string {
  switch (a.do) {
    case "shot":
      return "a frame";
    case "move":
      return `moved to ${a.x},${a.y}`;
    case "click":
      return `${a.count === 2 ? "double " : ""}${a.button} click at ${a.x},${a.y}`;
    case "type":
      return `typed ${a.text.length} characters`;
    case "key":
      return `pressed ${a.combo}`;
    case "scroll":
      return `scrolled ${a.dir} ${a.n}`;
  }
}

// Modifiers: Command is Meta, Option is Alt, as macOS's Screen Sharing maps them.
export const MOD: Record<string, number> = { shift: 0xffe1, ctrl: 0xffe3, alt: 0xffe9, cmd: 0xffe7 };
const NAMED: Record<string, number> = { return: 0xff0d, enter: 0xff0d, tab: 0xff09, space: 0x20, delete: 0xff08, backspace: 0xff08, escape: 0xff1b, esc: 0xff1b, forwarddelete: 0xffff, home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56, left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, 0xffbe + i])) };

// One character's keysym: printable ASCII is its own code; a new line is Return and a tab is Tab.
export const charSym = (ch: string): number | undefined => (ch === "\n" ? 0xff0d : ch === "\t" ? 0xff09 : /^[\x20-\x7e]$/.test(ch) ? ch.charCodeAt(0) : undefined);

// A combo such as cmd+shift+s: its modifiers' keysyms, then its key's, or undefined.
export function keysOf(combo: string): { mods: number[]; key: number } | undefined {
  if (!/^[a-z0-9+=\-[\];',./`\\]{1,40}$/.test(combo)) return undefined;
  const parts = combo === "+" ? ["+"] : combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
  const key = parts.pop()!;
  const mods: number[] = [];
  for (const m of parts) {
    const k = MOD[m];
    if (k === undefined || !Object.hasOwn(MOD, m) || mods.includes(k)) return undefined;
    mods.push(k);
  }
  const named = Object.hasOwn(NAMED, key) ? NAMED[key] : undefined;
  if (named !== undefined) return { mods, key: named };
  if (key.length !== 1) return undefined;
  const k = charSym(key);
  return k === undefined ? undefined : { mods, key: k };
}
