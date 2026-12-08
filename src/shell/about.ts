// taskbox about: what this Mac's taskbox is, read now, for a person or an agent diagnosing it. Every read is
// Apple's own tool by full path, or a file taskbox placed or read at start; nothing is changed. No key, token or secret is in it.
import { existsSync, realpathSync, statSync } from "node:fs";
import { LABEL } from "./launchagent.ts";
import type { Runner } from "./run.ts";
import { parseVmStat } from "./work/guard.ts";

// What the agent knows of itself; the rest is read from the Mac.
export interface AgentPart {
  name: string;
  version: string; // the running process's own version
  pid: number;
  started: { at: number; why: string };
  install: { state: string; version: string; previous?: string; pending?: string; updating?: string };
}

export interface MacPart {
  identity?: "dev" | "release"; // a dev build (app/build.sh KIND dev) is its own app, apart from the installed one
  path?: string; // the executable the agent runs from
  kept?: string[]; // the versions whose copy of the app is kept here, for going back or staged
  launchd: { label: string; state: string; pid?: number; lastExit?: string } | { label: string; state: "not loaded" };
  app: { path: string; version?: string };
  cli: { path: string; target?: string; version?: string };
  pkg?: { version: string; at: number };
  tart: { path: string; present: boolean; version: string };
  softnet: boolean;
  macos?: string;
  disk: { freeGB?: number }; // as Finder counts it: what's free plus what macOS can purge for it
  memory: { totalGB?: number; freeGB?: number; pressure?: "normal" | "high" | "very high" };
  tailscale: { state: string; address?: string };
}

export type About = AgentPart & MacPart;

export interface AboutReads {
  run: Runner;
  uid: number;
  exe?: string; // the file the agent runs from, as it read it at start (bin.ts)
  kept?(): Promise<string[]>; // the versions of the app's copies kept here (update/app.ts); a dev build has none
  label: string; // is.seams.taskbox.agent, or a dev build's is.seams.taskbox.dev.agent
  identity: "dev" | "release";
  app: string; // /Applications/Taskbox.app, or the dev build's own app
  cli: string; // /usr/local/bin/taskbox, or the dev build's engine
  pkgId?: string; // is.seams.taskbox; a dev build has no pkg
  tart: { path: string; version: string };
  softnet(): boolean;
  tailscale(): Promise<string>;
  address(): string | undefined;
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
  if (!text) return { label, state: "not loaded" };
  const top = text.split("\n").filter((l) => /^\t[a-z]/.test(l)).join("\n");
  const get = (k: string) => new RegExp(`^\\t${k} = (.+)$`, "m").exec(top)?.[1]?.trim();
  const pid = Number(get("pid"));
  const lastExit = get("last exit code");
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
  'ObjC.import("Foundation"); var v = Ref(); $.NSURL.fileURLWithPath("/").getResourceValueForKeyError(v, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null); String(ObjC.unwrap(v[0]))',
];

const PRESSURE = { 1: "normal", 2: "high", 4: "very high" } as const;

