// What the background process reads from this Mac, with Apple's own tools by full path. Read only: every
// macOS setting is shown as a check, never changed. Tests use a fake Host.
import { readFileSync, statfsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { say } from "../copy/copy.ts";
import { realClock } from "./clock.ts";
import type { Runner } from "./run.ts";
import { namesIn, readTailnet, type StatusRead, type TailnetDeps, whoisIn } from "./tailnet.ts";
import { type Account, type CheckId, type Facts, type Offers, SKEW_MS } from "../engine/index.ts";
import type { Host } from "./agent.ts";

export const SW_VERS = "/usr/bin/sw_vers";
export const SYSCTL = "/usr/sbin/sysctl";
export const PMSET = "/usr/bin/pmset";
export const FDESETUP = "/usr/bin/fdesetup";
export const DSCL = "/usr/bin/dscl";
export const SCUTIL = "/usr/sbin/scutil";
export const OPEN = "/usr/bin/open";
// System Settings > Users & Groups, where an account is added (Apple's own pane, macOS 13 and later).
export const USERS_SETTINGS = "x-apple.systempreferences:com.apple.Users-Groups-Settings.extension";
// Asks the Mac's own time server for the offset and prints it; it sets nothing (that needs -S and root).
export const SNTP = "/usr/bin/sntp";
// The clock is read against the time server this often, not every turn: one UDP query.
export const CLOCK_EVERY_MS = 30 * 60_000;
// Tailscale's status is read this often (one tailscale status --json), not every turn: the turns between keep
// the last read. While a failed read is in doubt (below) it is read every turn instead.
export const TAILSCALE_EVERY_MS = 15_000;
// One read of Tailscale that fails, times out or isn't Running isn't Tailscale down: once it was up, this Mac
// says it's down (the tailscale check, the offline banner) only after this many reads in a row. The reads after
// a failed one come each turn (TURN_MS, 5 s), so this is down after 10 s of failing reads, as when every turn
// read it.
export const TAILSCALE_DOWN_READS = 3;
// doubt: the last read failed but it isn't down yet, so it is read again at the next turn.
export function heldUp(reads = TAILSCALE_DOWN_READS): ((running: boolean) => boolean) & { doubt(): boolean } {
  let down = 0; // reads in a row that found it not up
  let seen = false; // up at some read since this process started
  const up = (running: boolean) => {
    down = running ? 0 : down + 1;
    seen ||= running;
    return running || (seen && down < reads);
  };
  return Object.assign(up, { doubt: () => seen && down > 0 && down < reads });
}
// FileVault rarely changes: read once an hour, and announced to peers (an unlock screen looks like Offline).
export const FILEVAULT_EVERY_MS = 60 * 60_000;
// Sleep settings and memory pressure move slowly (pressure only counts after PRESSURE_MS): read once a minute.
export const SLOW_EVERY_MS = 60_000;

// fdesetup status: "FileVault is On." or "FileVault is Off."; anything else is unknown.
export const fileVaultOf = (out: string | undefined): boolean | undefined => (/^FileVault is On\b/m.test(out ?? "") ? true : /^FileVault is Off\b/m.test(out ?? "") ? false : undefined);
const GB = 1024 ** 3;
// Free space as macOS counts it, what Finder shows as "available": purgeable space macOS frees on demand
// included, which statfs leaves out. Read through Foundation with Apple's own osascript, at most once a minute.
export const OSASCRIPT = "/usr/bin/osascript";
// not copy: a script for osascript
const AVAILABLE_JS = 'ObjC.import("Foundation"); const k = $.NSURLVolumeAvailableCapacityForImportantUsageKey; String(ObjC.unwrap($.NSURL.fileURLWithPath(HOME).resourceValuesForKeysError($([k]), null).objectForKey(k)))';
export const DISK_EVERY_MS = 60_000;
// In Finder's GB (10^9 bytes). VM work needs room to pull and clone a VM: the default macOS image and a job's
// own writes. Below the hard floor any new work waits and the newest is ended, so the disk never fills.
export const DISK_VM_GB = 60;
export const DISK_HARD_GB = 10;
// Memory pressure above normal this long holds new work back (a reason, never Needs you).
export const PRESSURE_MS = 10 * 60_000;
// The root-owned setuid Softnet the pkg places, in a folder of root's only the Mac's taskbox account may open. VM
// work needs it: without it a VM could reach the LAN.
// not copy: a path
export const SOFTNET = "/Library/Application Support/Taskbox/network/softnet";
export function softnetReady(path = SOFTNET): boolean {
  try {
    const s = statSync(path);
    return s.isFile() && s.uid === 0 && (s.mode & 0o4000) !== 0;
  } catch {
    return false;
  }
}

// The time server macOS itself uses (Date & Time settings write it to /etc/ntp.conf).
export function timeServer(conf = "/etc/ntp.conf"): string {
  try {
    const s = readFileSync(conf, "utf8").match(/^\s*server\s+([A-Za-z0-9.-]{1,253})\s*$/m)?.[1];
    if (s) return s;
  } catch {}
  return "time.apple.com";
}

// sntp's answer, "+0.012345 +/- 0.011702 time.apple.com 17.253.28.45", as the offset in ms; undefined if none.
export function sntpOffsetMs(out: string | undefined): number | undefined {
  const m = out?.match(/^\s*([+-]?\d+(?:\.\d+)?)\s+\+\/-/m);
  return m ? Number(m[1]) * 1000 : undefined;
}

const read = async (run: Runner, argv: string[]): Promise<string | undefined> => {
  const r = await run(argv, { limitMs: 10_000, maxBytes: 256_000 });
  return r.code === 0 ? r.stdout.trim() : undefined;
};

// dscl . -list /Users UniqueID and GeneratedUID, as "name   value" lines: the accounts of this Mac's people, by
// UID 501 and up, leaving out macOS's own (_name, nobody) and any name a shell or path could read as more.
export function accountsOf(ids: string, guids: string): Account[] {
  const g = new Map(guids.split("\n").map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 2).map(([n, v]) => [n!, v!.toUpperCase()]));
  return ids
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .flatMap(([name, id]) => {
      const uid = Number(id);
      const guid = name ? g.get(name) : undefined;
      if (!name || !Number.isInteger(uid) || uid < 501 || name.startsWith("_") || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(name) || !guid || !/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(guid)) return [];
      return [{ uid, guid, name }];
    });
}

