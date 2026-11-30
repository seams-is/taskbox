// A workspace's screen: a macOS VM of its own, for an agent workspace an approver approved with
// --screen (model.ts screen). The loop runs the VM as the service account, beside CI's, while the
// workspace is open, and deletes it once it isn't. The agent drives it from the controller: each
// step is a request in the agent spool with a proof by the workspace's claim key, and the guard runs
// it in that one VM by tart exec over the VM's control socket. Nothing listens anywhere: no VNC, no
// port on the box, no route from the box into the VM. The box's own screen is never touched.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspacesNow } from "../held.ts";
import type { Proc, RunResult } from "../sys.ts";
import type { NetPolicy, VmEngine, VmInfo } from "../vm.ts";
import { NAME, OPEN } from "./model.ts";

// ---- Names ----

// A workspace's VM is named after it, and nothing else is: ws-nova-3.
export const vmOf = (name: string): string => {
  if (!NAME.test(name)) throw new Error("not a workspace's id");
  return `ws-${name}`;
};
const VM_NAME = /^ws-[a-z][a-z0-9]{0,15}-[1-9][0-9]{0,8}$/;
export const isScreenVm = (vm: Pick<VmInfo, "name" | "image">): boolean => !vm.image && VM_NAME.test(vm.name);

// ---- What the agent asks ----

export const COORD_MAX = 16_384;
export const TEXT_MAX = 500;
export const SCROLL_MAX = 100;
export type ScreenAct =
  | { do: "shot" }
  | { do: "move"; x: number; y: number }
  | { do: "click"; x: number; y: number; button: "left" | "right"; count: 1 | 2 }
  | { do: "type"; text: string }
  | { do: "key"; combo: string }
  | { do: "scroll"; dy: number; dx: number };
export const ACTS = ["shot", "move", "click", "rclick", "dclick", "type", "key", "scroll"] as const;
export const USAGE = "shot; move X Y; click X Y; rclick X Y; dclick X Y; type TEXT; key COMBO (such as cmd+s or return); scroll up, down, left or right [N]";

const int = (v: unknown, lo: number, hi: number): v is number => Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;
const intWord = (w: string | undefined, lo: number, hi: number): number | undefined => (w !== undefined && /^-?(0|[1-9]\d{0,5})$/.test(w) && int(Number(w), lo, hi) ? Number(w) : undefined);
// Text to type: printable ASCII, tabs and new lines. b64: and base64url carries what the box's shell
// line can't (quotes, brackets, $ and the like); the controller sends every text that way.
export const TEXT_RE = /^[\x20-\x7e\t\n]{1,500}$/;
export function textOf(w: string): string | undefined {
  if (w.startsWith("b64:")) {
    const v = w.slice(4);
    if (!/^[A-Za-z0-9_-]{1,700}$/.test(v)) return undefined;
    const b = Buffer.from(v, "base64url");
    if (b.toString("base64url") !== v) return undefined;
    const t = b.toString("utf8");
    return TEXT_RE.test(t) ? t : undefined;
  }
  return TEXT_RE.test(w) ? w : undefined;
}
export const textWord = (t: string): string => `b64:${Buffer.from(t, "utf8").toString("base64url")}`;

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
    case "type": {
      const text = a === undefined || b !== undefined ? undefined : textOf(a);
      return text === undefined ? { why: `type takes one TEXT: printable characters, tabs and new lines, at most ${TEXT_MAX}.` } : { do: "type", text };
    }
    case "key":
      return a !== undefined && b === undefined && keyEvents(a) ? { do: "key", combo: a } : { why: "key takes one COMBO: a key such as return, tab, escape, left, f5 or a, with cmd+, shift+, alt+ or ctrl+ before it." };
    case "scroll": {
      const n = b === undefined ? 3 : intWord(b, 1, SCROLL_MAX);
      if (n === undefined || (a !== "up" && a !== "down" && a !== "left" && a !== "right")) return { why: `scroll takes up, down, left or right, and how many lines, 1 to ${SCROLL_MAX} (3 when left out).` };
      return { do: "scroll", dy: a === "up" ? n : a === "down" ? -n : 0, dx: a === "left" ? n : a === "right" ? -n : 0 };
    }
    default:
      return no;
  }
}

