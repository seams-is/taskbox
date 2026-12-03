// What the live screen shows, from the answers the commands give with --json. Pure: the same data and width make the same frame.
import { availability, common, setup, status, tui } from "../copy/index.ts";
import { plainNext } from "../help.ts";
import { WORDS } from "../schema.ts";
import type { Line, Seg, Tone } from "./term.ts";

// One command's answer for one machine: its envelope, or why there is none.
export interface Read {
  ok: boolean;
  offline?: boolean;
  result: Record<string, unknown> | null;
  lines: string[];
  fix?: string | null;
}

export type Kind = "status" | "ops" | "releases" | "checks";
export const READS: Record<Kind, string[]> = {
  status: ["status"],
  ops: ["op", "list", "--state", "running"],
  releases: ["release", "list"],
  checks: ["check"],
};

export interface Machine {
  name: string;
  got: Partial<Record<Kind, Read>>;
  busy: Set<Kind>;
  at: Partial<Record<Kind, number>>;
  // When r asked for a fresh read, until its status answer comes.
  asked?: number;
}

// A command on the screen, its lines as they come. Ended once it has an exit code.
export interface Run {
  box: string;
  what: string;
  lines: string[];
  since: number;
  last: number;
  code?: number;
}

export interface Screen {
  where: "controller" | "box";
  version: string;
  machines: Machine[];
  pick: number;
  mode: { kind: "list" } | { kind: "ask"; prompt: string } | { kind: "log"; box: string; lines: string[] } | { kind: "help" } | ({ kind: "run" } & Run);
  said: string;
  now: number;
}

type Obj = Record<string, unknown>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x): x is Obj => !!x && typeof x === "object") : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const tag = (v: string) => (v ? `v${v.replace(/^v/, "")}` : "");

// The line status prints when the box is paused: "Available: paused since ...".
const PAUSED = setup.statusAvailable(availability.lineState("paused", "", "", "", "", "").split(" ")[0]!).trim();
export const isPaused = (r: Read | undefined) => !!r?.lines.some((l) => l.trim().startsWith(`${PAUSED} `));

// The update or rollback under way, with its step.
export function stepOf(m: Machine): { n: number; of: number; op: Obj } | undefined {
  const op = list(m.got.ops?.result?.ops).find((o) => (o.type === "update" || o.type === "rollback") && o.state === "running");
  if (!op) return undefined;
  const phases = Array.isArray(op.phases) ? op.phases : [];
  return { n: Math.max(1, phases.indexOf(op.phase) + 1), of: Math.max(1, phases.length), op };
}

export function wordOf(m: Machine): [string, Tone] {
  const r = m.got.status;
  if (!r) return [tui.reading, "dim"];
  if (r.offline) return [tui.offline, "bad"];
  const s = r.result ?? {};
  switch (r.ok ? s.state : "Needs you") {
    case "Ready":
      return [tui.ready, "ok"];
    case "Running":
      return [tui.running(list(s.jobs).length || Number((s.slots as Obj | undefined)?.busy) || 1), "ok"];
    case "Updating": {
      const st = stepOf(m);
      return [st ? tui.updatingStep(st.n, st.of) : tui.updating, "wait"];
    }
    case "Waiting":
      return [isPaused(r) ? tui.paused : tui.waiting, "wait"];
    case "Downloading":
      return [tui.downloading, "wait"];
    case "Stopped":
      return [tui.stopped, "wait"];
    case "Needs you":
    case "Failing":
      return [tui.needsYou, "bad"];
    default:
      return [tui.unknown, "dim"];
  }
}

// Releases as x.y.z with an rc after its final.
const order = (v: string) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(v);
  return m ? [+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? Infinity : +m[4]] : [-1, 0, 0, 0];
};
const newer = (a: string, b: string) => {
  const x = order(a);
  const y = order(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
};

// The newest release the box would take, and whether that is the one it runs.
export function freshOf(m: Machine): { installed: string; newest: string } | undefined {
  const rows = list(m.got.releases?.result?.releases).filter((r) => r.bad !== true && typeof r.version === "string");
  const installed = str(rows.find((r) => r.installed === true)?.version) || str(m.got.status?.result?.release);
  if (!rows.length || !installed) return undefined;
  const newest = rows.map((r) => str(r.version)).reduce((a, b) => (newer(b, a) ? b : a));
  return { installed: tag(installed), newest: newer(newest, installed) ? tag(newest) : tag(installed) };
}

const ago = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? status.agoUnderAMinute : m < 90 ? status.agoMinutes(m) : status.agoHours(Math.round(m / 60));
};

