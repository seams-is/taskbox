// taskbox check, the install preflight and the loop's pre-start check.
// A check that errors counts as a failure, so a broken check never lets a VM start.
import { BUG, BUG_IF_STAYS, BUG_ROW } from "./bug.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { logMovedAt } from "./tslog.ts";
import { dirname, join, relative } from "node:path";
import { AWAY_ROWS } from "./awaychecks.ts";
import { granted } from "./workspace/screenkey.ts";
import { awayOf, type Config, DEFAULT_AWAY, GATE_SHELL, type PublicAddressSource, REMOTE_SHELL, tagOf, TAILSCALED_LABEL, type Installed, type Paths, readJson, readStateJson, sourceKeyPath, sourceOf, vmsAtMostOf } from "./config.ts";
import { readInstallId, text } from "./answers.ts";
import { adminState } from "./elevate.ts";
import { canUnlock, isAgentRole, poolProblem, readRecord, recordName, UNLOCK_UNKNOWN, uidOf, userKey } from "./accounts.ts";
import { poolNames } from "./access.ts";
import { fingerprint, trustedKey } from "./approver.ts";
import { readPin, readPoolRecord } from "./pin.ts";
import { proveActionsKey } from "./keys.ts";
import { BOX_FIX } from "./boxsettings.ts";
import { Log } from "./log.ts";
import { GitHub, type GroupRunner } from "./github.ts";
import { boxLabels } from "./settings/kinds.ts";
import { readActionsKey } from "./queue.ts";
import { readGuard, SCREEN_SHARING_PORT, tunOf } from "./guard.ts";
import { commandLinkFix, commandLinkProblem, linkTarget } from "./layout.ts";
import { switchUserHow, UPDATE_FIX } from "./state.ts";
import { readPull } from "./progress.ts";
import { DEFAULT_ENGINE, kitFor } from "./vm.ts";
import { MAX_HOLD_MS, rollbackWatchState } from "./hop.ts";
import type { Sys } from "./sys.ts";
import { fresh } from "./workspace/model.ts";
import { readStateFile } from "./workspace/pass.ts";
import { spoolProblem } from "./core/spool.ts";
import { rootStateOf } from "./core/paths.ts";
import { isObj, plain, readOwnedJson, time, writeOwnedText } from "./core/rootfile.ts";
import { socketDirProblem } from "./tssocket.ts";
import { failMode } from "./workspace/store.ts";
import { type Clock, hhmm, realClock } from "./clock.ts";
import { status as words } from "./copy/index.ts";

export type Status = "OK" | "FAIL" | "SKIP" | "WARN";

export interface Check {
  name: string;
  status: Status;
  detail: string; // what is so, or what is wrong
  fix?: string; // on a FAIL: the exact step that puts it right, apart from the detail
}

export const SHARING_PORTS = [22, 445, 548, 3283, 5000, 5900, 7000];

export interface CheckContext {
  sys: Sys;
  cfg: Config;
  paths: Paths;
  uid: number;
  serviceUid: number | undefined;
  rootUid?: number;
  vmsRunning?: number;
  downloadGB?: number;
}

type CheckFn = (c: CheckContext) => Promise<Omit<Check, "name">>;

const ok = (detail = ""): Omit<Check, "name"> => ({ status: "OK", detail });
const fail = (detail: string, fix?: string): Omit<Check, "name"> => ({ status: "FAIL", detail, ...(fix ? { fix } : {}) });

/** The listening TCP sockets in `netstat -an -p tcp` output, as "address port". */
export function tcpListeners(out: string): { address: string; port: number }[] {
  const found: { address: string; port: number }[] = [];
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (!/^tcp/.test(cols[0] ?? "") || cols.at(-1) !== "LISTEN") continue;
    const local = cols[3] ?? "";
    const dot = local.lastIndexOf(".");
    const port = Number(local.slice(dot + 1));
    if (dot > 0 && Number.isInteger(port)) found.push({ address: local.slice(0, dot), port });
  }
  return found;
}

// netstat lists every listening socket with no root and with stealth mode on. A connection to the box's own
// address proves nothing under stealth mode: it times out whether or not a port listens.
// Tailscale SSH runs inside tailscaled, so nothing listens on 22.
export const SCREEN_SHARING_FIX = words.screenSharingFix;
export async function sharingOff(c: CheckContext): Promise<Omit<Check, "name">> {
  const open: string[] = [];
  const ns = await c.sys.run("/usr/sbin/netstat", ["-an", "-p", "tcp"], { timeoutMs: 10_000 });
  if (ns.code !== 0 || !/^Proto\s/m.test(ns.stdout)) {
    // Over Tailscale SSH netstat prints nothing, not even its header, so only the service and root decide.
    if (c.uid !== 0 && c.uid !== c.serviceUid && ns.code === 0 && ns.stdout.trim() === "") return { status: "SKIP", detail: words.runAsToCheck(c.paths.service) };
    return fail(words.netstatUnread(text(ns.stderr) || words.netstatExit(ns.code, ns.stdout.trim() ? words.netstatNoTable : words.netstatNoOutput)));
  }
  const guard = readGuard(c.paths, c.sys.now(), c.rootUid ?? 0);
  const guarded = guard?.ok === true && guard.tun === tunOf(c.cfg);
  let screen = false;
  for (const l of tcpListeners(ns.stdout)) {
    if (l.port === SCREEN_SHARING_PORT) screen = true;
    else if (SHARING_PORTS.includes(l.port)) open.push(words.sharingListening(l.address, l.port));
  }
  for (const port of SHARING_PORTS) {
    const r = await c.sys.tcpProbe("127.0.0.1", port, 1500);
    if (port === SCREEN_SHARING_PORT) screen ||= r !== "refused";
    else if (r !== "refused") open.push(words.sharingProbe(port, r));
  }
  const disabled = await c.sys.run("/bin/launchctl", ["print-disabled", "system"], { timeoutMs: 10_000 });
  if (disabled.code === 0) {
    for (const svc of ["com.openssh.sshd", "com.apple.screensharing"]) {
      const m = new RegExp(`"${svc.replace(/\./g, "\\.")}" => (\\w+)`).exec(disabled.stdout);
      if (m && !/^(disabled|true)$/.test(m[1]!)) {
        if (svc === "com.apple.screensharing") screen = true;
        else open.push(words.sharingServiceEnabled(svc));
      }
    }
  }
  const airplay = open.some((o) => /:(5000|7000) /.test(o)) ? words.airplayOn(AIRPLAY_FIX) : "";
  if (open.length) return fail(words.sharingOn(open.join(", "), airplay));
  if (!screen) return ok(words.sharingNone);
  if (!c.cfg.accounts.people.length) {
    return fail(words.screenSharingNobody);
  }
  if (!guarded) return fail(words.screenSharingUnguarded(guard ? guard.detail : words.guardNotRunning, SCREEN_SHARING_FIX));
  const list = await readScreenSharingList(c);
  if (!listFine(list, c.cfg.accounts.people)) return fail(screenSharingFix(list, c.cfg.accounts.people));
  const other = await screenSharingExtras(c);
  if (other) return fail(words.screenSharingLetsIn(other));
  for (const u of c.cfg.accounts.people) {
    const a = await adminState(c.sys, u);
    if (a === "admin") return fail(words.screenSharingAdmin(u));
    if (a === "unknown") return fail(words.screenSharingAdminUnknown(u, SCREEN_SHARING_FIX));
  }
  // The admins' group, which macOS puts on the list, stays by the admin's choice, still only over Tailscale.
  return ok(words.screenSharingOnly(allowedText(c.cfg), list.group === "admins" ? words.screenSharingAdminsToo : ""));
}