// An act as the spool carries it, checked field by field: anything else is refused.
export function actOf(v: unknown): ScreenAct | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  switch (o.do) {
    case "shot":
      return keys === "do" ? { do: "shot" } : undefined;
    case "move":
      return keys === "do,x,y" && int(o.x, 0, COORD_MAX) && int(o.y, 0, COORD_MAX) ? { do: "move", x: o.x, y: o.y } : undefined;
    case "click":
      return keys === "button,count,do,x,y" && int(o.x, 0, COORD_MAX) && int(o.y, 0, COORD_MAX) && (o.button === "left" || o.button === "right") && (o.count === 1 || o.count === 2) ? { do: "click", x: o.x, y: o.y, button: o.button, count: o.count } : undefined;
    case "type":
      return keys === "do,text" && typeof o.text === "string" && TEXT_RE.test(o.text) ? { do: "type", text: o.text } : undefined;
    case "key":
      return keys === "combo,do" && typeof o.combo === "string" && keyEvents(o.combo) ? { do: "key", combo: o.combo } : undefined;
    case "scroll":
      return keys === "do,dx,dy" && int(o.dy, -SCROLL_MAX, SCROLL_MAX) && int(o.dx, -SCROLL_MAX, SCROLL_MAX) ? { do: "scroll", dy: o.dy, dx: o.dx } : undefined;
    default:
      return undefined;
  }
}

export function actWords(a: ScreenAct): string {
  switch (a.do) {
    case "shot":
      return "a frame";
    case "move":
      return `move to ${a.x},${a.y}`;
    case "click":
      return `${a.count === 2 ? "double " : ""}${a.button} click at ${a.x},${a.y}`;
    case "type":
      return `typed ${a.text.length} characters`;
    case "key":
      return `key ${a.combo}`;
    case "scroll":
      return `scroll ${a.dy},${a.dx}`;
  }
}

// ---- Keys: macOS virtual key codes for a US layout, which Tart's macOS images use ----

const FLAG = { shift: 0x20000, ctrl: 0x40000, alt: 0x80000, cmd: 0x100000 } as const;
const PLAIN: Record<string, number> = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47, " ": 49, "`": 50 };
const SHIFTED: Record<string, string> = { "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", _: "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": "`" };
const NAMED: Record<string, number> = { return: 36, enter: 36, tab: 48, space: 49, delete: 51, backspace: 51, escape: 53, esc: 53, forwarddelete: 117, home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126, f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111 };

// One character as a key code and flags, or undefined.
function charKey(ch: string): [number, number] | undefined {
  if (ch === "\n") return [36, 0];
  if (ch === "\t") return [48, 0];
  if (/^[a-z]$/.test(ch) || PLAIN[ch] !== undefined) return PLAIN[ch] !== undefined ? [PLAIN[ch]!, 0] : undefined;
  if (/^[A-Z]$/.test(ch)) return [PLAIN[ch.toLowerCase()]!, FLAG.shift];
  const base = SHIFTED[ch];
  return base !== undefined ? [PLAIN[base]!, FLAG.shift] : undefined;
}

