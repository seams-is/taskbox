// taskbox about: what this Mac's taskbox is, read now, for a person or an agent diagnosing it. Every read is
// Apple's own tool by full path, or a file taskbox placed or read at start; nothing is changed. No key, token or secret is in it.
import { existsSync, realpathSync, statSync } from "node:fs";
import { LABEL } from "./launchagent.ts";
import type { Runner } from "./run.ts";
import { vmBudgetGB } from "../engine/index.ts";
import { type Pressure, PRESSURE_SYSCTL, pressureOf } from "./work/guard.ts";
import type { Snapshot } from "./telemetry.ts";
import type { ExportStatus } from "./otlp.ts";
import { type Id, say } from "../copy/copy.ts";

// What the agent knows of itself; the rest is read from the Mac.
export interface AgentPart {
  name: string;
  version: string; // the running process's own version
  pid: number;
  started: { at: number; why: string; clean?: true }; // clean: it started after a restart or an update asked for, not a crash
  install: { state: string; version: string };
  // Taskbox.app checks for updates (Sparkle, app/Sources/Updates.swift): whether it is open here, and what it said
  // of its last check. None from a Mac too old to say.
  updates?: { open: boolean; said?: UpdateSaid };
  // taskbox's own health since it started (telemetry.ts): OTel's names, for a person or an exporter. None from a Mac too old to say.
  telemetry?: Snapshot;
  // Share health and logs: whether paired Macs may read its own log and telemetry. None from a Mac too old to say.
  shares?: boolean;
}

// What Taskbox said of its last update check (the update-said op): newer one found and installing (or waiting for
// the person: waits, with Install updates automatically off), none newer, or failed and why (Sparkle's own words).
export type UpdateSaid = { at: number; state: "found" | "up-to-date" | "checked" | "failed"; version?: string; why?: string; waits?: boolean };
export const UPDATE_STATES = ["found", "up-to-date", "checked", "failed"] as const;

// The last check, in words, at time (how the caller writes a time).
export function updateSaidText(u: UpdateSaid, time: string): string {
  if (u.state === "failed") return say("update.said-failed", { time, why: u.why || say("about.unread") });
  if (u.state === "found") return say(u.waits ? "update.said-ready" : "update.said-found", { time, version: u.version || say("about.unread") });
  return say(u.state === "up-to-date" ? "update.said-newest" : "update.said-checked", { time });
}

export interface MacPart {
  identity?: "dev" | "release"; // a dev build (app/build.sh KIND dev) is its own app, apart from the installed one
  path?: string; // the executable the agent runs from
  // not copy: launchd's state, which the app matches on
  launchd: { label: string; state: string; pid?: number; lastExit?: string } | { label: string; state: "not loaded" };
  app: { path: string; version?: string };
  cli: { path: string; target?: string; version?: string };
  pkg?: { version: string; at: number };
  tart: { path: string; present: boolean; version: string };
  softnet: boolean;
  macos?: string;
  disk: { freeGB?: number }; // as Finder counts it: what's free plus what macOS can purge for it
  // The VM budget (the RAM less the host's reserve) and macOS's pressure: what a start is admitted by (work/guard.ts).
  // vmsGB, what running VMs and host work take of it, is the agent's own count (agent.ts about).
  memory: { totalGB?: number; vmBudgetGB?: number; vmsGB?: number; pressure?: Pressure };
  tailscale: { state: string; address?: string };
  direct?: string[]; // where other Macs reach this one directly, by address (direct.ts)
}

export type About = AgentPart & MacPart;

export interface AboutReads {
  run: Runner;
  uid: number;
  exe?: string; // the file the agent runs from, as it read it at start (bin.ts)
  label: string; // is.seams.taskbox.agent, or a dev build's is.seams.taskbox.dev.agent
  identity: "dev" | "release";
  app: string; // /Applications/Taskbox.app, or the dev build's own app
  cli: string; // /usr/local/bin/taskbox, or the dev build's engine
  pkgId?: string; // is.seams.taskbox; a dev build has no pkg
  tart: { path: string; version: string };
  softnet(): boolean;
  tailscale(): Promise<string>;
  address(): string | undefined;
  direct?(): string[];
}

const LIMIT = { limitMs: 10_000, maxBytes: 256_000 };
const out = async (run: Runner, argv: string[]) => {
  try {
    const r = await run(argv, LIMIT);
    return r.code === 0 ? r.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
};
const gb = (bytes: number) => Math.round((bytes / 1e9) * 10) / 10;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,40}$/;

// launchctl print's own words: "state = running", "pid = 123", "last exit code = 0".
export function launchdOf(label: string, text: string | undefined): MacPart["launchd"] {
  if (!text) return { label, state: "not loaded" }; // not copy: a state
  const top = text.split("\n").filter((l) => /^\t[a-z]/.test(l)).join("\n");
  const get = (k: string) => new RegExp(`^\\t${k} = (.+)$`, "m").exec(top)?.[1]?.trim();
  const pid = Number(get("pid"));
  const lastExit = get("last exit code"); // not copy: launchctl's own words
  return { label, state: get("state") ?? "unknown", ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}), ...(lastExit ? { lastExit } : {}) };
}