const allowedText = (cfg: CheckContext["cfg"]) => cfg.accounts.people.join(" and ") || words.noUser;

// taskbox never removes what it didn't add.
export type ListView = { members: string[]; every?: boolean; group?: "admins" | "other" };

export function listFine(v: ListView, people: readonly string[]): boolean {
  if (v.every || v.group === "other") return false;
  const a = [...v.members].sort();
  const b = [...people].sort();
  return a.length === b.length && a.every((m, i) => m === b[i]);
}

export function screenSharingFix(v: ListView, people: readonly string[]): string {
  const groupName = v.group === "admins" ? words.listAdminsGroup : v.group ? words.listOtherGroup : "";
  const who = v.every ? words.listEveryUser : [...v.members, ...(groupName ? [groupName] : [])].join(" and ") || words.listNobody;
  const extra = v.members.filter((n) => !people.includes(n));
  const missing = v.every ? [] : people.filter((p) => !v.members.includes(p));
  const steps: string[] = [];
  if (missing.length || v.every) steps.push(words.listUpdateStep);
  const off = [...(v.group === "other" ? [words.listTheGroup] : []), ...extra];
  if (off.length) steps.push(words.listRemoveStep(off.join(" and "), off.length === 1 ? words.listLeavesOne : words.listLeavesMany));
  return words.screenSharingOnFor(who, steps.join(". "));
}

// A VNC password, or asking whoever is at the screen, lets any tailnet device in with no account.
// macOS keeps both in com.apple.RemoteManagement and com.apple.VNCSettings.txt, readable without root.
export async function screenSharingExtras(c: CheckContext): Promise<string | undefined> {
  if (existsSync(c.paths.vncPassword)) return words.extrasVncPassword;
  // A file taskbox can't read counts as both on.
  if (!existsSync(c.paths.rmPlist)) return undefined;
  const r = await c.sys.run("/usr/bin/plutil", ["-extract", "VNCLegacyConnectionsEnabled", "raw", "-o", "-", "--", c.paths.rmPlist], { timeoutMs: 5_000 });
  const q = await c.sys.run("/usr/bin/plutil", ["-extract", "ScreenSharingReqPermEnabled", "raw", "-o", "-", "--", c.paths.rmPlist], { timeoutMs: 5_000 });
  const on = (x: { code: number; stdout: string; stderr: string }): boolean | "unknown" =>
    x.code === 0 ? /^(true|1|yes)$/i.test(x.stdout.trim()) : /No value at that key path|Could not extract value/i.test(x.stderr) ? false : "unknown";
  const vnc = on(r);
  const ask = on(q);
  if (vnc === "unknown" || ask === "unknown") return words.extrasUnreadable;
  if (vnc) return words.extrasVncPassword;
  if (ask) return words.extrasAsksPermission;
  return undefined;
}

// macOS keeps the list in the com.apple.access_screensharing group; with no group, every user may.
// A nested group, such as Administrators, counts as more than the list.
export async function readScreenSharingList(c: CheckContext): Promise<ListView> {
  const r = await c.sys.run("/usr/bin/dscl", [".", "-read", "/Groups/com.apple.access_screensharing", "GroupMembership", "NestedGroups"], { timeoutMs: 10_000 });
  if (r.code !== 0) return { members: [], every: true };
  const members = (/^GroupMembership:(.*)$/m.exec(r.stdout)?.[1] ?? "").trim().split(/\s+/).filter(Boolean).sort();
  const nested = /^NestedGroups:(.*)$/m.exec(r.stdout)?.[1]?.trim();
  const group = nested ? (nested.split(/\s+/).every((g) => g === "ABCDEFAB-CDEF-ABCD-EFAB-CDEF00000050") ? "admins" : "other") : undefined;
  return { members, ...(group ? { group } : {}) };
}

export const FIREWALL_FIX = words.firewallFix;
export const AIRPLAY_FIX = words.airplayFix;

async function firewall(c: CheckContext): Promise<Omit<Check, "name">> {
  const fw = "/usr/libexec/ApplicationFirewall/socketfilterfw";
  const g = await c.sys.run(fw, ["--getglobalstate"], { timeoutMs: 10_000 });
  const s = await c.sys.run(fw, ["--getstealthmode"], { timeoutMs: 10_000 });
  const on = (t: string) => /(enabled|is on)/i.test(t) && !/(disabled|is off)/i.test(t);
  if (g.code !== 0 || !on(g.stdout)) return fail(words.firewallOff(FIREWALL_FIX));
  if (s.code !== 0 || !on(s.stdout)) return fail(words.stealthOff(FIREWALL_FIX));
  return ok(words.firewallOn);
}

export const FILEVAULT_FIX = words.fileVaultFix;
async function fileVault(c: CheckContext): Promise<Omit<Check, "name">> {
  const r = await c.sys.run("/usr/bin/fdesetup", ["isactive"], { timeoutMs: 10_000 });
  if (r.stdout.trim() === "true") return ok(words.fileVaultOn);
  return awayOf(c.cfg).restartPlan === "filevault-off" ? ok(words.fileVaultOffByPlan) : fail(FILEVAULT_FIX);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// A folder this user may not read, such as Softnet's, is undefined, so another account's check can compare the rest.
function namesIn(dir: string, base: string): string[] | undefined {
  try {
    return readdirSync(dir);
  } catch (e) {
    if (dir !== base && (e as NodeJS.ErrnoException).code === "EACCES") return undefined;
    throw e;
  }
}

export function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  const names = namesIn(dir, base);
  if (!names) return [`${relative(base, dir)}/`];
  for (const name of names) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p));
  }
  return out.filter((f) => f !== "installed.json" && f !== "install.json").sort();
}

export function listDirs(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of namesIn(dir, base) ?? []) {
    const p = join(dir, name);
    if (lstatSync(p).isDirectory()) out.push(relative(base, p), ...listDirs(p, base));
  }
  return out;
}

export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of listFiles(dir)) {
    const st = lstatSync(join(dir, f));
    out[f] = f.endsWith("/") ? "closed" : st.isSymbolicLink() ? "link" : sha256File(join(dir, f));
  }
  return out;
}

export function treeProblem(dir: string, files: Record<string, string>, rootUid = 0): string | undefined {
  const now = hashTree(dir);
  const bad = [...new Set([...Object.keys(files), ...Object.keys(now)])].filter((f) => files[f] !== now[f]);
  if (bad.length) return words.changedSinceInstall(bad.slice(0, 5).join(", "));
  for (const f of ["", ...listDirs(dir), ...listFiles(dir), "installed.json"]) {
    const st = lstatSync(join(dir, f));
    if (st.uid !== rootUid || (st.mode & 0o022) !== 0) return words.notRootOwned(f || dir);
  }
  return undefined;
}