// One machine's line: its name, state word, version and whether a newer one waits. The marker only in a list of two or more.
function row(m: Machine, picked: boolean | undefined, nameW: number): Line {
  const [word, tone] = wordOf(m);
  const f = freshOf(m);
  const version = f?.installed || tag(str(m.got.status?.result?.release));
  const fresh: Line = !f ? [] : f.newest === f.installed ? [[tui.upToDate, "dim"]] : [[tui.available(f.newest), "wait"]];
  const mark: Line = picked === undefined ? [] : [[picked ? "› " : "  ", "bold"]];
  return [...mark, [m.name.padEnd(nameW), picked ? "bold" : ""], ["  "], [word.padEnd(16), tone], ["  "], [version.padEnd(13), "dim"], ["  "], ...fresh, ...(m.asked !== undefined ? ([["  "], [tui.refreshing, "dim"]] as Line) : [])];
}

// Each failing check: its name, then its reason and its fix under it.
function failing(k: Obj, mark: Seg): Line[] {
  const detail = str(k.detail);
  const fix = str(k.fix);
  return [[["  "], mark, [tui.checkName(str(k.name)), "bold"]], ...(detail ? [[[tui.checkReason(detail)]] as Line] : []), ...(fix ? [[[tui.checkFix(fix), "wait"]] as Line] : [])];
}

// The picked machine: its state, jobs, an update step by step, failing checks with their fixes.
// status's first line, "project: Word. Detail.", without the parts the screen already shows.
const HEAD = new RegExp(`^[^:]*: (?:(?:${WORDS.join("|")})\\. )?`);

export function detail(m: Machine, now: number, named = true): Line[] {
  const out: Line[] = [];
  const r = m.got.status;
  const [word, tone] = wordOf(m);
  out.push([...(named ? ([[m.name, "bold"], ["  "]] as Line) : []), [word, tone]]);
  if (!r) return out;
  const head = r.lines.find((l) => l.trim() !== "");
  if (head) out.push([[r.offline ? head : head.replace(HEAD, ""), r.offline ? "bad" : ""]]);
  const paused = r.lines.find((l) => l.trim().startsWith(`${PAUSED} `));
  if (paused) out.push([[paused.trim(), "wait"]]);
  const jobs = list(r.result?.jobs);
  if (jobs.length) {
    out.push([], [[tui.jobsHeading, "bold"]]);
    const w = Math.max(...jobs.map((j) => (str(j.name) || status.aJob).length));
    for (const j of jobs) out.push([["  "], [tui.jobRow((str(j.name) || status.aJob).padEnd(w), str(j.kind) === "linux" ? "Linux" : "macOS", typeof j.since === "number" ? ago(now - j.since) : "")]]);
  }
  const st = stepOf(m);
  if (st) {
    const phases = (st.op.phases as unknown[]).map(str);
    out.push([], [[tui.stepHeading(st.op.type === "rollback" ? tui.rollingBack : tui.updating, tag(str((st.op.params as Obj | undefined)?.to))), "bold"]]);
    phases.forEach((p, i) => out.push([["  "], i + 1 < st.n ? ["✓ ", "ok"] : i + 1 === st.n ? ["› ", "wait"] : ["· ", "dim"], [tui.stepRow(p), i + 1 === st.n ? "" : "dim"]]));
  }
  const c = m.got.checks;
  const checks = list(c?.result?.checks);
  // A row the box marks "asker" reads as the account that asked: counted apart, so every view counts the same.
  const failedAll = checks.filter((k) => k.status === "FAIL");
  const failed = failedAll.filter((k) => k.asker !== true);
  const asker = failedAll.filter((k) => k.asker === true);
  out.push([]);
  if (!c) out.push([[tui.checksReading, "dim"]]);
  else if (!checks.length) out.push([[c.lines[0] ?? tui.checksReading, "dim"]]);
  else out.push(failedAll.length ? [[tui.checksFail(failed.length, checks.length), failed.length ? "bad" : "wait"]] : [[tui.checksPass(checks.length), "ok"]]);
  for (const k of failed) out.push(...failing(k, ["✗ ", "bad"]));
  if (asker.length) out.push([[tui.checksAsker(asker.length), "wait"]]);
  for (const k of asker) out.push(...failing(k, ["? ", "wait"]));
  if (failedAll.length && failedAll.every((k) => !str(k.detail) && !str(k.fix))) out.push([[tui.checksNoDetail, "dim"]]);
  // The same next step text output shows: a generic one says nothing to act on.
  const next = plainNext(r.lines.find((l) => l.startsWith(common.nextLabel))?.slice(common.nextLabel.length) ?? "") || (r.fix ? plainNext(r.fix) : "");
  if (next && (tone === "bad" || failed.length)) out.push([], [[tui.next(next), "wait"]]);
  return out;
}