export interface SetupHost {
  macos(): Promise<number>;
  account(): Promise<Account | { why: string }>;
  // This Mac's people's accounts (UID 501 and up, none of macOS's own), read only, for the whole-Mac account.
  accounts(): Promise<Account[] | { why: string }>;
  // System Settings at Users & Groups, where the person adds an account (macOS asks an admin; taskbox never does).
  openUsers(): Promise<void>;
  // The account bound earlier still on this Mac, with the same GeneratedUID?
  accountGone(a: Account): Promise<boolean>;
  // This Mac's settings, read and never changed: each failed one with its fix, and each result to show plainly.
  checks(o: Offers): Promise<{ failed: string[]; shown: string[] }>;
  tailscale(): Promise<"up" | "no-app" | "not-up">;
  // Tailscale's status, read now: the tailnet's machines, for Add a Mac (macs.ts).
  tailnet?(): Promise<StatusRead>;
  // Opens Tailscale, its checked installer or its App Store page, and says what the person does there.
  installTailscale?(): Promise<string>;
  tools(o: Offers): Promise<{ state: "done" | "failed"; detail: string }>;
  // GitHub read again; progress shows a read that's met while the runners download, so an old answer isn't left up.
  // blip: it failed in a way that may pass by itself (GitHub not reached, or a server error).
  github(progress?: (r: { state: "doing"; detail: string }) => void): Promise<{ state: "done" | "waiting-on-you" | "failed"; detail: string; blip?: true }>;
  // The person accepted this Mac's approval key or handed the old one over, in the app: read it again now.
  recheckPerson?(): void;
}

// What VM work's and GitHub jobs' needs (Tart, GitHub) take on a real Mac (setup/tart.ts, setup/github.ts); tests pass fakes.
export interface SetupTools {
  tart(): Promise<{ ok: true; path: string; fetched: boolean } | { ok: false; why: string }>;
  github(progress?: (r: { state: "doing"; detail: string }) => void): Promise<{ state: "done" | "waiting-on-you" | "failed"; detail: string }>;
  tailscale?: { open(): Promise<string>; up(): void }; // setup/tailscale.ts
}

export interface RealHost extends Host, SetupHost {
  name(): Promise<string>;
  // This Mac's tailnet address at the last read: the only address taskbox answers other Macs on.
  tailnetAddress(): string | undefined;
  // How many times facts has read Tailscale: the listener follows each new read (service.ts).
  tailnetReads(): number;
}