async function filesMatch(c: CheckContext): Promise<Omit<Check, "name">> {
  const dir = linkTarget(c.paths.opt);
  if (!dir && lstatSync(c.paths.opt).isDirectory()) return fail(words.updateNotFinishedFix(LINK_FIX));
  if (!dir || lstatSync(c.paths.opt).uid !== 0) return fail(words.optNotRootsLink(c.paths.opt));
  const inst = readJson<Installed>(join(dir, "installed.json"));
  const now = hashTree(dir);
  const want = Object.keys(inst.files).sort();
  const have = Object.keys(now);
  // Left to the loop's own check, which runs as the service before every VM. Closed to the service, it fails.
  const closed = c.uid === c.serviceUid ? [] : have.filter((f) => f.endsWith("/"));
  const bad = [...new Set([...want, ...have])].filter((f) => !closed.some((dir) => f.startsWith(dir)) && inst.files[f] !== now[f]);
  if (bad.length) return fail(words.changedSinceInstall(bad.slice(0, 5).join(", ")));
  for (const f of ["", ...listDirs(dir), ...listFiles(dir), "installed.json"]) {
    const st = lstatSync(join(dir, f));
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) return fail(words.notRootOwned(f || dir));
  }
  return ok(words.commitIs(inst.commit.slice(0, 7)));
}

async function appKey(c: CheckContext): Promise<Omit<Check, "name">> {
  if (c.uid !== 0 && c.uid !== c.serviceUid) return { status: "SKIP", detail: words.runAsToCheck(c.paths.service) };
  const st = statSync(c.paths.key);
  if (st.uid !== c.serviceUid) return fail(words.appKeyNotOwned(c.paths.service));
  if ((st.mode & 0o777) !== 0o600) return fail(words.appKeyNotMode600);
  return ok(words.appKeyOk(c.paths.service));
}

// Each VM running may still write its whole floor, so minFreeDiskGB counts for this VM and each one running.
// A pull that stops starts again, so a partial download counts for nothing.
export function diskNeed(c: CheckContext, partialBytes?: number, notHeld = false): { needGB: number; imageGB: number } {
  const pull = readPull(c.paths.pull);
  const name = c.cfg.imageName ?? c.cfg.image.split("@")[0]!;
  const mine = pull?.ref === undefined ? pull?.image === name : pull.ref === c.cfg.image;
  const held = !notHeld && mine && pull?.state === "ready";
  const done = held ? 0 : partialBytes !== undefined ? partialBytes / 1e9 : 0;
  const imageGB = held ? 0 : Math.max(0, Math.ceil((c.cfg.imageGB ?? 0) - done));
  const vms = 1 + Math.max(0, Math.floor(c.vmsRunning ?? 0));
  return { needGB: c.cfg.minFreeDiskGB * vms + imageGB + Math.max(0, c.downloadGB ?? 0), imageGB };
}

// Softnet lets a VM reach any public address, and the box's own reaches the router from inside the home, so
// the loop blocks it. Every distinct address is blocked, since two WAN links or a carrier NAT can give two.
// An answer counts only as one IPv4 address on a line of its own, over checked TLS.
export const ADDRESS_SOURCES: Record<PublicAddressSource, { url: string; parse: (body: string) => string | null }> = {
  // The URL names Cloudflare's IP, so no DNS answer can send the read elsewhere.
  "cloudflare-trace": { url: "https://1.1.1.1/cdn-cgi/trace", parse: (b) => ipv4(/^ip=([0-9.]+)$/m.exec(b)?.[1]) },
  ipify: { url: "https://api.ipify.org", parse: (b) => ipv4(/^([0-9.]+)\n?$/.exec(b)?.[1]) },
};

function ipv4(s: string | undefined): string | null {
  const m = s ? /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s) : null;
  if (!m || m.slice(1).some((o) => Number(o) > 255)) return null;
  return m.slice(1).map((o) => String(Number(o))).join(".");
}

export async function publicAddresses(sys: Sys, names: readonly PublicAddressSource[] = DEFAULT_AWAY.publicAddress): Promise<{ addresses: string[]; answered: PublicAddressSource[] }> {
  const got = await Promise.all(
    names.map(async (n) => {
      try {
        const res = await sys.fetch(ADDRESS_SOURCES[n].url, { signal: sys.timeout(10_000) });
        if (!res.ok) return null;
        const ip = ADDRESS_SOURCES[n].parse(await res.text());
        return ip ? { n, ip } : null;
      } catch {
        return null;
      }
    }),
  );
  const ok = got.filter((g): g is { n: PublicAddressSource; ip: string } => !!g);
  return { addresses: [...new Set(ok.map((g) => g.ip))], answered: ok.map((g) => g.n) };
}

export const PUBLIC_FIX = words.publicFix;

async function publicAddress(c: CheckContext): Promise<Omit<Check, "name">> {
  const names = awayOf(c.cfg).publicAddress;
  const each = await Promise.all(names.map(async (n) => ({ n, ip: (await publicAddresses(c.sys, [n])).addresses[0] })));
  const got = each.filter((e) => e.ip);
  if (!got.length) return fail(words.publicNoAnswer(PUBLIC_FIX, names.join(" and ")));
  const full = c.uid === 0 || (c.serviceUid !== undefined && c.uid === c.serviceUid);
  const said = each.map((e) => (e.ip ? words.publicSaid(e.n, full ? e.ip : words.anAddress) : words.publicDidntAnswer(e.n))).join("; ");
  const n = new Set(got.map((e) => e.ip)).size;
  return ok(words.publicBlocked(said, n > 1 ? words.publicBoth : words.publicIt));
}

export async function freeGB(sys: Sys): Promise<number | undefined> {
  const r = await sys.run("/bin/df", ["-Pk", "/System/Volumes/Data"], { timeoutMs: 10_000 });
  const kb = Number(r.stdout.trim().split("\n").pop()?.split(/\s+/)[3]);
  return r.code === 0 && Number.isFinite(kb) ? Math.floor((kb * 1024) / 1e9) : undefined;
}

const VM_SLOTS = new Set(["starting a VM", "waiting for a job", "running a job", "proving Linux", "cleaning up", "baking tools"]);
export function busySlots(loopState: string): number {
  const slots = readStateJson<{ slots?: unknown }>(loopState)?.slots;
  if (!slots || typeof slots !== "object" || Array.isArray(slots)) return 0;
  return Object.values(slots).filter((s) => !!s && typeof s === "object" && VM_SLOTS.has((s as { slot?: unknown }).slot as string)).length;
}

export const ROOM_FIX = words.roomFix;

async function freeDisk(c: CheckContext): Promise<Omit<Check, "name">> {
  const gb = await freeGB(c.sys);
  if (gb === undefined) return fail(words.freeDiskUnread);
  const slots = vmsAtMostOf(c.cfg);
  const running = c.vmsRunning ?? Math.min(busySlots(c.paths.loopState), slots - 1);
  const { needGB, imageGB } = diskNeed({ ...c, vmsRunning: running });
  const room = running ? words.roomForRunning(c.cfg.minFreeDiskGB, running) : words.roomToWorkIn(c.cfg.minFreeDiskGB);
  const why = imageGB ? words.roomPlusImage(room, imageGB) : room;
  return gb >= needGB ? ok(words.freeDiskOk(gb, needGB)) : fail(words.freeDiskShort(gb, needGB, why, ROOM_FIX));
}

// A user who switched out keeps their loginwindow and their apps keep their memory, so they still count.
export function consoleUsers(who: string, except: string): string[] {
  const names = new Set<string>();
  for (const line of who.split("\n")) {
    const [user, tty] = line.trim().split(/\s+/);
    if (tty === "console" && user && user !== except) names.add(user.replace(/[^a-z0-9._-]/gi, "").slice(0, 32));
  }
  return [...names].filter(Boolean).sort();
}

