// What the background process reads from this Mac, with Apple's own tools by full path. Read only: every
// macOS setting is shown as a check, never changed. Tests use a fake Host.
import { statfsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { realClock } from "./clock.ts";
import type { Runner } from "./run.ts";
import { readTailnet } from "./tailnet.ts";
import type { Account, CheckId, Facts, Offers } from "../engine/index.ts";
import type { Host } from "./agent.ts";

export const SW_VERS = "/usr/bin/sw_vers";
export const SYSCTL = "/usr/sbin/sysctl";
export const PMSET = "/usr/bin/pmset";
export const FDESETUP = "/usr/bin/fdesetup";
export const DSCL = "/usr/bin/dscl";
export const SCUTIL = "/usr/sbin/scutil";
const GB = 1024 ** 3;
export const DISK_FLOOR_GB = 50;
export const DISK_HARD_GB = 10;
// Memory pressure above normal this long holds new work back (a reason, never Needs you).
export const PRESSURE_MS = 10 * 60_000;
// The root-owned setuid Softnet the pkg places. VM work needs it: without it a VM could reach the LAN.
export const SOFTNET = "/Library/Application Support/Taskbox/softnet/softnet";
export function softnetReady(path = SOFTNET): boolean {
  try {
    const s = statSync(path);
    return s.isFile() && s.uid === 0 && (s.mode & 0o4000) !== 0;
  } catch {
    return false;
  }
}

const read = async (run: Runner, argv: string[]): Promise<string | undefined> => {
  const r = await run(argv, { limitMs: 10_000, maxBytes: 256_000 });
  return r.code === 0 ? r.stdout.trim() : undefined;
};

export interface SetupHost {
  macos(): Promise<number>;
  account(): Promise<Account | { why: string }>;
  // The account bound earlier still on this Mac, with the same GeneratedUID?
  accountGone(a: Account): Promise<boolean>;
  checks(o: Offers): Promise<{ failed: { text: string; fix: string }[]; shown: string[] }>;
  tailscale(): Promise<"up" | "no-app" | "not-up">;
  // Opens Tailscale, its checked installer or its App Store page, and says what the person does there.
  installTailscale?(): Promise<string>;
  tools(o: Offers): Promise<{ state: "done" | "failed"; detail: string }>;
  github(): Promise<{ state: "done" | "waiting-on-you" | "failed"; detail: string }>;
}

// What setup's Tools and GitHub steps do on a real Mac (setup/tart.ts, setup/github.ts); tests pass fakes.
export interface SetupTools {
  tart(): Promise<{ ok: true; path: string; fetched: boolean } | { ok: false; why: string }>;
  github(): Promise<{ state: "done" | "waiting-on-you" | "failed"; detail: string }>;
  tailscale?: { open(): Promise<string>; up(): void }; // setup/tailscale.ts
}

export interface RealHost extends Host, SetupHost {
  name(): Promise<string>;
  // This Mac's tailnet address at the last read: the only address taskbox answers other Macs on.
  tailnetAddress(): string | undefined;
}

export function realHost(run: Runner, home: string, offers: () => Offers, paired: () => number, now: () => number = realClock.now, softnet: () => boolean = softnetReady, tools?: SetupTools): RealHost {
  const macos = async () => Number((await read(run, [SW_VERS, "-productVersion"]))?.split(".")[0] ?? 0);
  const disk = () => {
    const s = statfsSync(home);
    const free = s.bavail * s.bsize;
    return { free, floor: Math.max(DISK_FLOOR_GB * GB, 0.1 * s.blocks * s.bsize) };
  };
  const tailnet = () => readTailnet({ run });
  let address: string | undefined;
  let highSince: number | undefined;
  // kern.memorystatus_vm_pressure_level: 1 normal, 2 high, 4 very high (src/memory.ts).
  const pressureHigh = async () => {
    const level = Number(await read(run, [SYSCTL, "-n", "kern.memorystatus_vm_pressure_level"]));
    if (level === 1 || !Number.isFinite(level)) highSince = undefined;
    else highSince ??= now();
    return highSince !== undefined && now() - highSince >= PRESSURE_MS;
  };
  const self: RealHost = {
    tailnetAddress: () => address,
    async name() {
      return (await read(run, [SCUTIL, "--get", "LocalHostName"])) ?? "this-mac";
    },
    async boot() {
      return (await read(run, [SYSCTL, "-n", "kern.boottime"])) ?? "";
    },
    async facts() {
      const o = offers();
      const failing: CheckId[] = [];
      const d = disk();
      if (o.vm || o.host || o.github) {
        if (d.free < DISK_HARD_GB * GB) failing.push("disk-hard");
        else if (d.free < d.floor) failing.push("disk");
      }
      if ((o.vm || o.github) && (await macos()) < 26) failing.push("macos");
      if ((o.vm || o.github) && !softnet()) failing.push("softnet");
      if ((o.vm || o.host || o.github) && (await pressureHigh())) failing.push("memory");
      const t = await tailnet();
      const up = t.ok && t.state.running;
      address = up ? t.state.self : undefined;
      // Macs talk only over the tailnet: once this one is paired, it needs Tailscale up.
      if (!up && paired() > 0) failing.push("tailscale");
      const sleep = (await read(run, [PMSET, "-g"]))?.match(/^\s*sleep\s+(\d+)/m)?.[1];
      const ram = Number(await read(run, [SYSCTL, "-n", "hw.memsize"])) / GB;
      const addresses: Record<string, boolean> = {};
      if (t.ok) for (const p of t.state.peers) if (p.address) addresses[p.address] = p.online;
      const facts: Partial<Facts> & { addresses: Record<string, boolean> } = {
        ramGB: Number.isFinite(ram) ? Math.floor(ram) : 0,
        failing,
        sleeps: sleep !== undefined && sleep !== "0",
        tailnet: { selfOnline: up, peers: {} },
        addresses,
      };
      return facts;
    },
    macos,
    async account() {
      const u = userInfo();
      const out = await read(run, [DSCL, ".", "-read", `/Users/${u.username}`, "GeneratedUID", "UniqueID"]);
      const guid = out?.match(/GeneratedUID:\s*([0-9A-F-]{36})/i)?.[1];
      const uid = Number(out?.match(/UniqueID:\s*(\d+)/)?.[1]);
      if (!guid || uid !== u.uid) return { why: `can't read ${u.username}'s account record` };
      return { uid, guid: guid.toUpperCase(), name: u.username };
    },
    async accountGone(a) {
      const out = await read(run, [DSCL, ".", "-search", "/Users", "GeneratedUID", a.guid]);
      return out === undefined || out === "";
    },
    async checks(o) {
      const failed: { text: string; fix: string }[] = [];
      const shown: string[] = [];
      if ((await macos()) < 26) failed.push({ text: "taskbox needs macOS 26 or later", fix: "Open Software Update" });
      if ((o.vm || o.github) && (await read(run, [SYSCTL, "-n", "hw.optional.arm64"])) !== "1") failed.push({ text: "VM work needs a Mac with Apple silicon", fix: "Turn off VM work and GitHub jobs here" });
      const d = disk();
      if ((o.vm || o.host || o.github) && d.free < d.floor) failed.push({ text: `${Math.floor(d.free / GB)} GB free; work needs ${Math.ceil(d.floor / GB)} GB`, fix: "Free space" });
      const fv = await read(run, [FDESETUP, "status"]);
      if (fv) shown.push(fv.split("\n")[0]!.replace(/\.$/, ""));
      return { failed, shown };
    },
    async tailscale() {
      const t = await tailnet();
      const s = t.ok ? (t.state.running ? "up" : "not-up") : t.why === "no-app" ? "no-app" : "not-up";
      if (s === "up") tools?.tailscale?.up();
      return s;
    },
    async installTailscale() {
      return tools?.tailscale ? tools.tailscale.open() : "Install Tailscale from https://tailscale.com/download/mac, then open it and sign in.";
    },
    // The pinned Tart, downloaded by hash into taskbox's own folder; Softnet is the pkg's.
    async tools() {
      if (!tools) return { state: "failed", detail: "taskbox's Tart download isn't wired here" };
      const t = await tools.tart();
      if (!t.ok) return { state: "failed", detail: t.why };
      if (!softnet()) return { state: "failed", detail: `Tart is ready, but Softnet isn't at ${SOFTNET}: VM work needs it. Install taskbox again from its pkg (an admin must approve).` };
      return { state: "done", detail: `Tart ${t.fetched ? "downloaded" : "ready"} at ${t.path}; Softnet in place` };
    },
    async github() {
      return tools ? tools.github() : { state: "failed", detail: "Connect GitHub isn't wired here" };
    },
  };
  return self;
}