// A combo such as cmd+shift+s as one key press, or undefined.
export function keyEvents(combo: string): [number, number] | undefined {
  if (!/^[a-z0-9+=\-[\];',./`\\]{1,40}$/.test(combo)) return undefined;
  const parts = combo === "+" ? ["+"] : combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
  const key = parts.pop()!;
  let flags = 0;
  for (const m of parts) {
    const f = FLAG[m as keyof typeof FLAG];
    if (f === undefined || flags & f) return undefined;
    flags |= f;
  }
  const named = NAMED[key];
  if (named !== undefined) return [named, flags];
  if (key.length !== 1) return undefined;
  const k = charKey(key);
  return k ? [k[0], flags | k[1]] : undefined;
}

// ---- In the guest ----

// Tart's macOS images log admin in at boot, as user ID 501. Every step runs in that login's own
// session through launchctl asuser, so it reaches the screen the guest shows; tart exec runs as admin,
// whose sudo needs no password in those images.
export const GUEST_UID = 501;
const inSession = (cmd: string[]) => ["/usr/bin/sudo", "-n", "/bin/launchctl", "asuser", String(GUEST_UID), ...cmd];

// The frame: the main display captured, scaled to its size in points (so a frame's pixel is a point
// to click), as JPEG. Its first line is the width and height, then the JPEG in base64.
export const SHOT_SCRIPT = [
  "set -e",
  'd=$(/usr/bin/mktemp -d)',
  'trap \'/bin/rm -rf "$d"\' EXIT',
  '/usr/sbin/screencapture -x -t jpg "$d/s.jpg"',
  "sz=$(/usr/bin/osascript -l JavaScript -e 'ObjC.import(\"CoreGraphics\"); var b = $.CGDisplayBounds($.CGMainDisplayID()); Math.round(b.size.width) + \" \" + Math.round(b.size.height)')",
  "set -- $sz",
  '/usr/bin/sips -z "$2" "$1" -s formatOptions 60 "$d/s.jpg" >/dev/null',
  'echo "$1 $2"',
  '/usr/bin/base64 -i "$d/s.jpg"',
].join("\n");

// The input: a list of numeric events, posted with CoreGraphics. m X Y moves; c X Y B N clicks (B 0
// left, 1 right; N clicks); k CODE FLAGS presses a key; s DY DX scrolls lines. Only numbers reach it.
export const INPUT_SCRIPT = [
  'ObjC.import("CoreGraphics");',
  "function post(e) { $.CGEventPost(0, e); delay(0.01); }",
  "function run(a) {",
  "  var i = 0;",
  "  while (i < a.length) {",
  "    var o = a[i++];",
  '    if (o === "m") { post($.CGEventCreateMouseEvent(null, 5, $.CGPointMake(+a[i++], +a[i++]), 0)); }',
  '    else if (o === "c") {',
  "      var p = $.CGPointMake(+a[i++], +a[i++]); var b = +a[i++]; var n = +a[i++];",
  "      post($.CGEventCreateMouseEvent(null, 5, p, 0));",
  "      for (var j = 1; j <= n; j++) {",
  "        var d = $.CGEventCreateMouseEvent(null, b ? 3 : 1, p, b); $.CGEventSetIntegerValueField(d, 1, j); post(d);",
  "        var u = $.CGEventCreateMouseEvent(null, b ? 4 : 2, p, b); $.CGEventSetIntegerValueField(u, 1, j); post(u);",
  "      }",
  "    }",
  '    else if (o === "k") {',
  "      var c = +a[i++]; var f = +a[i++];",
  "      var kd = $.CGEventCreateKeyboardEvent(null, c, true); $.CGEventSetFlags(kd, f); post(kd);",
  "      var ku = $.CGEventCreateKeyboardEvent(null, c, false); $.CGEventSetFlags(ku, f); post(ku);",
  "    }",
  '    else if (o === "s") { post($.CGEventCreateScrollWheelEvent2(null, 1, 2, +a[i++], +a[i++], 0)); }',
  '    else { throw new Error("unknown event"); }',
  "  }",
  '  return "ok";',
  "}",
].join("\n");

// The numeric events for an act other than shot.
export function inputEvents(a: Exclude<ScreenAct, { do: "shot" }>): string[] {
  switch (a.do) {
    case "move":
      return ["m", String(a.x), String(a.y)];
    case "click":
      return ["c", String(a.x), String(a.y), a.button === "right" ? "1" : "0", String(a.count)];
    case "scroll":
      return ["s", String(a.dy), String(a.dx)];
    case "key": {
      const k = keyEvents(a.combo)!;
      return ["k", String(k[0]), String(k[1])];
    }
    case "type":
      return [...a.text].flatMap((ch) => {
        const k = charKey(ch);
        return k ? ["k", String(k[0]), String(k[1])] : [];
      });
  }
}

// The command tart exec runs in the guest for an act.
export function guestCommand(a: ScreenAct): string[] {
  if (a.do === "shot") return inSession(["/bin/sh", "-c", SHOT_SCRIPT]);
  return inSession(["/usr/bin/osascript", "-l", "JavaScript", "-e", INPUT_SCRIPT, ...inputEvents(a)]);
}

// ---- Frames ----

export const FRAME_MAX = 900_000;
// A JPEG's width and height from its frame header, or undefined when it isn't a JPEG.
export function jpegSize(b: Uint8Array): { width: number; height: number } | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return undefined;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined;
    const m = b[i + 1]!;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: (b[i + 5]! << 8) | b[i + 6]!, width: (b[i + 7]! << 8) | b[i + 8]! };
    if (len < 2) return undefined;
    i += 2 + len;
  }
  return undefined;
}

