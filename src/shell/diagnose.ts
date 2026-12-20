// Diagnosing a Mac (docs/diagnose.md): its own log read by lines, by time or from an offset, the lines check
// and vm list print, and taskbox report's one file. The same words in the CLI, in Taskbox's panels and in a report.
import { say } from "../copy/copy.ts";
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHECK_INFO, OFFER_NAMES, type OfferRow, stuckText } from "../engine/index.ts";
import { scrub } from "./secrets.ts";
const RELEASES_REPO = "seams-is/taskbox";

export const LOG_MAX = 64 * 1024; // the most of the log one answer carries: it crosses to a paired Mac whole
const SCAN_MAX = 4 * 1024 ** 2; // how far back --since looks
export const REPORTS_KEPT = 10;

// taskbox's own log, one JSON object a line: {"time", "level", "msg", ...attrs}, its time first so a read by
// time needs no parse. Every secret is cut out as it is written (secrets.ts), the live values known() gives
// included. Its folder only this account opens (0700) and the file only it reads (0600); past LOG_ROTATE_BYTES
// the file moves to agent.log.1, replacing the one before, so the log is never past twice that. A follow reading
// past the new file's end starts it again at 0 (readLog).
export const LOG_ROTATE_BYTES = 8 * 1024 ** 2;
export const LEVELS = ["info", "warn", "error", "bug"] as const;
export type Level = (typeof LEVELS)[number];
// What taskbox logs with: a line in words, how bad it is (a bug: one to report), and anything to filter it by.
export type Log = (msg: string, level?: Level, attrs?: Record<string, string | number | boolean>) => void;
export function agentLog(file: string, now: () => number, o: { max?: number; known?: () => Iterable<string> } = {}): Log {
  const max = o.max ?? LOG_ROTATE_BYTES;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  let size = 0;
  try {
    chmodSync(file, 0o600);
    size = statSync(file).size;
  } catch {}
  return (msg, level = "info", attrs = {}) => {
    const known = [...(o.known?.() ?? [])];
    const cut = (v: unknown) => (typeof v === "string" ? scrub(v, known) : v);
    const rest = Object.fromEntries(Object.entries(attrs).filter(([k]) => !["time", "level", "msg"].includes(k)).map(([k, v]) => [k, cut(v)]));
    const text = `${JSON.stringify({ time: new Date(now()).toISOString(), level, msg: cut(msg), ...rest })}\n`;
    const n = Buffer.byteLength(text);
    if (size > 0 && size + n > max) {
      try {
        renameSync(file, `${file}.1`);
      } catch {}
      size = 0;
    }
    appendFileSync(file, text, { mode: 0o600 });
    size += n;
  };
}

// One line of the log, either form: a JSON line, or an older version's text line ("ISO msg"); a text line
// without a time goes with the line before.
type Line = { time?: string; level: Level; msg: string; attrs: Record<string, unknown> };
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
function lineOf(l: string): Line {
  if (l.startsWith("{")) {
    try {
      const { time, level, msg, ...attrs } = JSON.parse(l) as Record<string, unknown>;
      if (typeof msg === "string")
        return { ...(typeof time === "string" && ISO.test(time) ? { time } : {}), level: LEVELS.includes(level as Level) ? (level as Level) : "info", msg, attrs };
    } catch {}
  }
  const sp = l.indexOf(" ");
  const t = sp > 0 ? l.slice(0, sp) : "";
  return ISO.test(t) ? { time: t, level: "info", msg: l.slice(sp + 1), attrs: {} } : { level: "info", msg: l, attrs: {} };
}

// The log's lines as a person reads them, "ISO msg" as before, how bad when it isn't just news; or, json, each
// as a JSON line, an older text line made one. Either way the same lines, in order: each is its own line.
export function logLines(text: string, json = false): string {
  if (!text) return text;
  return text
    .split("\n")
    .map((l) => {
      if (!l) return l;
      const x = lineOf(l);
      if (json) return JSON.stringify({ ...(x.time ? { time: x.time } : {}), level: x.level, msg: x.msg, ...x.attrs });
      const tag = x.level === "info" || x.msg.startsWith(`${x.level}:`) ? "" : `${x.level}: `;
      return `${x.time ? `${x.time} ` : ""}${tag}${x.msg}`;
    })
    .join("\n");
}