// tailscale: where the app is, for a test (tailnet.ts); the real one by default.
export function realHost(run: Runner, home: string, offers: () => Offers, paired: () => number, now: () => number = realClock.now, softnet: () => boolean = softnetReady, tools?: SetupTools, tailscale: Omit<TailnetDeps, "run"> = {}): RealHost {
  // The macOS version and the RAM can't change while this process runs: read once, when they answer.
  let version = 0;
  const macos = async () => {
    if (!version) version = Number((await read(run, [SW_VERS, "-productVersion"]))?.split(".")[0] ?? 0) || 0;
    return version;
  };
  let memory = 0;
  const ramGB = async () => {
    if (!memory) memory = Number(await read(run, [SYSCTL, "-n", "hw.memsize"])) / GB || 0;
    return memory;
  };
  let sleepRead: { at: number; sleeps: boolean } | undefined;
  const sleeps = async () => {
    if (!sleepRead || now() - sleepRead.at >= SLOW_EVERY_MS) {
      const s = (await read(run, [PMSET, "-g"]))?.match(/^\s*sleep\s+(\d+)/m)?.[1];
      sleepRead = { at: now(), sleeps: s !== undefined && s !== "0" };
    }
    return sleepRead.sleeps;
  };
  // Free GB; statfs's lower count if osascript doesn't answer.
  let space: { at: number; free: number } | undefined;
  const freeGB = async () => {
    if (space && now() - space.at < DISK_EVERY_MS) return space.free;
    const bytes = Number(await read(run, [OSASCRIPT, "-l", "JavaScript", "-e", AVAILABLE_JS.replace("HOME", JSON.stringify(home))]));
    const s = Number.isFinite(bytes) && bytes > 0 ? undefined : statfsSync(home);
    space = { at: now(), free: Math.floor((s ? s.bavail * s.bsize : bytes) / 1e9) };
    return space.free;
  };
  const tailnet = () => readTailnet({ run, ...tailscale });
  let address: string | undefined;
  const tailnetUp = heldUp();
  // Each turn's word from Tailscale: read again every TAILSCALE_EVERY_MS, or at once while a failure is in doubt.
  let last: { at: number; t: StatusRead; up: boolean } | undefined;
  let reads = 0;
  const tailnetNow = async () => {
    if (last && now() - last.at < TAILSCALE_EVERY_MS && !tailnetUp.doubt()) return last;
    const t = await tailnet();
    const running = t.ok && t.state.running;
    address = running ? t.state.self : undefined;
    reads++;
    return (last = { at: now(), t, up: tailnetUp(running) });
  };
  let highSince: number | undefined;
  // The clock's last reading: off by more than SKEW_MS fails signed requests between Macs and Touch ID proofs.
  // No answer (offline) keeps the last reading rather than guessing.
  let clock: { at: number; off: boolean } | undefined;
  const clockOff = async () => {
    if (clock && now() - clock.at < CLOCK_EVERY_MS) return clock.off;
    const ms = sntpOffsetMs(await read(run, [SNTP, "-t", "5", timeServer()]));
    clock = { at: now(), off: ms === undefined ? (clock?.off ?? false) : Math.abs(ms) > SKEW_MS };
    return clock.off;
  };
  let fv: { at: number; on: boolean | undefined } | undefined;
  const fileVault = async () => {
    if (!fv || now() - fv.at >= FILEVAULT_EVERY_MS) fv = { at: now(), on: fileVaultOf(await read(run, [FDESETUP, "status"])) ?? fv?.on };
    return fv.on;
  };
  // kern.memorystatus_vm_pressure_level: 1 normal, 2 high, 4 very high (src/memory.ts).
  let pressureAt: number | undefined;
  const pressureHigh = async () => {
    // While it is high it is read every turn, so that it clears at once; while normal, once a minute.
    if (highSince !== undefined || pressureAt === undefined || now() - pressureAt >= SLOW_EVERY_MS) {
      pressureAt = now();
      const level = Number(await read(run, [SYSCTL, "-n", "kern.memorystatus_vm_pressure_level"]));
      if (level === 1 || !Number.isFinite(level)) highSince = undefined;
      else highSince ??= now();
    }
    return highSince !== undefined && now() - highSince >= PRESSURE_MS;
  };
  const self: RealHost = {
    tailnetAddress: () => address,
    tailnetReads: () => reads,
    async name() {
      return (await read(run, [SCUTIL, "--get", "LocalHostName"])) ?? "this-mac";
    },
    async boot() {
      return (await read(run, [SYSCTL, "-n", "kern.boottime"])) ?? "";
    },
    // A pairing ask's address, read fresh from Tailscale (asks are few: one per address at a time).
    async whois(ip) {
      const t = await tailnet();
      if (!t.ok) throw new Error(`Tailscale: ${t.why}${t.detail ? `, ${t.detail}` : ""}`);
      return whoisIn(t.state, ip);
    },
    async facts() {
      const o = offers();
      const failing: CheckId[] = [];
      // Each service waits only on the room it needs: a VM's for VM work and GitHub jobs, a margin for any.
      const free = o.vm || o.host || o.github ? await freeGB() : undefined;
      if (free !== undefined && free < DISK_HARD_GB) failing.push("disk-hard");
      else if (free !== undefined && (o.vm || o.github) && free < DISK_VM_GB) failing.push("disk");
      if ((o.vm || o.github) && (await macos()) < 26) failing.push("macos");
      if ((o.vm || o.github) && !softnet()) failing.push("softnet");
      if ((o.vm || o.host || o.github) && (await pressureHigh())) failing.push("memory");
      if (await clockOff()) failing.push("clock");
      const { t, up } = await tailnetNow();
      const running = t.ok && t.state.running;
      // Macs talk only over the tailnet: once this one is paired, it needs Tailscale up.
      if (!up && paired() > 0) failing.push("tailscale");
      const sleeping = await sleeps();
      const ram = await ramGB();
      const addresses: Record<string, boolean> = {};
      if (t.ok) for (const p of t.state.peers) if (p.address) addresses[p.address] = p.online;
      const facts: Partial<Facts> & { addresses: Record<string, boolean>; names?: Record<string, string> } = {
        ...(free !== undefined && (o.vm || o.github) ? { disk: { free, need: DISK_VM_GB } } : {}),
        ramGB: Number.isFinite(ram) ? Math.floor(ram) : 0,
        failing,
        sleeps: sleeping,
        ...(await fileVault().then((on) => (on === undefined ? {} : { fileVault: on }))),
        tailnet: { selfOnline: up, ...(running && t.state.linked === false ? { linked: false } : {}), peers: {} },
        addresses,
        ...(t.ok ? { names: namesIn(t.state) } : {}),
      };
      return facts;
    },
    macos,
    async account() {
      const u = userInfo();
      const out = await read(run, [DSCL, ".", "-read", `/Users/${u.username}`, "GeneratedUID", "UniqueID"]);
      const guid = out?.match(/GeneratedUID:\s*([0-9A-F-]{36})/i)?.[1];
      const uid = Number(out?.match(/UniqueID:\s*(\d+)/)?.[1]);
      if (!guid || uid !== u.uid) return { why: say("host.no-account-record", { user: u.username }) };
      return { uid, guid: guid.toUpperCase(), name: u.username };
    },
    async accountGone(a) {
      const out = await read(run, [DSCL, ".", "-search", "/Users", "GeneratedUID", a.guid]);
      return out === undefined || out === "";
    },
    // Only what the Mac itself needs to join. What work needs (space, Softnet, Tart) is each service's own,
    // judged every turn (facts, resumeNeeds); taskbox runs only on Apple silicon, so that needs no check.
    // FileVault is the person's choice: only what it means is shown, never a fix.
    async checks() {
      const failed: string[] = [];
      const shown: string[] = [];
      if ((await macos()) < 26) failed.push(say("check.macos-old"));
      else shown.push(say("check.macos-ok"));
      if ((await fileVault()) === true) shown.push(say("check.filevault"));
      return { failed, shown };
    },
    async accounts() {
      const ids = await read(run, [DSCL, ".", "-list", "/Users", "UniqueID"]);
      const guids = await read(run, [DSCL, ".", "-list", "/Users", "GeneratedUID"]);
      if (ids === undefined || guids === undefined) return { why: say("host.dscl-silent") };
      return accountsOf(ids, guids);
    },
    async openUsers() {
      await run([OPEN, USERS_SETTINGS], { limitMs: 10_000, maxBytes: 4_096 });
    },
    tailnet,
    async tailscale() {
      const t = await tailnet();
      const s = t.ok ? (t.state.running ? "up" : "not-up") : t.why === "no-app" ? "no-app" : "not-up";
      if (s === "up") tools?.tailscale?.up();
      return s;
    },
    async installTailscale() {
      return tools?.tailscale ? tools.tailscale.open() : say("tailscale.install");
    },
    // The pinned Tart, downloaded by hash into taskbox's own folder; Softnet is the pkg's.
    async tools() {
      if (!tools) return { state: "failed", detail: say("host.tart-unwired") };
      const t = await tools.tart();
      if (!t.ok) return { state: "failed", detail: t.why };
      if (!softnet()) return { state: "failed", detail: say("host.no-softnet") };
      return { state: "done", detail: say(t.fetched ? "host.tart-downloaded" : "host.tart-ready", { path: t.path }) };
    },
    async github(progress) {
      return tools ? tools.github(progress) : { state: "failed", detail: say("host.github-unwired") };
    },
  };
  return self;
}
