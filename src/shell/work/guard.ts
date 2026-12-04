// The one resource guard VM work and host work share. It reads the host as it is (RAM, disk, and every Tart
// VM from the real processes, the person's own and leaked ones included) and re-checks right before each
// start, so a slot taken from outside taskbox sends the item back to Waiting (W15) instead of failing.
import { statfsSync } from "node:fs";
import type { CheckId, Facts, WorkKind } from "../../engine/index.ts";
import { MACOS_VM_LIMIT, MEMORY_SPARE_GB } from "../../engine/index.ts";
import { parseVmStat } from "../../memory.ts";
import type { Procs } from "./proc.ts";
import type { Tart } from "./tart.ts";

// Every VM taskbox starts is named tb-<item id>, or tb-warm-<n> for a runner waiting for GitHub.
export const OWN_VM = /^tb-[A-Za-z0-9._-]{1,64}$/;

// Disk: no new work under max(50 GB, 10%) free (the spec's floor); under 20 GB the newest running item ends.
export const DISK_FLOOR_GB = 50;
export const DISK_FLOOR_SHARE = 0.1;
export const DISK_HARD_GB = 20;
// Memory pressure that stays high this long holds new work back; it clears by itself.
export const PRESSURE_MS = 10 * 60_000;

export interface SeenVm {
  name: string;
  pid: number;
  os: "macos" | "linux";
  taskbox: boolean;
  memoryGB: number;
}

export interface Reading {
  at: number;
  ramGB?: number;
  freeRamGB?: number;
  pressure?: number; // kern.memorystatus_vm_pressure_level: 1 normal, 2 high, 4 very high
  freeDiskGB?: number;
  diskGB?: number;
  vms?: SeenVm[]; // undefined: the process list couldn't be read
}

export interface GuardDeps {
  procs: Procs;
  tart: Tart;
  uid: number;
  // The volume work goes on. Read with statfs, which starts no process.
  disk: string;
  statfs?: (path: string) => { freeGB: number; totalGB: number } | undefined;
}

const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

function realStatfs(path: string) {
  try {
    const s = statfsSync(path);
    return { freeGB: (s.bavail * s.bsize) / 1e9, totalGB: (s.blocks * s.bsize) / 1e9 };
  } catch {
    return undefined;
  }
}

// One line of ps: a Tart VM's run, by whoever started it. tart run <name> [flags].
export function tartRun(command: string): string | undefined {
  const w = command.trim().split(/\s+/);
  if (!/(^|\/)tart$/.test(w[0] ?? "") || w[1] !== "run") return undefined;
  return w.slice(2).find((a) => !a.startsWith("-"));
}

export class Guard {
  private reserved = new Map<string, { kind: WorkKind; memoryGB: number }>();
  private known = new Map<string, { os: "macos" | "linux"; memoryGB: number }>(); // by name and pid
  private highSince?: number;
  private lock: Promise<unknown> = Promise.resolve();
  last?: Reading;

  constructor(private d: GuardDeps) {}

  private async sysctl(name: string): Promise<number | undefined> {
    const r = await this.d.procs.run({ argv: ["/usr/sbin/sysctl", "-n", name], env: SYS_ENV, timeoutMs: 5_000 });
    const n = Number(r.stdout.trim());
    return r.ok && Number.isFinite(n) ? n : undefined;
  }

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
      out.push({ name, pid, os: k?.os ?? "macos", memoryGB: k?.memoryGB ?? 0, taskbox: mine && OWN_VM.test(name) });
    }
    const live = new Set(out.map((v) => `${v.name}:${v.pid}`));
    for (const key of this.known.keys()) if (!live.has(key)) this.known.delete(key);
    return out;
  }

  async read(): Promise<Reading> {
    const p = this.d.procs;
    const [mem, level, vmstat, vms] = await Promise.all([
      this.last?.ramGB !== undefined ? this.last.ramGB * 1e9 : this.sysctl("hw.memsize"),
      this.sysctl("kern.memorystatus_vm_pressure_level"),
      p.run({ argv: ["/usr/bin/vm_stat"], env: SYS_ENV, timeoutMs: 5_000 }),
      this.vms(),
    ]);
    const disk = (this.d.statfs ?? realStatfs)(this.d.disk);
    const at = p.now();
    const pressure = level === 1 || level === 2 || level === 4 ? level : undefined;
    if (pressure !== undefined && pressure > 1) this.highSince ??= at;
    else if (pressure === 1) this.highSince = undefined;
    this.last = {
      at,
      ...(mem && mem >= 1e9 ? { ramGB: mem / 1e9 } : {}),
      ...(vmstat.ok && parseVmStat(vmstat.stdout) !== undefined ? { freeRamGB: parseVmStat(vmstat.stdout) } : {}),
      ...(pressure !== undefined ? { pressure } : {}),
      ...(disk ? { freeDiskGB: disk.freeGB, diskGB: disk.totalGB } : {}),
      ...(vms ? { vms } : {}),
    };
    return this.last;
  }

  // What the engine is told: every running VM, and the RAM it budgets against.
  static facts(r: Reading): Partial<Facts> {
    return { ...(r.vms ? { vms: r.vms.map(({ name, os, taskbox, memoryGB }) => ({ name, os, taskbox, memoryGB })) } : {}), ...(r.ramGB ? { ramGB: r.ramGB } : {}) };
  }

  // The checks this guard owns, failing now. Unread values fail nothing here; a start re-checks them.
  checks(r: Reading): CheckId[] {
    const out: CheckId[] = [];
    if (r.freeDiskGB !== undefined && r.diskGB !== undefined) {
      if (r.freeDiskGB < Math.max(DISK_FLOOR_GB, r.diskGB * DISK_FLOOR_SHARE)) out.push("disk");
      if (r.freeDiskGB < DISK_HARD_GB) out.push("disk-hard");
    }
    if (this.highSince !== undefined && r.at - this.highSince >= PRESSURE_MS) out.push("memory");
    return out;
  }

  // Right before a start: room on the host as it is now, counting starts not yet visible as processes. When
  // there is room the start is reserved under key until release(key). One check at a time, so two starts
  // can't both take the last slot. Fails closed: what can't be read is no room.
  room(key: string, need: { kind: WorkKind; memoryGB: number; vm?: string }): Promise<string | undefined> {
    const next = this.lock.then(async () => {
      const r = await this.read();
      const others = [...this.reserved].filter(([k]) => k !== key);
      if (need.kind === "macos") {
        if (!r.vms) return "the running VMs couldn't be counted";
        const names = new Set(r.vms.filter((v) => v.os === "macos").map((v) => v.name));
        for (const [k, v] of others) if (v.kind === "macos") names.add(k);
        if (need.vm) names.delete(need.vm);
        if (names.size >= MACOS_VM_LIMIT) return `macOS full: ${names.size} macOS VMs run, Apple's limit`;
      }
      if (r.freeRamGB === undefined) return "free memory couldn't be read";
      const free = r.freeRamGB - others.reduce((s, [, v]) => s + v.memoryGB, 0);
      if (free < need.memoryGB + MEMORY_SPARE_GB) return `memory full: ${free.toFixed(1)} GB free, ${(need.memoryGB + MEMORY_SPARE_GB).toFixed(1)} GB needed`;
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