export type LogWant = { lines: number } | { since: number } | { offset: number };
// text: whole lines only; end: the offset after them, to follow on from; cut: older lines in the window left out.
export interface LogRead {
  text: string;
  end: number;
  cut?: boolean;
}

// Up to max bytes from offset, ending at a line's end (a line longer than max comes whole as max bytes).
function wholeLines(file: string, from: number, max: number): { text: string; end: number } {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { text: "", end: from };
  }
  try {
    const b = Buffer.alloc(max);
    const n = readSync(fd, b, 0, max, from);
    const nl = b.subarray(0, n).lastIndexOf(10);
    const end = nl >= 0 ? nl + 1 : n === max ? n : 0;
    return { text: b.subarray(0, end).toString("utf8"), end: from + end };
  } finally {
    closeSync(fd);
  }
}

// Each log line starts with its ISO time, as JSON ({"time":"…") or as text before; a line without one goes with
// the line before.
const T = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z";
const TIMED = new RegExp(`^(?:\\{"time":"(${T})"|(${T}) )`);
const timeOf = (line: string) => {
  const m = TIMED.exec(line);
  return m ? Date.parse((m[1] ?? m[2])!) : undefined;
};

// The log's last lines, its lines since a time, or what came after offset (a follow), as they are in the file:
// logLines makes them text or JSON. Any secret in them is cut out again (one an older version wrote, or a value in
// known), so what is read is safe to show or send.
export function readLog(file: string, want: LogWant, known: Iterable<string> = []): LogRead {
  const r = readRaw(file, want);
  return { ...r, text: scrub(r.text, known) };
}

function readRaw(file: string, want: LogWant): LogRead {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return { text: "", end: 0 };
  }
  if ("offset" in want) return wholeLines(file, want.offset > size ? 0 : want.offset, LOG_MAX); // a new file starts again at 0
  const start = Math.max(0, size - ("lines" in want ? LOG_MAX : SCAN_MAX));
  const r = wholeLines(file, start, size - start);
  const all = r.text.split("\n");
  all.pop(); // after the last newline
  if (start > 0) all.shift(); // a part line
  let from = 0;
  let cut = false;
  if ("lines" in want) from = Math.max(0, all.length - want.lines);
  else {
    from = all.findIndex((l) => (timeOf(l) ?? -Infinity) >= want.since);
    if (from < 0) return { text: "", end: r.end };
    cut = from === 0 && start > 0;
  }
  let lines = all.slice(from);
  while (lines.length > 1 && Buffer.byteLength(lines.join("\n")) > LOG_MAX) (lines = lines.slice(Math.ceil(lines.length / 8))), (cut = true);
  return { text: lines.join("\n"), end: r.end, ...(cut ? { cut } : {}) };
}

// Where the CLI runs: ssh, when no one at this Mac's screen can see what it opens (Installer, a browser); then
// what needs Installer is said as the one command to paste, for the pkg of this CLI's version.
export type Where = { ssh?: { version: string } };

// The command that does an action the engine names, where the CLI has one.
// Keyed by the engine's action names, which it matches on.
const COMMANDS: Record<string, (w: Where) => string> = {
  "Connect GitHub": () => say("diagnose.connect-github"), // not copy: an action name
  "Reconnect GitHub": () => say("diagnose.connect-github"), // not copy: an action name
  // not copy: an action name
  "Open installer": (w) => (w.ssh ? say("diagnose.open-installer-ssh", { repo: RELEASES_REPO, version: w.ssh.version }) : say("diagnose.open-installer", { repo: RELEASES_REPO })),
  "Allow in Login Items": () => say("diagnose.login-items"), // not copy: an action name
  "Reinstall Taskbox": (w) => (w.ssh ? say("diagnose.open-installer-ssh", { repo: RELEASES_REPO, version: w.ssh.version }) : say("diagnose.open-installer", { repo: RELEASES_REPO })), // not copy: an action name
  [say("app.accept-key")]: () => say("cli.accept-key"),
  [say("app.hand-over-key")]: () => say("cli.hand-over-key"),
  [say("app.new-tls-key")]: () => say("cli.new-tls-key"),
};
export const commandFor = (action: string, w: Where = {}) => COMMANDS[action]?.(w) ?? action;
export const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);