// The shot script's output as a frame, or why not. The guest is untrusted: every byte is checked.
export function frameOf(stdout: string): { jpeg: Uint8Array; width: number; height: number } | { why: string } {
  const nl = stdout.indexOf("\n");
  const head = nl < 0 ? "" : stdout.slice(0, nl);
  const m = /^([1-9]\d{1,4}) ([1-9]\d{1,4})$/.exec(head);
  if (!m) return { why: "the guest's frame had no size" };
  const b64 = stdout.slice(nl + 1).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length > Math.ceil((FRAME_MAX * 4) / 3) + 4) return { why: "the guest's frame isn't one taskbox reads" };
  const jpeg = new Uint8Array(Buffer.from(b64, "base64"));
  const size = jpegSize(jpeg);
  if (!size || jpeg.length > FRAME_MAX) return { why: "the guest's frame isn't a JPEG taskbox reads" };
  return { jpeg, ...size };
}

// Root's folder of frames, at 711, beside the outcomes: one 644 file per request, named by its id,
// as an outcome is. Each goes after FRAME_KEEP_MS.
export const FRAME_KEEP_MS = 5 * 60_000;
const RQ_FILE = /^rq_[0-9A-HJKMNP-TV-Z]{26}\.jpg$/;
export const framesDir = (stateDir: string) => join(stateDir, "screens");
export const frameFile = (dir: string, id: string) => {
  if (!RQ_FILE.test(`${id}.jpg`)) throw new Error("not a request's id");
  return join(dir, `${id}.jpg`);
};

export function writeFrame(dir: string, id: string, jpeg: Uint8Array, o: { owner?: number; chown?: (p: string, u: number, g: number) => void; now: number }): void {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== (o.owner ?? 0) || (st.mode & 0o7777) !== 0o711) throw new Error(`${dir} isn't root's at 711`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    mkdirSync(dir, { mode: 0o711 });
    o.chown?.(dir, o.owner ?? 0, 0);
    chmodSync(dir, 0o711);
  }
  for (const n of readdirSync(dir)) {
    if (!RQ_FILE.test(n)) continue;
    try {
      if (o.now - lstatSync(join(dir, n)).mtimeMs > FRAME_KEEP_MS) unlinkSync(join(dir, n));
    } catch {}
  }
  const path = frameFile(dir, id);
  writeFileSync(path, jpeg, { mode: 0o644, flag: "wx" });
  o.chown?.(path, o.owner ?? 0, 0);
  chmodSync(path, 0o644);
}

// A frame the guard wrote, read by the agent's command: a plain file of root's, at most FRAME_MAX.
export function readFrame(dir: string, id: string, owner = 0): { jpeg: Uint8Array; width: number; height: number } | undefined {
  try {
    const path = frameFile(dir, id);
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== owner || st.size > FRAME_MAX) return undefined;
    const jpeg = new Uint8Array(readFileSync(path));
    const size = jpegSize(jpeg);
    return size ? { jpeg, ...size } : undefined;
  } catch {
    return undefined;
  }
}

// ---- The guard's step: one act in one workspace's VM ----

// exec: tart exec as the service account, which runs the VM, on this VM alone.
export type ScreenExec = (vm: string, cmd: string[], o: { timeoutMs: number; maxBytes: number }) => Promise<RunResult>;
export const SHOT_MS = 20_000;
export const INPUT_MS = 15_000;

