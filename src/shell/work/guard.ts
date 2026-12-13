// The one resource guard VM work and host work share. It reads the host as it is (every Tart VM from the real
// processes, the person's own and leaked ones included, and macOS's memory pressure) and re-checks right before
// each start, so room taken from outside Workshop sends the item back to Waiting (W15) instead of failing.
// Memory is admitted the way a hypervisor does it: a budget of the Mac's RAM less the host's reserve
// (engine/time.ts vmBudgetGB), spent by each VM's configured size, and a start only while pressure is normal.
// Never a snapshot of free pages: a guest doesn't commit its RAM up front, and macOS compresses and swaps.
// Disk floors and the RAM the engine budgets are the shell's facts (src/shell/host.ts).
import type { Facts, WorkKind } from "../../engine/index.ts";
import { MACOS_VM_LIMIT, vmBudgetGB } from "../../engine/index.ts";
import type { Procs } from "./proc.ts";
import type { Tart } from "./tart.ts";
import { say } from "../../copy/copy.ts";
import { OLD_VM_PREFIX } from "../old-name.ts";

// Every VM Workshop starts is named wk-<item id>, or wk-warm-<n> for a runner waiting for GitHub.
// Also tb-…, the old name's, for the rename release only (old-name.ts), so its leftovers are cleaned up.
export const OWN_VM = new RegExp(`^(?:wk-|${OLD_VM_PREFIX})[A-Za-z0-9._-]{1,64}$`);

export interface SeenVm {
  name: string;
  pid: number;
  os: "macos" | "linux";
  workshop: boolean;
  memoryGB: number;
}

export interface Reading {
  at: number;
  vms?: SeenVm[]; // undefined: the process list couldn't be read
}

// macOS's memory pressure, as kern.memorystatus_vm_pressure_level gives it: XNU's dispatch levels
// NOTE_MEMORYSTATUS_PRESSURE_NORMAL 1, _WARN 2, _CRITICAL 4 (bsd/sys/event_private.h; the sysctl's handler in
// bsd/kern/kern_memorystatus_notify.c, readable without privilege on macOS). Anything else is unread.
export const PRESSURE_LEVELS = { 1: "normal", 2: "warning", 4: "critical" } as const; // not copy: XNU's own names
export type Pressure = (typeof PRESSURE_LEVELS)[keyof typeof PRESSURE_LEVELS];
export const PRESSURE_SYSCTL = "kern.memorystatus_vm_pressure_level";
export const pressureOf = (out: string | undefined): Pressure | undefined => PRESSURE_LEVELS[Number(out?.trim()) as keyof typeof PRESSURE_LEVELS];
const GIB = 1024 ** 3;

export interface GuardDeps {
  procs: Procs;
  tart: Tart;
  uid: number;
}

const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

// One line of ps: a Tart VM's run, by whoever started it. tart run <name> [flags].
export function tartRun(command: string): string | undefined {
  const w = command.trim().split(/\s+/);
  if (!/(^|\/)tart$/.test(w[0] ?? "") || w[1] !== "run") return undefined;
  return w.slice(2).find((a) => !a.startsWith("-"));
}

export class Guard {
  private reserved = new Map<string, { kind: WorkKind; memoryGB: number }>();
  private known = new Map<string, { os: "macos" | "linux"; memoryGB: number }>(); // by name and pid
  private lock: Promise<unknown> = Promise.resolve();
  private ramGB?: number; // hw.memsize can't change while this process runs: read once

  constructor(private d: GuardDeps) {}