// taskbox check's lines: each failing check and each service waiting on a person, with its fix.
// fileVault: on, its effect is said once, last: the person's choice, never something to fix.
// stuck: the jobs check job-stuck names, where the Mac says.
export function checkLines(name: string, failing: string[], offered: OfferRow[] = [], fileVault?: boolean, w: Where = {}, stuck?: string[]): string[] {
  // A service's own check is said once, on the service it holds.
  const checks = failing.filter((c) => !CHECK_INFO[c as keyof typeof CHECK_INFO]?.row);
  const waiting = offered.filter((o) => o.needsYou);
  const fv = fileVault ? [`${name}: ${say("check.filevault")}`] : [];
  if (!checks.length && !waiting.length) return [say("diagnose.all-pass", { mac: name }), ...fv];
  return [
    ...checks.map((c) => {
      const i = CHECK_INFO[c as keyof typeof CHECK_INFO];
      const text = c === "job-stuck" ? stuckText(stuck) : i?.text;
      return i ? (i.fix ? say("diagnose.fails", { mac: name, text: i.text, fix: commandFor(i.fix, w) }) : `${name}: ${text}`) : say("diagnose.unknown-check", { mac: name, check: c });
    }),
    ...waiting.map((o) => (o.action ? say("diagnose.waiting-fix", { mac: name, offer: OFFER_NAMES[o.type], detail: o.detail ?? "", fix: commandFor(o.action, w) }) : `${name}: ${OFFER_NAMES[o.type]}: ${o.detail}`)),
    ...fv,
  ];
}

export type VmLine = { name: string; state: string; progress?: string; for: string; since?: number };
// taskbox vm list's lines. A VM waiting for its image says how far the download is.
export function vmLines(name: string, vms: VmLine[]): string[] {
  if (!vms.length) return [say("diagnose.no-vms", { mac: name })];
  const w = Math.max(...vms.map((x) => x.name.length)) + 2;
  const state = (x: VmLine) => (x.state === "downloading" ? (x.progress ? say("diagnose.downloading-at", { progress: x.progress }) : say("diagnose.downloading")) : x.state);
  const sw = Math.max(9, ...vms.map((x) => state(x).length));
  return vms.map((x) => `${x.name.padEnd(w)} ${state(x).padEnd(sw)} ${x.since ? `${say("diagnose.since", { time: hhmm(x.since) })}  ` : ""}${x.for}`);
}

// One part of a report: its lines, or why they couldn't be read.
export type Part = { lines: string[] } | { why: string };
export interface ReportParts {
  mac: string;
  madeOn: string;
  at: number;
  versions: string[];
  about: Part;
  check: Part;
  vms: Part;
  log: Part;
}

// taskbox report: one plain-text file a person reads, then sends with a bug.
export function reportText(r: ReportParts): string {
  const part = (title: string, p: Part) => [`== ${title}`, ...("why" in p ? [say("report.unread", { why: p.why })] : p.lines), ""];
  return [
    say("report.title", { mac: r.mac, madeOn: r.madeOn, at: new Date(r.at).toISOString() }),
    say("report.holds"),
    "",
    ...part(say("report.versions"), { lines: r.versions }),
    ...part(say("report.about", { mac: r.mac }), r.about),
    ...part(say("report.check", { mac: r.mac }), r.check),
    ...part(say("report.vms", { mac: r.mac }), r.vms),
    ...part(say("report.log", { mac: r.mac }), r.log),
  ].join("\n");
}

// Saved beside taskbox's log, which no macOS privacy prompt guards; the oldest go past REPORTS_KEPT.
export function saveReport(dir: string, mac: string, at: number, text: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date(at).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const file = join(dir, `taskbox-report-${mac}-${stamp}.txt`);
  writeFileSync(file, `${text}\n`, { mode: 0o600 });
  const old = readdirSync(dir).filter((f) => /^taskbox-report-.*\.txt$/.test(f)).sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
  for (const f of old.slice(REPORTS_KEPT)) rmSync(join(dir, f), { force: true });
  return file;
}