export function sessionOwners(ps: string, ids: string): string[] {
  // A shared ID never hides a session.
  const byId = new Map<string, string[]>();
  for (const l of ids.split("\n")) {
    const [n, id] = l.trim().split(/\s+/);
    if (n && id && /^\d+$/.test(id)) byId.set(id, [...(byId.get(id) ?? []), n]);
  }
  const names = new Set<string>();
  for (const l of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(l);
    if (!m || m[1] === "0" || !/(^|\/)loginwindow$/.test(m[2]!.trim())) continue;
    for (const n of byId.get(m[1]!) ?? []) names.add(n.replace(/[^a-z0-9._-]/gi, "").slice(0, 32));
  }
  return [...names].filter(Boolean).sort();
}

export const OUTSIDE_CALL_MS = 5_000;

export async function loginSessions(sys: Sys): Promise<{ users: string[]; known: boolean; seenBy: Record<string, string> }> {
  const run = (cmd: string, args: string[]) => sys.run(cmd, args, { timeoutMs: OUTSIDE_CALL_MS }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  const [ps, ids, who] = await Promise.all([run("/bin/ps", ["-axo", "uid=,comm="]), run("/usr/bin/dscl", [".", "-list", "/Users", "UniqueID"]), run("/usr/bin/who", [])]);
  const known = ps.code === 0 && ids.code === 0;
  const seenBy: Record<string, string> = {};
  for (const u of known ? sessionOwners(ps.stdout, ids.stdout) : []) seenBy[u] = "loginwindow";
  for (const u of who.code === 0 ? consoleUsers(who.stdout, "") : []) seenBy[u] = seenBy[u] ? `${seenBy[u]} and who` : "who";
  return { users: Object.keys(seenBy).sort(), known, seenBy };
}

export async function serviceAway(sys: Sys, service: string): Promise<boolean> {
  const s = await loginSessions(sys).catch(() => undefined);
  return s?.known === true && !s.users.includes(service);
}

// The update's proof needs the loop's beat, so with no session taskbox update refuses before its yes.
export const updateAwayLine = (s: string) =>
  words.updateAway(s, switchUserHow(s).join("\n"));

export async function otherLogins(sys: Sys, ...except: string[]): Promise<string[]> {
  return (await loginSessions(sys)).users.filter((u) => !except.includes(u));
}

// Fails closed: a table that can't be read counts as on.
export async function screenSharingSeen(sys: Sys): Promise<boolean | null> {
  const ns = await sys.run("/usr/sbin/netstat", ["-an", "-p", "tcp"], { timeoutMs: 10_000 }).catch(() => undefined);
  if (!ns || ns.code !== 0 || !/^Proto\s/m.test(ns.stdout)) return null;
  if (tcpListeners(ns.stdout).some((l) => l.port === SCREEN_SHARING_PORT)) return true;
  const probe = await sys.tcpProbe("127.0.0.1", SCREEN_SHARING_PORT, 1500).catch(() => "error" as const);
  return probe === "refused" ? false : probe === "open" ? true : null;
}

export async function screenSharingOn(sys: Sys): Promise<boolean> {
  const ns = await sys.run("/usr/sbin/netstat", ["-an", "-p", "tcp"], { timeoutMs: 10_000 }).catch(() => undefined);
  if (!ns || ns.code !== 0 || !/^Proto\s/m.test(ns.stdout)) return true;
  if (tcpListeners(ns.stdout).some((l) => l.port === SCREEN_SHARING_PORT)) return true;
  return (await sys.tcpProbe("127.0.0.1", SCREEN_SHARING_PORT, 1500)) !== "refused";
}

// Only the service and root see the names. Anyone else sees counts.
export async function otherUsers(c: CheckContext): Promise<Omit<Check, "name">> {
  const list = await c.sys.run("/usr/bin/dscl", [".", "-list", "/Users", "UniqueID"], { timeoutMs: 10_000 });
  if (list.code !== 0) return fail(words.usersUnlisted);
  const users = list.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter(([n, id]) => n && Number(id) >= 501 && n !== c.paths.service).map(([n]) => n!.replace(/[^a-z0-9._-]/gi, "").slice(0, 32));
  const adm = await c.sys.run("/usr/bin/dscl", [".", "-read", "/Groups/admin", "GroupMembership"], { timeoutMs: 10_000 });
  const admins = new Set(adm.stdout.replace(/^GroupMembership:/, "").trim().split(/\s+/));
  const on = await otherLogins(c.sys, c.paths.service);
  if (c.uid !== 0 && c.uid !== c.serviceUid) {
    const n = (k: number, what: string) => words.countOf(k, what, k === 1 ? "" : "s");
    const a = users.filter((u) => admins.has(u)).length;
    return ok(users.length ? words.usersSummary(n(users.length, words.wordUser), n(a, words.wordAdmin), users.length - a, on.filter((u) => users.includes(u)).length) : words.none);
  }
  return ok(users.map((u) => words.userDetail(u, admins.has(u) ? words.kindAdmin : words.kindStandard, on.includes(u) ? words.userLoggedIn : "")).join("; ") || words.none);
}

export const unlockFix = (s: string) => words.unlockFix(s);

export async function serviceUnlocksDisk(c: CheckContext): Promise<Omit<Check, "name">> {
  const fv = await c.sys.run("/usr/bin/fdesetup", ["isactive"], { timeoutMs: 10_000 });
  if (fv.stdout.trim() !== "true") return { status: "SKIP", detail: words.unlockFileVaultOff };
  const s = c.paths.service;
  const UNLOCK_FIX = unlockFix(s);
  const id = await c.sys.run("/usr/bin/dscl", [".", "-read", `/Users/${s}`, "GeneratedUID"], { timeoutMs: 10_000 });
  const uuid = /GeneratedUID:\s*([0-9A-F-]{36})/i.exec(id.stdout)?.[1]?.toUpperCase();
  if (!uuid) return fail(words.unlockIdUnread(s, UNLOCK_FIX));
  const users = await c.sys.run("/usr/sbin/diskutil", ["apfs", "listCryptoUsers", "/"], { timeoutMs: 10_000 });
  if (users.code !== 0) return fail(words.unlockUnknown(UNLOCK_UNKNOWN, UNLOCK_FIX));
  return users.stdout.toUpperCase().includes(uuid)
    ? ok(words.unlockOk(s))
    : fail(words.unlockNot(s, UNLOCK_FIX));
}

// Never failed for VMs: the sharing row fails them while Screen Sharing is on without the guard.
export async function guardRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const g = readGuard(c.paths, c.sys.now(), c.rootUid ?? 0);
  if (!g) return fail(words.guardRowNotRunning(BUG_IF_STAYS));
  if (!g.ok || g.tun !== tunOf(c.cfg)) return fail(words.guardRowNotWorking(g.ok ? words.guardSetFor(g.tun) : g.detail, BUG_IF_STAYS));
  const gone = g.missingAt !== undefined && c.sys.now() - g.missingAt < 24 * 3600_000;
  const start = readStateJson<{ vmStartGuard?: { rulesWentMissing?: boolean } }>(c.paths.loopState)?.vmStartGuard;
  if (!gone) return ok(g.detail);
  return ok(words.guardRulesWentMissing(g.detail, new Date(g.missingAt!).toISOString().slice(11, 16), start?.rulesWentMissing ? words.whileAVmStarted : ""));
}

export async function boxSettingsRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const passed = c.cfg.boxIgnored?.length ? words.boxPassedOver(c.cfg.boxIgnored.join(", ")) : undefined;
  if (c.cfg.boxProblem) return fail(words.boxSetAside(c.paths.boxSettings, c.cfg.boxProblem, BOX_FIX, passed ? ` ${passed[0]!.toUpperCase()}${passed.slice(1)}.` : ""));
  if (passed) return { status: "WARN", detail: passed };
  const keys = c.cfg.boxKeys ?? [];
  return ok(keys.length ? words.boxSets(c.paths.boxSettings, keys.join(", ")) : words.boxSetsNone);
}

