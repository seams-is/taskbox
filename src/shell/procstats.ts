// This process's own memory, CPU and uptime, read in process: no other program runs, and no other pid is read.
// Memory is what Activity Monitor's Memory column shows: phys_footprint on macOS, RSS elsewhere (OTel's
// process.memory.usage). CPU and uptime are portable.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";

export interface ProcStats {
  footprint?: number; // bytes, macOS only
  rss: number; // bytes
  cpu: { user: number; system: number }; // seconds since start
  uptime: number; // seconds
}

// proc_pid_rusage(pid, RUSAGE_INFO_V4, &info) from libproc.h. struct rusage_info_v4 (sys/resource.h in the
// macOS SDK): ri_uuid[16] then uint64_t fields, ri_phys_footprint the eighth of them, so at byte 16 + 7 * 8 = 72;
// the struct is 16 + 35 * 8 = 296 bytes. It is the counter task_info(TASK_VM_INFO).phys_footprint reads.
const RUSAGE_INFO_V4 = 4;
const V4_SIZE = 296;
const PHYS_FOOTPRINT = 72;
type Libc = { symbols: { getpid: () => number; proc_pid_rusage: (pid: number, flavor: number, buf: unknown) => number } };
let libc: Libc | undefined;
const sys = () =>
  (libc ??= dlopen("/usr/lib/libSystem.B.dylib", {
    getpid: { args: [], returns: FFIType.i32 },
    proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  }) as unknown as Libc);
const info = new Uint8Array(V4_SIZE);

// This process's phys_footprint, or undefined if macOS doesn't answer.
export function footprint(): number | undefined {
  try {
    const s = sys().symbols;
    if (s.proc_pid_rusage(s.getpid(), RUSAGE_INFO_V4, ptr(info)) !== 0) return undefined;
    const n = Number(new DataView(info.buffer).getBigUint64(PHYS_FOOTPRINT, true));
    return n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

// /proc/self/status's "VmRSS:   12345 kB", in bytes.
export function vmRss(text: string): number | undefined {
  const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(text);
  return m ? Number(m[1]) * 1024 : undefined;
}

export function read(platform: string = process.platform): ProcStats {
  const c = process.cpuUsage();
  let rss = process.memoryUsage.rss();
  let fp: number | undefined;
  if (platform === "darwin") fp = footprint();
  else if (platform === "linux") {
    try {
      rss = vmRss(readFileSync("/proc/self/status", "utf8")) ?? rss;
    } catch {}
  }
  return { ...(fp !== undefined ? { footprint: fp } : {}), rss, cpu: { user: c.user / 1e6, system: c.system / 1e6 }, uptime: process.uptime() };
}

// What process.memory.usage reports: the footprint where macOS gives it, RSS otherwise.
export const memoryOf = (s: Pick<ProcStats, "footprint" | "rss">) => s.footprint ?? s.rss;