  // Every running Tart VM. A VM in another account's Tart can't be asked its OS, so it counts as macOS,
  // which errs toward Apple's limit of 2.
  async vms(): Promise<SeenVm[] | undefined> {
    const r = await this.d.procs.run({ argv: ["/bin/ps", "-axww", "-o", "pid=,uid=,command="], env: SYS_ENV, timeoutMs: 10_000 });
    if (!r.ok) return undefined;
    const out: SeenVm[] = [];
    for (const l of r.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(l);
      const name = m && tartRun(m[3]!);
      if (!m || !name) continue;
      const pid = Number(m[1]);
      const mine = Number(m[2]) === this.d.uid;
      const key = `${name}:${pid}`;
      let k = this.known.get(key);
      if (!k && mine) {
        const g = await this.d.tart.get(name);
        if (g) this.known.set(key, (k = { os: g.OS === "linux" ? "linux" : "macos", memoryGB: (g.Memory ?? 0) / 1024 }));
      }
      out.push({ name, pid, os: k?.os ?? "macos", memoryGB: k?.memoryGB ?? 0, workshop: mine && OWN_VM.test(name) });
    }
    const live = new Set(out.map((v) => `${v.name}:${v.pid}`));
    for (const key of this.known.keys()) if (!live.has(key)) this.known.delete(key);
    return out;
  }

  private async sysctl(name: string): Promise<string | undefined> {
    const r = await this.d.procs.run({ argv: ["/usr/sbin/sysctl", "-n", name], env: SYS_ENV, timeoutMs: 5_000 });
    return r.ok ? r.stdout.trim() : undefined;
  }

  // The Mac's RAM in GB, as the engine counts it (host.ts facts.ramGB): whole GB of hw.memsize.
  private async ram(): Promise<number | undefined> {
    if (this.ramGB === undefined) {
      const gb = Math.floor(Number(await this.sysctl("hw.memsize")) / GIB);
      if (Number.isFinite(gb) && gb > 0) this.ramGB = gb;
    }
    return this.ramGB;
  }

  // Each turn's look at the host: only the running VMs (one ps). Memory is read when a start needs it (room).
  async seen(): Promise<Reading> {
    const vms = await this.vms();
    return { at: this.d.procs.now(), ...(vms ? { vms } : {}) };
  }

  // What the engine is told: every running VM.
  static facts(r: Reading): Pick<Facts, "vms"> | Record<string, never> {
    return r.vms ? { vms: r.vms.map(({ name, os, workshop, memoryGB }) => ({ name, os, workshop, memoryGB })) } : {};
  }

  // Right before a start: room on the host as it is now, counting starts not yet visible as processes. When
  // there is room the start is reserved under key until release(key). One check at a time, so two starts
  // can't both take the last slot. Fails closed: what can't be read is no room.
  room(key: string, need: { kind: WorkKind; memoryGB: number; vm?: string }): Promise<string | undefined> {
    const next = this.lock.then(async () => {
      const [vms, ram, pressure] = await Promise.all([this.vms(), this.ram(), this.sysctl(PRESSURE_SYSCTL)]);
      const others = [...this.reserved].filter(([k]) => k !== key);
      if (!vms) return say("guard.vms-uncounted");
      if (need.kind === "macos") {
        const names = new Set(vms.filter((v) => v.os === "macos").map((v) => v.name));
        for (const [k, v] of others) if (v.kind === "macos") names.add(k);
        if (need.vm) names.delete(need.vm);
        if (names.size >= MACOS_VM_LIMIT) return say("guard.macos-full", { n: names.size });
      }
      if (ram === undefined) return say("guard.memory-unread");
      // Every running VM by its size (one this account's Tart can't size counts as 0), and every reserved start
      // whose VM isn't up yet (host work has none, so it counts while it runs). The VM being started isn't counted twice.
      const up = new Set(vms.map((v) => v.name));
      const used = vms.filter((v) => v.name !== need.vm).reduce((s, v) => s + v.memoryGB, 0) + others.filter(([k]) => !up.has(k)).reduce((s, [, v]) => s + v.memoryGB, 0);
      const total = vmBudgetGB(ram);
      if (used + need.memoryGB > total) return say("guard.budget-full", { used: round(used), total });
      const level = pressureOf(pressure);
      if (!level) return say("guard.pressure-unread");
      if (level !== "normal") return say("guard.pressure", { level });
      this.reserved.set(key, { kind: need.kind, memoryGB: need.memoryGB });
      return undefined;
    });
    this.lock = next.catch(() => {});
    return next;
  }

  release(key: string): void {
    this.reserved.delete(key);
  }
}

const round = (gb: number) => Math.round(gb * 10) / 10;