export async function drive(exec: ScreenExec, name: string, a: ScreenAct): Promise<{ ok: true; said: string; frame?: { jpeg: Uint8Array; width: number; height: number } } | { ok: false; why: string }> {
  const vm = vmOf(name);
  let r: RunResult;
  try {
    r = await exec(vm, guestCommand(a), a.do === "shot" ? { timeoutMs: SHOT_MS, maxBytes: Math.ceil((FRAME_MAX * 4) / 3) + 4096 } : { timeoutMs: INPUT_MS, maxBytes: 4096 });
  } catch {
    return { ok: false, why: `${name}'s VM couldn't be reached.` };
  }
  if (r.code !== 0) return { ok: false, why: `${name}'s VM didn't take ${actWords(a)} (exit ${r.code ?? "none"}). It may still be starting: taskbox workspace status ${name} says.` };
  if (a.do !== "shot") return { ok: true, said: `${name}: ${actWords(a)}.` };
  const f = frameOf(r.stdout);
  if ("why" in f) return { ok: false, why: `${name}: ${f.why}.` };
  return { ok: true, said: `${name}: a frame, ${f.width} by ${f.height}.`, frame: f };
}

// ---- The loop's keeper: one VM per open screen workspace ----

export interface KeeperDeps {
  engine: Pick<VmEngine, "list" | "clone" | "size" | "start" | "exec" | "stop" | "delete">;
  image: string; // the macOS kind's image: cloned, never changed
  defaults: { cpus: number; memoryMB: number }; // when a workspace holds no room of its own
  net(): Promise<NetPolicy>; // a job VM's rules
  views(): WorkspacesNow;
  busy(): number; // the loop's own VMs that exist now
  slots: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  record(count: number): void; // how many screen VMs run, for the guard's count of VMs (loop state)
  // The loop's own checks around a VM start, as a job VM's: before it, why none may start now (the
  // guard's rules went missing while Screen Sharing is on); once its guest answers, the guard's read
  // of its rules since the start, the guest closed (SSH off, a password nobody keeps) and the box's
  // tries at its ports dropped, and Softnet as it must be. A reason fails the start.
  mayStart(): Promise<string | undefined>;
  checkUp(vm: string, startedAt: number, startedMono: number | undefined): Promise<string | undefined>;
  mono(): Promise<number | undefined>;
}

export interface KeeperRun {
  vms: Map<string, { proc: Proc; at: number; exited: boolean }>; // by workspace
  backoff: Map<string, number>; // a failed start waits until then
  swept: boolean;
  busy: boolean;
}
export const newKeeperRun = (): KeeperRun => ({ vms: new Map(), backoff: new Map(), swept: false, busy: false });
export const KEEPER_MS = 10_000;
export const BACKOFF_MS = 5 * 60_000;
export const READY_MS = 5 * 60_000;

// The workspaces whose VM should run now. A state that can't be trusted (bad or newer) runs none.
export function wanted(w: WorkspacesNow): { name: string; cpus?: number; memoryMB?: number }[] {
  if (w.all || w.newer) return [];
  return w.views.filter((v) => v.screen === true && OPEN.includes(v.state)).map((v) => ({ name: v.name, ...(v.hold ? { cpus: v.hold.cpus, memoryMB: v.hold.memoryMB } : {}) }));
}

// What to do: start the wanted VMs that fit in the slots, and stop the rest.
export function plan(want: readonly { name: string }[], running: ReadonlySet<string>, busy: number, slots: number, backoff: ReadonlyMap<string, number>, now: number): { start: string[]; stop: string[] } {
  const names = new Set(want.map((w) => w.name));
  const stop = [...running].filter((n) => !names.has(n));
  let free = slots - busy - (running.size - stop.length);
  const start: string[] = [];
  for (const w of want) {
    if (running.has(w.name) || (backoff.get(w.name) ?? 0) > now) continue;
    if (free <= 0) break;
    start.push(w.name);
    free--;
  }
  return { start, stop };
}

// The step that lets the guest's own session take input and give frames, once the loop closed it:
// taskbox's tools allowed in the guest's privacy database (Tart's macOS images run with SIP off).
const TCC = "/Library/Application Support/com.apple.TCC/TCC.db";
const ALLOW = ["kTCCServiceScreenCapture", "kTCCServiceAccessibility", "kTCCServicePostEvent"].flatMap((svc) => ["/usr/sbin/screencapture", "/usr/bin/osascript", "/bin/sh"].map((c) => `INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version) VALUES ('${svc}', '${c}', 1, 2, 4, 1);`));
export const ALLOW_STEP = ["/usr/bin/sudo", "-n", "/usr/bin/sqlite3", TCC, ALLOW.join(" ")];