// pkgutil --pkg-info's "version: 4.0.0" and "install-time: 1765100000".
export function pkgOf(text: string | undefined): MacPart["pkg"] {
  const v = /^version: (.+)$/m.exec(text ?? "")?.[1]?.trim();
  const t = Number(/^install-time: (\d+)$/m.exec(text ?? "")?.[1]);
  return v && VERSION.test(v) && t > 0 ? { version: v, at: t * 1000 } : undefined;
}

// What Finder shows as available: the volume's capacity for important use, which counts purgeable space.
// Foundation's own key, read through osascript's JavaScript bridge (no other Apple tool prints it).
export const FINDER_FREE = [
  "/usr/bin/osascript", "-l", "JavaScript", "-e",
  // not copy: a script for osascript
  'ObjC.import("Foundation"); var v = Ref(); $.NSURL.fileURLWithPath("/").getResourceValueForKeyError(v, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null); String(ObjC.unwrap(v[0]))',
];

export async function readMac(r: AboutReads): Promise<MacPart> {
  const run = r.run;
  const [launchd, appVersion, cliVersion, pkg, macos, finder, memsize, pressure, tailscale] = await Promise.all([
    out(run, ["/bin/launchctl", "print", `gui/${r.uid}/${r.label}`]),
    out(run, ["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", `${r.app}/Contents/Info.plist`]),
    existsSync(r.cli) ? out(run, [r.cli, "--version"]) : Promise.resolve(undefined),
    r.pkgId ? out(run, ["/usr/sbin/pkgutil", "--pkg-info", r.pkgId]) : Promise.resolve(undefined),
    out(run, ["/usr/bin/sw_vers", "-productVersion"]),
    out(run, FINDER_FREE),
    out(run, ["/usr/sbin/sysctl", "-n", "hw.memsize"]),
    out(run, ["/usr/sbin/sysctl", "-n", PRESSURE_SYSCTL]),
    r.tailscale().catch(() => "unreadable"),
  ]);
  let target: string | undefined;
  try {
    target = realpathSync(r.cli);
  } catch {}
  const free = Number(finder);
  const total = Number(memsize);
  const ramGB = Math.floor(total / 1024 ** 3); // whole GB, as the engine and the guard count it
  const p = pressureOf(pressure);
  const address = r.address();
  let tart = false;
  try {
    tart = statSync(r.tart.path).isFile();
  } catch {}
  return {
    identity: r.identity,
    ...(r.exe?.startsWith("/") ? { path: r.exe } : {}),
    launchd: launchdOf(r.label, launchd),
    app: { path: r.app, ...(appVersion && VERSION.test(appVersion) ? { version: appVersion } : {}) },
    cli: { path: r.cli, ...(target && target !== r.cli ? { target } : {}), ...(cliVersion && VERSION.test(cliVersion) ? { version: cliVersion } : {}) },
    ...(pkgOf(pkg) ? { pkg: pkgOf(pkg)! } : {}),
    tart: { path: r.tart.path, present: tart, version: r.tart.version },
    softnet: r.softnet(),
    ...(macos && /^[0-9.]{1,20}$/.test(macos) ? { macos } : {}),
    disk: Number.isFinite(free) && free > 0 ? { freeGB: gb(free) } : {},
    memory: { ...(total > 0 ? { totalGB: gb(total) } : {}), ...(ramGB > 0 ? { vmBudgetGB: vmBudgetGB(ramGB) } : {}), ...(p ? { pressure: p } : {}) },
    tailscale: { state: tailscale, ...(address ? { address } : {}) },
    ...(r.direct ? { direct: r.direct() } : {}),
  };
}

// Nothing read: a Mac that couldn't read itself (tests, a fake host) still answers with what the agent knows.
export const UNREAD: MacPart = {
  launchd: { label: LABEL, state: "not loaded" }, // not copy: a state
  app: { path: "" },
  cli: { path: "" },
  tart: { path: "", present: false, version: "" },
  softnet: false,
  disk: {},
  memory: {},
  tailscale: { state: "unread" },
};

const when = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 16);

