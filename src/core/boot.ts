// Clocks no wall clock step moves. kern.bootsessionuuid changes only on a restart; kern.boottime
// moves with a clock step, so it names no boot. Undefined is "can't tell", never "same".
import type { Sys } from "../sys.ts";

const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
export const isBootId = (v: unknown): v is string => typeof v === "string" && v.length === 36 && UUID.test(v) && v === v.toUpperCase();

export async function bootId(sys: Pick<Sys, "run">): Promise<string | undefined> {
  const r = await sys.run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeoutMs: 5_000 }).catch(() => undefined);
  const v = r?.code === 0 ? r.stdout.trim() : "";
  return UUID.test(v) ? v.toUpperCase() : undefined;
}

export async function monoNow(sys: Pick<Sys, "run">): Promise<number | undefined> {
  const r = await sys.run("/usr/sbin/sysctl", ["-n", "kern.monotonicclock_usecs"], { timeoutMs: 5_000 }).catch(() => undefined);
  const m = r?.code === 0 ? /^(\d+)/.exec(r.stdout.trim()) : null;
  return m ? Math.floor(Number(m[1]) / 1000) : undefined;
}
