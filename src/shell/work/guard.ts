// The one resource guard VM work and host work share. It reads the host as it is (free memory, and every
// Tart VM from the real processes, the person's own and leaked ones included) and re-checks right before
// each start, so room taken from outside taskbox sends the item back to Waiting (W15) instead of failing.
// Disk floors and the RAM the engine budgets are the shell's facts (src/shell/host.ts).
import type { Facts, WorkKind } from "../../engine/index.ts";
import { MACOS_VM_LIMIT, MEMORY_SPARE_GB } from "../../engine/index.ts";
import type { Procs } from "./proc.ts";
import type { Tart } from "./tart.ts";
import { say } from "../../copy/copy.ts";

// Every VM taskbox starts is named tb-<item id>, or tb-warm-<n> for a runner waiting for GitHub.
export const OWN_VM = /^tb-[A-Za-z0-9._-]{1,64}$/;

export interface SeenVm {
  name: string;
  pid: number;
  os: "macos" | "linux";
  taskbox: boolean;
  memoryGB: number;
}

export interface Reading {
  at: number;
  freeRamGB?: number; // what macOS can give at once: free, inactive, speculative and purgeable pages
  vms?: SeenVm[]; // undefined: the process list couldn't be read
}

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
  last?: Reading;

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
      out.push({ name, pid, os: k?.os ?? "macos", memoryGB: k?.memoryGB ?? 0, taskbox: mine && OWN_VM.test(name) });
    }
    const live = new Set(out.map((v) => `${v.name}:${v.pid}`));
    for (const key of this.known.keys()) if (!live.has(key)) this.known.delete(key);
    return out;
  }

  async read(): Promise<Reading> {
    const [vmstat, vms] = await Promise.all([this.d.procs.run({ argv: ["/usr/bin/vm_stat"], env: SYS_ENV, timeoutMs: 5_000 }), this.vms()]);
    const free = vmstat.ok ? parseVmStat(vmstat.stdout) : undefined;
    this.last = { at: this.d.procs.now(), ...(free !== undefined ? { freeRamGB: free } : {}), ...(vms ? { vms } : {}) };
    return this.last;
  }

  // Each turn's look at the host: only the running VMs (one ps). Free memory is read when a start needs it (room).
  async seen(): Promise<Reading> {
    const vms = await this.vms();
    return { at: this.d.procs.now(), ...(vms ? { vms } : {}) };
  }

  // What the engine is told: every running VM.
  static facts(r: Reading): Pick<Facts, "vms"> | Record<string, never> {
    return r.vms ? { vms: r.vms.map(({ name, os, taskbox, memoryGB }) => ({ name, os, taskbox, memoryGB })) } : {};
  }

  // Right before a start: room on the host as it is now, counting starts not yet visible as processes. When
  // there is room the start is reserved under key until release(key). One check at a time, so two starts
  // can't both take the last slot. Fails closed: what can't be read is no room.
  room(key: string, need: { kind: WorkKind; memoryGB: number; vm?: string }): Promise<string | undefined> {
    const next = this.lock.then(async () => {
      const r = await this.read();
      const others = [...this.reserved].filter(([k]) => k !== key);
      if (need.kind === "macos") {
        if (!r.vms) return say("guard.vms-uncounted");
        const names = new Set(r.vms.filter((v) => v.os === "macos").map((v) => v.name));
        for (const [k, v] of others) if (v.kind === "macos") names.add(k);
        if (need.vm) names.delete(need.vm);
        if (names.size >= MACOS_VM_LIMIT) return say("guard.macos-full", { n: names.size });
      }
      if (r.freeRamGB === undefined) return say("guard.memory-unread");
      const free = r.freeRamGB - others.reduce((s, [, v]) => s + v.memoryGB, 0);
      if (free < need.memoryGB + MEMORY_SPARE_GB) return say("guard.memory-full", { free: free.toFixed(1), need: (need.memoryGB + MEMORY_SPARE_GB).toFixed(1) });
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

// GB macOS can give at once, from vm_stat: free, inactive, speculative and purgeable pages.
export function parseVmStat(out: string): number | undefined {
  const page = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  if (!Number.isFinite(page) || page <= 0) return undefined;
  let pages = 0;
  // not copy: vm_stat's own words
  for (const key of ["Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"]) {
    const n = Number(new RegExp(`^${key}:\\s+(\\d+)\\.`, "m").exec(out)?.[1]);
    if (!Number.isFinite(n)) return undefined;
    pages += n;
  }
  return (pages * page) / 1e9;
}