// The answer as a person reads it, one line a row: the same text in the CLI and in Taskbox's menu.
export function aboutLines(a: About): string[] {
  const l = a.launchd;
  const pad = (k: string) => k.padEnd(10);
  const install = a.install;
  const unread = say("about.unread");
  const row = (label: Extract<Id, `about.label-${string}`>, ...parts: (string | false | undefined)[]) => `  ${pad(say(label))} ${parts.filter(Boolean).join(", ")}`;
  const at = (what: string, path: string) => (path ? say("about.at", { what, path }) : what);
  const ins = a.pkg ? say("about.pkg", { version: a.pkg.version, when: when(a.pkg.at) }) : a.identity === "dev" ? say("about.dev-build") : say("about.no-receipt");
  return [
    say(a.identity === "dev" ? "about.title-dev" : "about.title", { mac: a.name, version: a.version, state: install.state }),
    row("about.label-agent", say("about.agent", { version: a.version, pid: a.pid, when: when(a.started.at), why: a.started.why })),
    row("about.label-runs-from", a.path ?? unread),
    row("about.label-launchd", `${l.label}: ${l.state}`, "pid" in l && l.pid ? say("about.pid", { pid: l.pid }) : undefined, "lastExit" in l && l.lastExit ? say(a.started.clean && (l.lastExit === "1" || l.lastExit === "75") ? "about.last-exit-restart" : "about.last-exit", { code: l.lastExit }) : undefined),
    row("about.label-app", at(a.app.version ?? say("about.not-found"), a.app.path)),
    row("about.label-cli", `${at(a.cli.version ?? say("about.not-found"), a.cli.path)}${a.cli.target ? ` -> ${a.cli.target}` : ""}`),
    row("about.label-installed", ins),
    row("about.label-tart", `${a.tart.present ? say("about.at", { what: a.tart.version, path: a.tart.path }) : say("about.tart-missing")}; ${say(a.softnet ? "about.softnet" : "about.no-softnet")}`),
    row("about.label-macos", a.macos ?? unread),
    row("about.label-disk", a.disk.freeGB !== undefined ? say("about.disk-free", { n: a.disk.freeGB }) : unread),
    row("about.label-memory", a.memory.totalGB !== undefined ? say("unit.gb", { n: a.memory.totalGB }) : unread, a.memory.vmBudgetGB !== undefined && say("about.vm-budget", { total: a.memory.vmBudgetGB, used: Math.round((a.memory.vmsGB ?? 0) * 10) / 10 }), a.memory.pressure && say("about.pressure", { pressure: a.memory.pressure })),
    row("about.label-tailscale", a.tailscale.state, a.tailscale.address),
    ...(a.direct ? [row("about.label-direct", a.direct.length ? a.direct.join(", ") : say("about.no-address"))] : []),
    ...(a.shares !== undefined ? [row("about.label-sharing", say(a.shares ? "about.shared" : "about.not-shared"))] : []),
    ...(a.telemetry ? telemetryLines(a.telemetry).map(([label, text]) => row(label, text)) : []),
    ...(a.updates ? [row("about.label-updates", !a.updates.open ? say("update.about-closed") : a.updates.said ? updateSaidText(a.updates.said, when(a.updates.said.at)) : say("update.about-none"))] : []),
  ];
}

const mb = (bytes: number) => say("unit.mb", { n: Math.round(bytes / 1e6) });
// An uptime in seconds as about says it: minutes under an hour, then hours, then days.
const span = (secs: number) => (secs < 3600 ? say("about.mins", { n: Math.floor(secs / 60) }) : secs < 86_400 ? say("about.hours", { n: Math.floor(secs / 3600) }) : say("about.days", { n: Math.floor(secs / 86_400) }));

// A few plain rows of the snapshot: taskbox's and the app's memory, the work here, and the paired Macs.
export function telemetryLines(t: Snapshot): [Extract<Id, `about.label-${string}`>, string][] {
  const p = t.process;
  const using = [
    say("about.using", { memory: mb(p.memory), cpu: Math.round(p.cpu.user + p.cpu.system), up: span(p.uptime) }),
    t.app ? say("about.using-app", { memory: mb(t.app.memory), up: span(t.app.uptime) }) : say("about.app-quiet"),
  ].join("; ");
  const active = Object.values(t.jobs.active);
  const n = (k: "pending" | "executing" | "finalizing") => active.reduce((x, a) => x + (a?.[k] ?? 0), 0);
  const e = t.jobs.ended;
  const ended = Object.values(e).reduce((x, v) => x + (v ?? 0), 0);
  const failed = (e.failure ?? 0) + (e.timeout ?? 0) + (e.error ?? 0);
  const w = t.workers;
  const paired = w.available + w.busy + w.offline;
  return [
    ["about.label-using", using],
    ["about.label-jobs", say("about.jobs", { running: n("executing") + n("finalizing"), queued: n("pending"), ended, failed })],
    ...(paired ? [["about.label-paired", say("about.paired", { reachable: w.available + w.busy, of: paired })] as [Extract<Id, `about.label-${string}`>, string]] : []),
    ...(t.export ? [["about.label-export", exportText(t.export)] as [Extract<Id, `about.label-${string}`>, string]] : []),
  ];
}

// OTLP export (telemetry.md §7): where to, when it last went, and what didn't.
export function exportText(x: ExportStatus): string {
  return [
    say("about.export-to", { url: x.endpoint }),
    x.ok ? say("about.export-ok", { time: when(x.ok) }) : say("about.export-none"),
    ...(x.failed ? [say("about.export-failed", { n: x.failures, time: when(x.failed.at), why: x.failed.why })] : []),
    ...(x.dropped ? [say("about.export-dropped", { n: x.dropped })] : []),
  ].join("; ");
}