// Up and down pick a machine only on the controller with two or more.
export const lists = (s: Screen) => s.where === "controller" && s.machines.length > 1;

const footerOf = (s: Screen): string =>
  s.mode.kind === "ask" ? tui.keysAsk : s.mode.kind === "run" && s.mode.code === undefined ? tui.keysRun : s.mode.kind !== "list" ? tui.keysBack : !s.machines.length ? tui.keysNone : lists(s) ? tui.keysList : tui.keysBox;

// The time of day, to the second, in this Mac's own zone.
export const clockOf = (ms: number) => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
};

// Beside the title: refreshing while r's reads are out, else when the oldest machine's status came, so a stale view shows.
function freshness(s: Screen): Line {
  if (s.machines.some((m) => m.asked !== undefined)) return [["  "], [tui.refreshing, "dim"]];
  const at = s.machines.map((m) => m.at.status);
  if (!at.length || at.some((t) => t === undefined)) return [];
  return [["  "], [tui.updated(clockOf(Math.min(...(at as number[])))), "dim"]];
}

function running(r: Run, now: number, room: number): Line[] {
  const secs = (ms: number) => Math.max(0, Math.round(ms / 1000));
  const end: Line = r.code === undefined ? [[tui.runFor(secs(now - r.since)), "wait"]] : r.code === 0 ? [[tui.runDone, "ok"]] : [[tui.runFailed(r.code), "bad"]];
  const quiet: Line[] = r.code === undefined && now - r.last >= 10_000 ? [[[tui.runQuiet(secs(now - r.last)), "dim"]]] : [];
  const lines = r.lines.slice(-Math.max(1, room - 4 - quiet.length)).map((l): Line => [[l, /^FAIL\b/.test(l) ? "bad" : /^\s+Fix:/.test(l) ? "wait" : ""]]);
  return [[[tui.runHeading(r.what, r.box), "bold"]], ...lines, [], end, ...quiet];
}

export function frame(s: Screen, width: number, height: number): Line[] {
  const m = s.machines[s.pick];
  const top: Line[] = [[[s.where === "box" && m ? tui.titleBox(s.version, m.name) : tui.title(s.version), "bold"], ...freshness(s)], []];
  let body: Line[];
  if (s.mode.kind === "help") body = [[[tui.helpHeading, "bold"]], ...[...(lists(s) ? [tui.helpPick] : []), ...tui.help.slice(0, -2), ...(s.where === "controller" ? [tui.helpWorkspaces] : []), ...tui.help.slice(-2)].map((l): Line => [["  "], [l]])];
  else if (s.mode.kind === "run") body = running(s.mode, s.now, height - 3);
  else if (s.mode.kind === "log") body = [[[tui.logHeading(s.mode.box), "bold"]], ...(s.mode.lines.length ? s.mode.lines : [tui.logNone]).slice(-(height - 6)).map((l): Line => [[l, "dim"]])];
  else if (!m) body = [[[tui.noBoxes]]];
  else if (s.where === "box") body = detail(m, s.now, false);
  else if (!lists(s)) body = [row(m, undefined, m.name.length), ...detail(m, s.now).slice(1)];
  else {
    const w = Math.max(...s.machines.map((x) => x.name.length));
    body = [...s.machines.map((x, i) => row(x, i === s.pick, w)), [], [["─".repeat(Math.max(0, width)), "dim"]], ...detail(m, s.now)];
  }
  const said: Line[] = s.mode.kind === "ask" ? [[[s.mode.prompt, "wait"]]] : s.said ? [[[s.said]]] : [];
  const room = Math.max(0, height - top.length - said.length - 2);
  const lines = [...top, ...body.slice(0, room)];
  while (lines.length < height - said.length - 1) lines.push([]);
  return [...lines, ...said, [[footerOf(s), "dim"]]];
}