export async function readMac(r: AboutReads): Promise<MacPart> {
  const run = r.run;
  const [kept, launchd, appVersion, cliVersion, pkg, macos, finder, memsize, vmstat, pressure, tailscale] = await Promise.all([
    r.kept ? r.kept().catch(() => undefined) : Promise.resolve(undefined),
    out(run, ["/bin/launchctl", "print", `gui/${r.uid}/${r.label}`]),
    out(run, ["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", `${r.app}/Contents/Info.plist`]),
    existsSync(r.cli) ? out(run, [r.cli, "--version"]) : Promise.resolve(undefined),
    r.pkgId ? out(run, ["/usr/sbin/pkgutil", "--pkg-info", r.pkgId]) : Promise.resolve(undefined),
    out(run, ["/usr/bin/sw_vers", "-productVersion"]),
    out(run, FINDER_FREE),
    out(run, ["/usr/sbin/sysctl", "-n", "hw.memsize"]),
    out(run, ["/usr/bin/vm_stat"]),
    out(run, ["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]),
    r.tailscale().catch(() => "unreadable"),
  ]);
  let target: string | undefined;
  try {
    target = realpathSync(r.cli);
  } catch {}
  const free = Number(finder);
  const total = Number(memsize);
  const freeRam = vmstat ? parseVmStat(vmstat) : undefined;
  const p = PRESSURE[Number(pressure) as keyof typeof PRESSURE];
  const address = r.address();
  let tart = false;
  try {
    tart = statSync(r.tart.path).isFile();
  } catch {}
  return {
    identity: r.identity,
    ...(r.exe?.startsWith("/") ? { path: r.exe } : {}),
    ...(kept ? { kept } : {}),
    launchd: launchdOf(r.label, launchd),
    app: { path: r.app, ...(appVersion && VERSION.test(appVersion) ? { version: appVersion } : {}) },
    cli: { path: r.cli, ...(target && target !== r.cli ? { target } : {}), ...(cliVersion && VERSION.test(cliVersion) ? { version: cliVersion } : {}) },
    ...(pkgOf(pkg) ? { pkg: pkgOf(pkg)! } : {}),
    tart: { path: r.tart.path, present: tart, version: r.tart.version },
    softnet: r.softnet(),
    ...(macos && /^[0-9.]{1,20}$/.test(macos) ? { macos } : {}),
    disk: Number.isFinite(free) && free > 0 ? { freeGB: gb(free) } : {},
    memory: { ...(total > 0 ? { totalGB: gb(total) } : {}), ...(freeRam !== undefined ? { freeGB: Math.round(freeRam * 10) / 10 } : {}), ...(p ? { pressure: p } : {}) },
    tailscale: { state: tailscale, ...(address ? { address } : {}) },
  };
}

// Nothing read: a Mac that couldn't read itself (tests, a fake host) still answers with what the agent knows.
export const UNREAD: MacPart = {
  launchd: { label: LABEL, state: "not loaded" },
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
  const ins = [
    a.pkg ? `pkg ${a.pkg.version} installed ${when(a.pkg.at)}` : a.identity === "dev" ? "a dev build, built with app/build.sh" : "no pkg receipt",
    // Only a version whose copy is here: a pkg installed over an update leaves none (Installer replaced the app).
    install.previous && (!a.kept || a.kept.includes(install.previous)) ? `kept for going back: ${install.previous}` : a.kept ? "nothing kept for going back" : "",
    install.updating ? `updating: ${install.updating}` : "",
    install.pending ? `${install.pending} downloaded, waiting for no work` : "",
  ].filter(Boolean);
  return [
    `${a.name}: taskbox ${a.version}${a.identity === "dev" ? " (dev build)" : ""}, ${install.state}`,
    `  ${pad("agent")} ${a.version}, pid ${a.pid}, started ${when(a.started.at)}: ${a.started.why}`,
    `  ${pad("runs from")} ${a.path ?? "unread"}`,
    `  ${pad("launchd")} ${l.label}: ${l.state}${"pid" in l && l.pid ? `, pid ${l.pid}` : ""}${"lastExit" in l && l.lastExit ? `, last exit ${l.lastExit}` : ""}`,
    `  ${pad("app")} ${a.app.version ?? "not found"}${a.app.path ? ` at ${a.app.path}` : ""}`,
    `  ${pad("CLI")} ${a.cli.version ?? "not found"}${a.cli.path ? ` at ${a.cli.path}` : ""}${a.cli.target ? ` -> ${a.cli.target}` : ""}`,
    `  ${pad("installed")} ${ins.join("; ")}`,
    `  ${pad("Tart")} ${a.tart.present ? `${a.tart.version} at ${a.tart.path}` : "not downloaded (VM work gets it)"}; Softnet ${a.softnet ? "in place" : "not in place"}`,
    `  ${pad("macOS")} ${a.macos ?? "unread"}`,
    `  ${pad("disk")} ${a.disk.freeGB !== undefined ? `${a.disk.freeGB} GB free, as Finder counts it` : "unread"}`,
    `  ${pad("memory")} ${a.memory.totalGB !== undefined ? `${a.memory.totalGB} GB` : "unread"}${a.memory.freeGB !== undefined ? `, ${a.memory.freeGB} GB free` : ""}${a.memory.pressure ? `, pressure ${a.memory.pressure}` : ""}`,
    `  ${pad("Tailscale")} ${a.tailscale.state}${a.tailscale.address ? `, ${a.tailscale.address}` : ""}`,
  ];
}