export function asSentences(lines: readonly string[]): string {
  return lines.map((l) => l.charAt(0).toUpperCase() + l.slice(1)).join(". ");
}

// JIT runners carry exactly the labels they were made with.
export function runnerProblems(runners: readonly GroupRunner[], prefix: string, labels: readonly string[]): string[] {
  const allowed = new Set(labels.map((l) => l.toLowerCase()));
  const shown = (s: string) => s.replace(/[^\x20-\x7e]/g, "").slice(0, 60);
  const out: string[] = [];
  for (const r of runners) {
    if (!r.name.startsWith(`${prefix}-`)) {
      out.push(words.runnerNotMade(shown(r.name)));
      continue;
    }
    const other = r.labels.filter((l) => !allowed.has(l.toLowerCase()));
    if (other.length) out.push(words.runnerLabel(shown(r.name), other.map(shown).join(", ")));
  }
  return out;
}

export async function runnerGroupRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const v3 = await import("./rows/connect.ts");
  if (v3.keeperHere(c)) return v3.runnerGroupRow(c);
  if (c.uid !== (c.rootUid ?? 0) && c.uid !== c.serviceUid) return { status: "SKIP", detail: words.runAsToCheck(c.paths.service) };
  let pem: string;
  try {
    pem = readFileSync(c.paths.key, "utf8");
  } catch {
    return { status: "SKIP", detail: words.appKeyUnreadable };
  }
  const log = new Log();
  log.secret(pem);
  const gh = new GitHub(c.sys, c.cfg, pem, log);
  let problems: string[];
  try {
    const token = await gh.token("runners");
    problems = runnerProblems(await gh.groupRunners(token, await gh.runnerGroupId(token)), c.cfg.runnerNamePrefix, boxLabels(c.cfg));
  } catch (e) {
    return fail(words.runnerGroupUnasked(String((e as Error).message).replace(/[^\x20-\x7e]/g, "").slice(0, 80)));
  }
  if (problems.length) return fail(asSentences(problems));
  return ok(words.runnerGroupOk);
}

export async function sourceAppRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const v3 = await import("./rows/connect.ts");
  if (v3.keeperHere(c)) return v3.sourceAppRow(c);
  const src = sourceOf(c.cfg);
  if (src.type !== "github-actions") return { status: "SKIP", detail: words.noSourceApp };
  if (c.uid !== (c.rootUid ?? 0) && c.uid !== c.serviceUid) return { status: "SKIP", detail: words.runAsToCheck(c.paths.service) };
  const pem = readActionsKey(c.paths.actionsKeyDir, sourceKeyPath(c.paths, src.appId), c.serviceUid, c.rootUid ?? 0);
  if (!pem) return { status: "SKIP", detail: words.sourceKeyMissing };
  const proof = await proveActionsKey({ sys: c.sys, log: new Log() }, c.cfg, pem, src.appId).catch((e: unknown) => ({ why: words.githubUnasked(String((e as Error).message).slice(0, 60)), grew: false }));
  if (!proof) return ok(words.sourceAppOk(src.app ?? words.appNamed(src.appId), src.repos[0]!));
  return fail(proof.grew ? words.sourceAppGrew(proof.why) : words.sourceAppFailed(proof.why));
}

export async function serviceRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const u = c.paths.service;
  const id = await c.sys.run("/usr/bin/id", ["-u", u], { timeoutMs: 10_000 });
  if (id.code !== 0) return fail(words.serviceMissing(u));
  const a = await adminState(c.sys, u);
  if (a === "admin") return fail(words.serviceIsAdmin(u));
  if (a === "unknown") return fail(words.adminUnknown(u, BUG));
  return ok(words.serviceOk(u));
}

// taskbox never makes or changes them, so each fix is the admin's or a PR's.
export async function peopleRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const people = c.cfg.accounts.people;
  if (!people.length) return ok(words.peopleNone);
  for (const p of people) {
    if ((await uidOf(c.sys, p)) === undefined) return fail(words.personMissing(p));
    const real = await recordName(c.sys, p);
    if (real !== undefined && real !== p) return fail(words.personSpelled(p, real));
    const a = await adminState(c.sys, p);
    if (a === "admin") return fail(words.personIsAdmin(p));
    if (a === "unknown") return fail(words.adminUnknown(p, BUG));
  }
  return ok(words.peopleOk(people.join(" and ")));
}

// A standard user with taskbox's shell and a read-only home, so a session can read the box and change nothing else.
// What a user may read of the agent differs: dscl shows ShadowHashData to root alone, a folder in the home may be
// another's to open, and diskutil's list of who unlocks the disk can fail for an account at no screen, as the agent
// is under Tailscale SSH. So root's view is the answer: the guard writes it each few minutes (keeping pass), and every
// other reader, the agent and an admin alike, reads that same answer.
export const AGENT_ROW_EVERY_MS = 5 * 60_000;
export const AGENT_ROW_FRESH_MS = 15 * 60_000;
export const agentRowFile = (p: Pick<Paths, "installId">) => join(rootStateOf(p).dir, "agent-row.json");
type AgentRowRecord = { v: 1; at: number; agent: string; status: Status; detail: string; fix?: string };
const STATUSES: readonly Status[] = ["OK", "FAIL", "SKIP", "WARN"];
const line = (v: unknown): v is string => typeof v === "string" && v.length <= 600 && !/[\x00-\x1f\x7f]/.test(v);

function parseAgentRow(v: unknown): AgentRowRecord | string {
  if (!isObj(v) || v.v !== 1 || !time(v.at) || !plain(v.agent, 32) || !STATUSES.includes(v.status as Status) || !line(v.detail) || (v.fix !== undefined && !line(v.fix))) return words.agentRowBad;
  return { v: 1, at: v.at, agent: v.agent, status: v.status as Status, detail: v.detail, ...(typeof v.fix === "string" ? { fix: v.fix } : {}) };
}

export function readAgentRow(p: Pick<Paths, "installId">, rootUid = 0) {
  return readOwnedJson(agentRowFile(p), { owner: rootUid, max: 4096 }, parseAgentRow);
}

// The guard's: root's view of the agent row, at 644 in root's state folder.
export async function writeAgentRow(c: CheckContext, chown: (path: string, uid: number, gid: number) => void): Promise<void> {
  const u = c.paths.agent;
  if (u === undefined) return;
  const r = await agentRowAsRoot({ ...c, uid: 0 });
  const rec: AgentRowRecord = { v: 1, at: c.sys.now(), agent: u, status: r.status, detail: r.detail.slice(0, 600), ...(r.fix ? { fix: r.fix.slice(0, 600) } : {}) };
  writeOwnedText(agentRowFile(c.paths), `${JSON.stringify(rec)}\n`, { mode: 0o644, owner: c.rootUid ?? 0, chown });
}

