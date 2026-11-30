// What an agent asks of its workspace's screen: one act, as the controller sends it over Screen
// Sharing (controller/vnc.ts). Keys are X keysyms, as the protocol (RFC 6143) takes them.

export type ScreenAct = { do: "shot" } | { do: "move"; x: number; y: number } | { do: "click"; x: number; y: number; double: boolean } | { do: "type"; text: string } | { do: "key"; combo: string };
export const USAGE = "shot; move X Y; click X Y, with --double for two; type TEXT; key COMBO, such as cmd+s or return";
// Text to type: printable ASCII, tabs and new lines.
export const TEXT_RE = /^[\x20-\x7e\t\n]{1,500}$/;
const coord = (w: string | undefined) => (w !== undefined && /^(0|[1-9]\d{0,3})$/.test(w) ? Number(w) : undefined);

// The words after the workspace's id, as one act, or why not.
export function parseAct(ws: readonly string[], double = false): ScreenAct | { why: string } {
  const [verb, a, b, ...more] = ws;
  const no = { why: `The screen takes: ${USAGE}.` };
  if (more.length || (double && verb !== "click")) return no;
  if (verb === "shot") return a === undefined ? { do: "shot" } : no;
  if (verb === "move" || verb === "click") {
    const [x, y] = [coord(a), coord(b)];
    if (x === undefined || y === undefined) return { why: `${verb} takes X and Y, whole numbers from 0, in the frame's pixels.` };
    return verb === "move" ? { do: "move", x, y } : { do: "click", x, y, double };
  }
  if (verb === "type") return a !== undefined && b === undefined && TEXT_RE.test(a) ? { do: "type", text: a } : { why: "type takes one TEXT: printable characters, tabs and new lines, at most 500." };
  if (verb === "key") return a !== undefined && b === undefined && keysOf(a) ? { do: "key", combo: a } : { why: "key takes one COMBO: a key such as return, tab, escape, left, f5 or a, with cmd+, shift+, alt+ or ctrl+ before it." };
  return no;
}

export const actWords = (a: ScreenAct): string => (a.do === "shot" ? "a frame" : a.do === "move" ? `moved to ${a.x},${a.y}` : a.do === "click" ? `${a.double ? "double " : ""}click at ${a.x},${a.y}` : a.do === "type" ? `typed ${a.text.length} characters` : `pressed ${a.combo}`);

// Modifiers: Command is Meta, Option is Alt, as macOS's Screen Sharing maps them.
export const MOD: Record<string, number> = { shift: 0xffe1, ctrl: 0xffe3, alt: 0xffe9, cmd: 0xffe7 };
const NAMED: Record<string, number> = { return: 0xff0d, tab: 0xff09, space: 0x20, delete: 0xff08, escape: 0xff1b, home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56, left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, 0xffbe + i])) };

// One character's keysym: printable ASCII is its own code; a new line is Return and a tab is Tab.
export const charSym = (ch: string): number | undefined => (ch === "\n" ? 0xff0d : ch === "\t" ? 0xff09 : /^[\x20-\x7e]$/.test(ch) ? ch.charCodeAt(0) : undefined);

// A combo such as cmd+shift+s: its modifiers' keysyms, then its key's, or undefined.
export function keysOf(combo: string): { mods: number[]; key: number } | undefined {
  if (combo.length > 40 || !/^[^+\s]+(\+[^+\s]+)*$/.test(combo)) return undefined;
  const parts = combo.split("+");
  const key = parts.pop()!;
  const mods = parts.map((m) => (Object.hasOwn(MOD, m) ? MOD[m]! : -1));
  if (mods.includes(-1) || new Set(mods).size !== mods.length) return undefined;
  const k = Object.hasOwn(NAMED, key) ? NAMED[key] : key.length === 1 && /^[a-z0-9=\-[\];',./`\\]$/.test(key) ? charSym(key) : undefined;
  return k === undefined ? undefined : { mods, key: k };
}