async function stopVm(d: KeeperDeps, run: KeeperRun, name: string, why: string): Promise<void> {
  const vm = vmOf(name);
  const v = run.vms.get(name);
  await d.engine.stop(vm, 10).catch(() => undefined);
  v?.proc.kill();
  const del = await d.engine.delete(vm).catch(() => ({ code: 1, stdout: "", stderr: "" }) as RunResult);
  run.vms.delete(name);
  d.log(`${vm} ${del.code === 0 ? "deleted" : "couldn't be deleted"}: ${why}`);
}

async function startVm(d: KeeperDeps, run: KeeperRun, w: { name: string; cpus?: number; memoryMB?: number }): Promise<void> {
  const vm = vmOf(w.name);
  const fail = async (why: string) => {
    run.backoff.set(w.name, d.now() + BACKOFF_MS);
    await stopVm(d, run, w.name, `its start failed: ${why}`);
  };
  const wait = await d.mayStart();
  if (wait) {
    run.backoff.set(w.name, d.now() + KEEPER_MS);
    d.log(`${vm} waits: ${wait}`);
    return;
  }
  if ((await d.engine.clone(d.image, vm)).code !== 0) return fail("tart clone failed");
  if ((await d.engine.size(vm, w.cpus || d.defaults.cpus, w.memoryMB || d.defaults.memoryMB)).code !== 0) return fail("tart set failed");
  const net = await d.net();
  const startedAt = d.now();
  const startedMono = await d.mono();
  const proc = d.engine.start(vm, net);
  const entry = { proc, at: d.now(), exited: false };
  run.vms.set(w.name, entry);
  void proc.exited.then(() => (entry.exited = true), () => (entry.exited = true));
  const until = d.now() + READY_MS;
  let up = false;
  while (!entry.exited && d.now() < until) {
    if ((await d.engine.exec(vm, ["/usr/bin/true"], undefined, 15_000).catch(() => ({ code: 1 }))).code === 0) {
      up = true;
      break;
    }
    await d.sleep(5_000);
  }
  if (!up) return fail("its guest never answered");
  const bad = await d.checkUp(vm, startedAt, startedMono);
  if (bad) return fail(bad);
  if ((await d.engine.exec(vm, ALLOW_STEP, undefined, 60_000).catch(() => ({ code: 1 }))).code !== 0) return fail("its guest's privacy settings couldn't be set");
  d.log(`${vm} is up for ${w.name}'s screen`);
}

// One pass: the VMs left from a loop before this one go first (their tart run ended with it), then
// each VM no open screen workspace wants is deleted, and each one wanted that fits is started.
export async function keeperTick(d: KeeperDeps, run: KeeperRun): Promise<void> {
  if (run.busy) return;
  run.busy = true;
  try {
    if (!run.swept) {
      const left = (await d.engine.list().catch(() => [] as VmInfo[])).filter(isScreenVm);
      for (const v of left) {
        await d.engine.stop(v.name, 10).catch(() => undefined);
        const del = await d.engine.delete(v.name).catch(() => ({ code: 1 }));
        d.log(`${v.name} ${del.code === 0 ? "deleted" : "couldn't be deleted"}: left from an earlier loop`);
      }
      run.swept = true;
    }
    // A VM whose tart run ended by itself is deleted, and started again on a later pass.
    for (const [n, v] of [...run.vms]) if (v.exited) await stopVm(d, run, n, "its VM stopped by itself");
    const want = wanted(d.views());
    const p = plan(want, new Set(run.vms.keys()), d.busy(), d.slots, run.backoff, d.now());
    for (const n of p.stop) await stopVm(d, run, n, "its workspace isn't open with a screen");
    for (const n of p.start) await startVm(d, run, want.find((w) => w.name === n)!);
  } finally {
    run.busy = false;
    d.record(run.vms.size);
  }
}

// Every screen VM stopped and deleted, as the loop ends.
export async function keeperStop(d: KeeperDeps, run: KeeperRun): Promise<void> {
  for (const n of [...run.vms.keys()]) await stopVm(d, run, n, "the loop is ending");
  d.record(0);
}
