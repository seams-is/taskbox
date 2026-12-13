// This process's own memory, CPU and uptime, and Workshop.app's memory and uptime, read in process: no program runs.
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
// macOS SDK): ri_uuid[16] then uint64_t fields, ri_phys_footprint the eighth of them, so at byte 16 + 7 * 8 = 72,
// and ri_proc_start_abstime the ninth, at 80; the struct is 16 + 35 * 8 = 296 bytes. ri_phys_footprint is the
// counter task_info(TASK_VM_INFO).phys_footprint reads.
// Another process's needs no task port: XNU's proc_pid_rusage (bsd/kern/proc_info.c) asks only
// proc_security_policy(p, PROC_INFO_CALL_PIDRUSAGE, flavor, CHECK_SAME_USER), which passes when the caller's uid is
// the target's (or the caller holds PRIV_GLOBAL_PROC_INFO). The only other process Workshop reads is Workshop.app,
// which runs as the same user.
const RUSAGE_INFO_V4 = 4;
const V4_SIZE = 296;
const PHYS_FOOTPRINT = 72;
const START_ABSTIME = 80;
type Libc = {
  symbols: {
    getpid: () => number;
    proc_pid_rusage: (pid: number, flavor: number, buf: unknown) => number;
    mach_absolute_time: () => bigint;
    mach_timebase_info: (info: unknown) => number;
  };
};
let libc: Libc | undefined;
const sys = () =>
  (libc ??= dlopen("/usr/lib/libSystem.B.dylib", {
    getpid: { args: [], returns: FFIType.i32 },
    proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    mach_absolute_time: { args: [], returns: FFIType.u64 },
    mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
  }) as unknown as Libc);
const info = new Uint8Array(V4_SIZE);

// A process's footprint and when it started (mach_absolute_time's clock), or undefined if macOS doesn't answer.
function rusage(pid?: number): { footprint: number; start: bigint } | undefined {
  try {
    const s = sys().symbols;
    if (s.proc_pid_rusage(pid ?? s.getpid(), RUSAGE_INFO_V4, ptr(info)) !== 0) return undefined;
    const v = new DataView(info.buffer);
    const footprint = Number(v.getBigUint64(PHYS_FOOTPRINT, true));
    return footprint > 0 ? { footprint, start: v.getBigUint64(START_ABSTIME, true) } : undefined;
  } catch {
    return undefined;
  }
}

// This process's phys_footprint, or undefined if macOS doesn't answer.
export const footprint = (): number | undefined => rusage()?.footprint;

// Another process of this user's (Workshop.app, by the pid its socket connection gave): its footprint, and its
// uptime in seconds from its start, on mach_absolute_time's clock, which stops while the Mac sleeps.
export function other(pid: number): { footprint: number; uptime: number } | undefined {
  if (process.platform !== "darwin" || !Number.isInteger(pid) || pid < 1) return undefined;
  const r = rusage(pid);
  if (!r) return undefined;
  try {
    const s = sys().symbols;
    const tb = new Uint32Array(2); // mach_timebase_info_data_t: numer, denom
    if (s.mach_timebase_info(ptr(tb)) !== 0 || !tb[1]) return undefined;
    const ticks = BigInt(s.mach_absolute_time()) - r.start;
    return { footprint: r.footprint, uptime: ticks > 0n ? Number((ticks * BigInt(tb[0]!)) / BigInt(tb[1])) / 1e9 : 0 };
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