export async function agentRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const u = c.paths.agent;
  if (u === undefined || c.paths.agentHome === undefined) return { status: "SKIP", detail: words.agentNotNamed };
  if (c.uid === 0) return agentRowAsRoot(c);
  const r = readAgentRow(c.paths, c.rootUid ?? 0);
  if (r.kind === "ok" && r.value.agent === u && c.sys.now() - r.value.at <= AGENT_ROW_FRESH_MS && r.value.at <= c.sys.now() + 60_000) {
    const { status, detail, fix } = r.value;
    return { status, detail, ...(fix ? { fix } : {}) };
  }
  // Before the guard's first look the account may not be there yet, which any reader sees alike.
  if ((await uidOf(c.sys, u)) === undefined && !existsSync(c.paths.accountsRecord)) return { status: "SKIP", detail: words.agentNotMadeYet(u) };
  return fail(words.agentRowStale(u, AGENT_ROW_FRESH_MS / 60_000), words.agentRowStaleFix(BUG_IF_STAYS));
}

async function agentRowAsRoot(c: CheckContext): Promise<Omit<Check, "name">> {
  const u = c.paths.agent;
  if (u === undefined || c.paths.agentHome === undefined) return { status: "SKIP", detail: words.agentNotNamed };
  const id = await c.sys.run("/usr/bin/id", ["-u", u], { timeoutMs: 10_000 });
  if (id.code !== 0) {
    if (existsSync(c.paths.accountsRecord)) return fail(words.agentMissing(u), words.agentMissingFix(u));
    return { status: "SKIP", detail: words.agentNotMadeYet(u) };
  }
  const a = await adminState(c.sys, u);
  if (a === "admin") return fail(words.agentIsAdmin(u), words.agentIsAdminFix(u));
  if (a === "unknown") return fail(words.adminUnknown(u, BUG));
  // An account taskbox hasn't taken, as v2's agent before v3.0.0-rc.8: every other step waits on that one.
  const m = existsSync(c.paths.accountsRecord) ? readRecord(c.paths.accountsRecord).made[u] : undefined;
  if (existsSync(c.paths.accountsRecord) && !(m && isAgentRole(m.role) && String(m.uid) === id.stdout.trim())) return fail(words.agentNotTaken(u), words.agentNotTakenFix(u));
  const read = (key: string) => userKey(c.sys, u, key);
  // No way in but Tailscale SSH: off the login window, no password, and off the disk's unlock list.
  // ShadowHashData reads as there only to root, so another user's check reads AuthenticationAuthority alone.
  if (!/^(1|YES)$/i.test((await read("IsHidden")) ?? "")) return fail(words.agentShowsOnLogin(u), words.agentShowsOnLoginFix(u));
  if (typeof (await read("AuthenticationAuthority")) === "string" || (c.uid === 0 && (await read("ShadowHashData")) !== undefined)) return fail(words.agentHasPassword(u), words.agentHasPasswordFix(u));
  const unlock = await canUnlock(c.sys, u);
  if (unlock === "unknown") return fail(words.agentUnlockUnknown(UNLOCK_UNKNOWN, u, BUG));
  if (unlock === "yes") return fail(words.agentCanUnlock(u), words.agentCanUnlockFix(u));
  const shell = await read("UserShell");
  if (shell !== REMOTE_SHELL) return fail(words.agentShell(u), words.agentShellFix(u));
  const home = await read("NFSHomeDirectory");
  if (home !== c.paths.agentHome) return fail(words.agentHome(u, c.paths.agentHome), words.agentHomeFix(u));
  const why = homeProblem(home, c.rootUid ?? 0);
  if (why) return fail(words.agentHomeProblem(why, u), words.agentHomeProblemFix);
  return ok(words.agentOk(u));
}

// Trusted only when it is the key the box pinned at its own screen.
export async function approverRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const key = c.cfg.approverKey; // not trust: shown, and compared through trustedKey below
  if (key === undefined) return { status: "SKIP", detail: words.approverNotNamed };
  const pin = readPin(c.paths.approverPin, c.rootUid ?? 0);
  if (trustedKey(key, pin) !== undefined) return ok(words.approverOk(fingerprint(key)));
  const at = words.approverAt;
  if (pin.state === "none") return fail(words.approverNotPinned(fingerprint(key), at));
  if (pin.state === "cleared") return fail(words.approverCleared(at));
  if (pin.state === "bad") return fail(words.approverBad);
  return fail(words.approverOther(fingerprint(key), fingerprint(pin.key), at));
}

export async function poolRow(c: CheckContext): Promise<Omit<Check, "name">> {
  if (c.cfg.approverKey === undefined /* not trust: whether to look at all */) return { status: "SKIP", detail: words.poolNoApprover };
  const names = poolNames(c.cfg.accounts);
  const rec = readPoolRecord(c.paths.poolRecord, c.rootUid ?? 0);
  const ws = readStateFile(c.paths.workspaces, c.rootUid ?? 0);
  const screens = granted(ws.kind === "ok" ? ws.state : undefined);
  for (const name of names) {
    const why = await poolProblem(c.sys, rec, c.paths, name, name, GATE_SHELL, c.uid === 0, c.rootUid ?? 0, undefined, screens.has(name));
    if (why) return fail(why);
  }
  return ok(words.poolOk(names.join(", "), names.length === 1 ? words.poolOneUser : words.poolManyUsers));
}

// Root's state, fresh, with the pf anchor reading back as loaded; the spool the agent account's at mode 700.
export async function fenceRow(c: CheckContext): Promise<Omit<Check, "name">> {
  if (c.cfg.approverKey === undefined /* not trust: whether to look at all */) return { status: "SKIP", detail: words.approverNotNamed };
  const root = c.rootUid ?? 0;
  const r = readStateFile(c.paths.workspaces, root);
  if (r.kind === "missing") return fail(words.fenceNoState);
  if (r.kind !== "ok") return fail(failMode(r).check ?? words.fenceUnreadable);
  if (!fresh(r.state, c.sys.now())) return fail(words.fenceStale);
  const moved = movedStates(c.paths.workspaces);
  if (moved.length) return fail(words.fenceMoved(moved.join(", ")));
  if (!r.state.fence) return fail(words.fenceNotChecked);
  if (!r.state.fence.ok) return fail(words.fenceNotOk(r.state.fence.why));
  const agent = c.cfg.accounts.agent;
  const uid = agent !== undefined ? readRecord(c.paths.accountsRecord).made[agent]?.uid : undefined;
  const spool = uid === undefined ? words.fenceAgentNotOurs : spoolProblem(rootStateOf(c.paths).agentSpool, uid, root);
  if (spool) return fail(words.fenceSpool(spool));
  return ok(words.fenceOk(r.state.fence.why));
}

export function movedStates(state: string): string[] {
  try {
    const base = `${state.split("/").pop()}.bad-`;
    return readdirSync(dirname(state))
      .filter((f) => f.startsWith(base) && /^\d{1,16}$/.test(f.slice(base.length)))
      .sort()
      .slice(-3)
      .map((f) => join(dirname(state), f));
  } catch {
    return [];
  }
}

export function homeProblem(home: string, rootUid: number): string | undefined {
  let n = 0;
  const walk = (p: string): string | undefined => {
    if (++n > 5000) return words.homeTooMany(home);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return p === home ? words.homeMissing(home) : undefined;
    }
    if (st.uid !== rootUid || (st.mode & 0o022) !== 0) return words.homeNotRootsAlone(p);
    if (!st.isDirectory()) return undefined;
    let names: string[];
    try {
      names = readdirSync(p);
    } catch {
      // A folder of root's that only root may open: nobody else reaches what's inside, so it holds.
      return (st.mode & 0o011) === 0 ? undefined : words.homeUnreadable(p);
    }
    for (const f of names) {
      const w = walk(join(p, f));
      if (w) return w;
    }
    return undefined;
  };
  return walk(home);
}

