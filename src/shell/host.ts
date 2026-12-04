// What the background process reads from this Mac, with Apple's own tools by full path. Read only: every
// macOS setting is shown as a check, never changed. Tests use a fake Host.
import { statfsSync } from "node:fs";
import { userInfo } from "node:os";
import type { Runner } from "../controller/run.ts";
import { readTailnet } from "../controller/tailscale.ts";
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
  tools(o: Offers): Promise<{ state: "done" | "failed"; detail: string }>;
}

export interface RealHost extends Host, SetupHost {
  name(): Promise<string>;
}

export function realHost(run: Runner, home: string, offers: () => Offers, paired: () => number): RealHost {
  const macos = async () => Number((await read(run, [SW_VERS, "-productVersion"]))?.split(".")[0] ?? 0);
  const disk = () => {
    const s = statfsSync(home);
    const free = s.bavail * s.bsize;
    return { free, floor: Math.max(DISK_FLOOR_GB * GB, 0.1 * s.blocks * s.bsize) };
  };
  const tailnet = () => readTailnet({ run });
  const self: RealHost = {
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
      const t = await tailnet();
      const up = t.ok && t.state.running;
      if (!up && paired() > 0 && !(!t.ok && t.why === "no-app")) failing.push("tailscale");
      const sleep = (await read(run, [PMSET, "-g"]))?.match(/^\s*sleep\s+(\d+)/m)?.[1];
      const ram = Number(await read(run, [SYSCTL, "-n", "hw.memsize"])) / GB;
      const addresses: Record<string, boolean> = {};
      if (t.ok) for (const p of t.state.peers) if (p.address) addresses[p.address] = p.online;
      // No Tailscale at all: the Macs talk over the LAN, and this Mac counts as online.
      const facts: Partial<Facts> & { addresses: Record<string, boolean> } = {
        ramGB: Number.isFinite(ram) ? Math.floor(ram) : 0,
        failing,
        sleeps: sleep !== undefined && sleep !== "0",
        tailnet: { selfOnline: up || (!t.ok && t.why === "no-app"), peers: {} },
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
      return t.ok ? (t.state.running ? "up" : "not-up") : t.why === "no-app" ? "no-app" : "not-up";
    },
    // Tart is downloaded by taskbox (pinned by hash in versions.json) in a later step; here it is only looked for.
    async tools() {
      for (const p of ["/opt/homebrew/bin/tart", "/usr/local/bin/tart"]) if ((await run([p, "--version"], { limitMs: 10_000, maxBytes: 4_000 }).catch(() => undefined))?.code === 0) return { state: "done", detail: `Tart at ${p}` };
      return { state: "failed", detail: "Tart isn't on this Mac: taskbox's own Tart download isn't built yet" };
    },
  };
  return self;
}