// taskbox's own LaunchDaemon's switches refuse every forward and SFTP.
export async function tailscaleRow(c: CheckContext): Promise<Omit<Check, "name">> {
  // While a key rotate tailscale holds tailscaled's socket, only root reaches it (tssocket.ts).
  const { lockPath, readLock } = await import("./tssocket.ts");
  const { rootStateOf } = await import("./core/paths.ts");
  const lock = readLock(lockPath(rootStateOf(c.paths).dir), c.rootUid ?? 0, c.sys.now());
  if (lock) return { status: "WARN", detail: words.tsRotating(lock.op) };
  const sock = await socketDirProblem(c.sys, c.paths, c.rootUid ?? 0);
  if (sock) return fail(words.tsSocket(sock));
  if (c.uid !== 0 && (c.serviceUid === undefined || c.uid !== c.serviceUid)) return { status: "SKIP", detail: words.tsStatusOnlyService };
  const ts = (args: string[]) => c.sys.run(c.paths.tailscale, [`--socket=${c.paths.tailscaleSocket}`, ...args], { timeoutMs: OUTSIDE_CALL_MS }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  const st = await ts(["status", "--json"]);
  let state = "";
  let tags: unknown;
  try {
    const j = JSON.parse(st.stdout) as { BackendState?: string; Self?: { Tags?: unknown } };
    state = j.BackendState ?? "";
    tags = j.Self?.Tags;
  } catch {}
  if (state !== "Running") return fail(words.tsNotSignedIn(state || words.tsNoAnswer));
  const tag = tagOf(c.cfg);
  if (!Array.isArray(tags) || !tags.includes(tag)) return fail(words.tsNotTagged(tag));
  const prefs = await ts(["debug", "prefs"]);
  let p: { RunSSH?: boolean; CorpDNS?: boolean; RouteAll?: boolean; ExitNodeID?: string; ExitNodeIP?: string; AdvertiseRoutes?: unknown[] | null; AdvertiseServices?: unknown[] | null; RunWebClient?: boolean; AppConnector?: { Advertise?: boolean } } = {};
  try {
    p = JSON.parse(prefs.stdout);
  } catch {}
  if (p.RunSSH !== true) return fail(words.tsSshOff);
  if (p.CorpDNS !== false) return fail(words.tsTakesDns);
  // Serve could reach 127.0.0.1:5900, which pf passes.
  const extra = ([
    p.RouteAll !== false && words.tsTakesRoutes,
    (p.ExitNodeID || p.ExitNodeIP) && words.tsExitNode,
    (p.AdvertiseRoutes?.length || p.AdvertiseServices?.length) && words.tsOffersRoutes,
    p.RunWebClient !== false && words.tsWebClient,
    p.AppConnector?.Advertise === true && words.tsAppConnector,
  ] as (string | number | boolean | undefined)[]).filter(Boolean) as string[];
  const serve = await ts(["serve", "status", "--json"]);
  // With no serve config, Tailscale 1.104.5 prints null (cli/serve_legacy.go).
  let served: Record<string, unknown> | null | undefined;
  try {
    served = JSON.parse(serve.stdout) as Record<string, unknown> | null;
  } catch {}
  if (served === null && serve.code === 0) served = {};
  if (serve.code !== 0 || !served || typeof served !== "object") extra.push(words.tsServesUnread);
  else if (["TCP", "Web", "Services", "AllowFunnel", "Foreground"].some((k) => served![k] && Object.keys(served![k] as object).length)) extra.push(words.tsServeOn);
  if (extra.length) {
    const serveFix = extra.some((e) => typeof e === "string" && /Serve|serves/.test(e)) ? words.tsServeFix(c.paths.tailscale, c.paths.tailscaleSocket) : "";
    return fail(words.tsOnTailnet(extra.join(", "), serveFix));
  }
  const { readTailnetPin, tailnetPinPath } = await import("./tsrotate.ts");
  if (!readTailnetPin(tailnetPinPath(rootStateOf(c.paths).dir), c.rootUid ?? 0)) return fail(words.tsNotPinned);
  const loose = words.tsLoose;
  const label = TAILSCALED_LABEL;
  if (!sameText(c.paths.tailscaledPlist, join(c.paths.app, "launchd", `${label}.plist`))) return fail(words.tsPlistNotOurs(loose));
  if (lstatExists(c.paths.tailscaledEnvFile)) return fail(words.tsEnvFile(c.paths.tailscaledEnvFile, loose));
  const job = await c.sys.run("/bin/launchctl", ["print", `system/${label}`], { timeoutMs: OUTSIDE_CALL_MS }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  const env = tailscaledEnv(job.stdout);
  if (job.code !== 0 || !env) return fail(words.tsNotRunning);
  const want: Record<string, string> = { TS_SSH_DISABLE_FORWARDING: "true", TS_SSH_DISABLE_SFTP: "true", SHELL: REMOTE_SHELL };
  if (Object.entries(want).some(([k, v]) => env[k] !== v) || Object.keys(env).some((k) => k.startsWith("TS_DEBUG"))) return fail(words.tsOtherSettings(loose));
  const logMode = (() => {
    try {
      const st = lstatSync(c.paths.tailscaledLog);
      return st.isFile() ? st.mode & 0o777 : undefined;
    } catch {
      return undefined;
    }
  })();
  if (logMode === undefined) return fail(words.tsLogMissing);
  if ((logMode & 0o007) !== 0) return fail(words.tsLogReadable(BUG_IF_STAYS));
  // A move in the last day is said, since it means the log was open to every user for a while.
  const moved = logMovedAt(c.paths);
  const movedNote = moved && c.sys.now() - moved < 86_400_000 ? words.tsLogMoved(hhmm(moved)) : "";
  return ok(words.tsOk(tag, movedNote));
}

// The environment block of launchctl print: lines of "KEY => value", one tab deeper than the block.
export function tailscaledEnv(print: string): Record<string, string> | undefined {
  const m = /^\tenvironment = \{\n([\s\S]*?)^\t\}/m.exec(print);
  if (!m) return undefined;
  const env: Record<string, string> = {};
  for (const l of m[1]!.split("\n")) {
    const kv = /^\t\t(\S+) => (.*)$/.exec(l);
    if (kv) env[kv[1]!] = kv[2]!;
  }
  return env;
}

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function sameText(a: string, b: string): boolean {
  try {
    return readFileSync(a, "utf8") === readFileSync(b, "utf8");
  } catch {
    return false;
  }
}

async function installIdRow(c: CheckContext): Promise<Omit<Check, "name">> {
  return readInstallId(c.paths.installId, c.rootUid ?? 0) ? ok(words.installIdOk) : fail(words.installIdMissing);
}

// The service is left logged in at the console holding the App key, the job source key and Tart, so its screen must lock.
// sysadminctl reads the caller's own setting with no password, so only the service's own check can read it.
const screenLockStep = (s: string) => words.screenLockStep(s);
export const screenLockFix = (s: string) => words.screenLockFix(s, screenLockStep(s));
export async function screenLockRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const n = c.paths.service;
  if (c.serviceUid === undefined || c.uid !== c.serviceUid) return { status: "SKIP", detail: words.runAsToCheck(n) };
  const r = await c.sys.run("/usr/sbin/sysadminctl", ["-screenLock", "status"], { timeoutMs: 10_000 });
  const said = r.stdout + r.stderr;
  if (/delay is immediate/i.test(said)) return ok(words.screenLockImmediate(n));
  const s = Number(/delay is (\d+) seconds?/i.exec(said)?.[1]);
  if (s <= 300) return ok(words.screenLockAfter(n, s));
  return fail(s > 300 ? words.screenLockTooLate(n, s, screenLockStep(n)) : screenLockFix(n));
}

async function rollbackRow(c: CheckContext): Promise<Omit<Check, "name">> {
  const state = rollbackWatchState(c.paths);
  if (state.kind === "gone") return ok(words.rollbackNone);
  if (state.kind === "unreadable") return fail(words.rollbackUnreadable(BUG_ROW));
  const { w } = state;
  const tag = w.tag.replace(/[^\x20-\x7e]/g, "").slice(0, 24);
  if (w.blocked) return fail(words.rollbackBlocked(tag, w.blocked.replace(/[^\x20-\x7e]/g, "").slice(0, 120)));
  if (w.failures) return fail(words.rollbackFailed(tag, w.failures, w.failures === 1 ? "" : "s", (w.lastError ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 200)));
  return ok(words.rollbackWatching(tag, new Date(Math.min(w.deadline, w.placedAt + MAX_HOLD_MS)).toISOString().slice(11, 16)));
}

export const CHECK_EXTRA: [string, CheckFn][] = [[words.rowRollbackWatcher, rollbackRow], [words.rowBoxSettings, boxSettingsRow], [words.rowJobSourceApp, sourceAppRow], [words.rowRunnerGroup, runnerGroupRow], [words.rowServiceAccount, serviceRow], [words.rowPeople, peopleRow], [words.rowTailscale, tailscaleRow], [words.rowRestartPassword, serviceUnlocksDisk], [words.rowScreenLock, screenLockRow], [words.rowOtherUsers, otherUsers], [words.rowPublicAddress, publicAddress], [words.rowScreenSharingGuard, guardRow], [words.rowAgentAccount, agentRow], [words.rowApproverKey, approverRow], [words.rowWorkspaceAccount, poolRow], [words.rowWorkspacesFence, fenceRow], [words.rowInstallId, installIdRow], ...AWAY_ROWS];

// What every user types. Its folders must be root's alone, so nobody else can point the command elsewhere.
export const LINK_FIX = UPDATE_FIX;
export const LINK_FIX_FULL = words.linkFixFull;
async function commandLink(c: CheckContext): Promise<Omit<Check, "name">> {
  if (!linkTarget(c.paths.opt) && lstatSync(c.paths.opt).isDirectory()) return fail(words.updateNotFinishedFix(LINK_FIX));
  const why = commandLinkProblem(c.paths, c.rootUid ?? 0);
  if (!why) return ok(words.commandLinkOk);
  return fail(/can be changed|isn't a folder/.test(why) ? words.commandLinkFix(why, commandLinkFix(why)) : words.commandLinkProblem(why, LINK_FIX_FULL));
}

export const PRESTART: [string, CheckFn][] = [
  [words.rowSharingServicesOff, sharingOff],
  [words.rowFirewall, firewall],
  [words.rowFileVault, fileVault],
  [words.rowInstalledFiles, filesMatch],
  [words.rowTaskboxCommand, commandLink],
  ...kitFor(DEFAULT_ENGINE).checks,
  [words.rowAppKey, appKey],
  [words.rowFreeDisk, freeDisk],
];

export async function macos(c: CheckContext): Promise<Omit<Check, "name">> {
  const r = await c.sys.run("/usr/bin/sw_vers", ["-productVersion"], { timeoutMs: 10_000 });
  const v = r.stdout.trim();
  return Number(v.split(".")[0]) >= 26 ? ok(v) : fail(words.macosTooOld(v || words.macosUnknown));
}

async function sip(c: CheckContext): Promise<Omit<Check, "name">> {
  const r = await c.sys.run("/usr/bin/csrutil", ["status"], { timeoutMs: 10_000 });
  return /enabled/.test(r.stdout) && !/disabled/.test(r.stdout) ? ok(words.sipOn) : fail(words.sipOff);
}

async function ssd(c: CheckContext): Promise<Omit<Check, "name">> {
  const r = await c.sys.run("/usr/sbin/system_profiler", ["SPNVMeDataType"], { timeoutMs: 10_000 });
  const states = [...r.stdout.matchAll(/S\.?M\.?A\.?R\.?T\.? status:\s*(.+)/gi)].map((m) => m[1]!.trim());
  if (!states.length) return fail(words.ssdNone);
  return states.every((s) => s === "Verified") ? ok(states.join(", ")) : fail(words.ssdHealth(states.join(", ")));
}

export const INSTALL_PREFLIGHT: [string, CheckFn][] = [
  [words.rowMacosVersion, macos],
  [words.rowSharingServicesOff, sharingOff],
  [words.rowFirewall, firewall],
  [words.rowFileVault, fileVault],
  [words.rowSip, sip],
  [words.rowSsd, ssd],
  [words.rowFreeDisk, freeDisk],
];

// taskbox check and check --away: each row has ROW_MS, all of them ROWS_MS, so the command ends within a minute.
// A row still running after SLOW_MS is named, so a slow one never looks like a hang.
export const ROW_MS = 15_000;
export const ROWS_MS = 45_000;
export const SLOW_MS = 2_000;

export interface RunOpts {
  rowMs?: number; // each row's limit; none when absent (the loop's and the install's rows run to their end)
  totalMs?: number; // all rows' limit: a row past it isn't started
  slowMs?: number;
  onSlow?: (name: string) => void;
  onRow?: (k: Check) => void;
  clock?: Pick<Clock, "after" | "now">; // wall time, never a fake sleep's
}

const secs = (ms: number) => Math.max(1, Math.round(ms / 1000));

async function oneRow(name: string, fn: CheckFn, c: CheckContext, ms: number | undefined, o: RunOpts, clock: Pick<Clock, "after" | "now">): Promise<Check> {
  const stops: (() => void)[] = [];
  if (o.onSlow) stops.push(clock.after(o.slowMs ?? SLOW_MS, () => o.onSlow!(name)));
  const late = ms === undefined ? new Promise<never>(() => {}) : new Promise<"late">((r) => stops.push(clock.after(ms, () => r("late"))));
  try {
    const r = await Promise.race([fn(c).then((v) => ({ v }), (e: unknown) => ({ e })), late]);
    if (r === "late") return { name, status: "FAIL", detail: words.rowNoAnswer(secs(ms!)), fix: words.rowNoAnswerFix(BUG_IF_STAYS) };
    if ("e" in r) return { name, status: "FAIL", detail: words.checkErrored((r.e as Error)?.message ?? String(r.e)) };
    return { name, ...r.v };
  } finally {
    for (const s of stops) s();
  }
}

export async function runChecks(list: [string, CheckFn][], c: CheckContext, o: RunOpts = {}): Promise<Check[]> {
  const clock = o.clock ?? realClock;
  const end = o.totalMs === undefined ? undefined : clock.now() + o.totalMs;
  const out: Check[] = [];
  for (const [name, fn] of list) {
    const left = end === undefined ? undefined : end - clock.now();
    const k: Check =
      left !== undefined && left <= 0
        ? { name, status: "FAIL", detail: words.rowNotReached(secs(o.totalMs!)), fix: words.rowNoAnswerFix(BUG_IF_STAYS) }
        : await oneRow(name, fn, c, left === undefined ? o.rowMs : Math.min(o.rowMs ?? left, left), o, clock);
    out.push(k);
    o.onRow?.(k);
  }
  return out;
}

export const allOk = (checks: Check[]) => checks.every((c) => c.status !== "FAIL");
