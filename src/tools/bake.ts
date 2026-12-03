// The bake: one trusted boot of the pinned image, network blocked but for DNS to the box, one
// generation shared read-only. It runs no job's code; job VMs clone the stopped VM.
import { within } from "../clock.ts";
import type { Kind } from "../settings/kinds.ts";
import type { Sys } from "../sys.ts";
import type { NetPolicy, VmEngine } from "../vm.ts";
import { type BaseRecord, baseNameFor, pinKey, writeBase } from "./base.ts";
import { statSync } from "node:fs";
import { bakeScript, sealScript, SHARE_TAG, SHUTDOWN, TOOL_CACHE_PROBE, toolCacheOf } from "./guest.ts";
import { type Generation, hashFile, type Store } from "./store.ts";
import { jobs } from "../copy/index.ts";

// Softnet takes a rule with a port over one without, so DNS to the box gets through.
export const BAKE_NET: NetPolicy = { block: ["0.0.0.0/0"], isolatedFromBox: true, boxDns: true };

export const GUEST_TRIES = 60;
export const GUEST_WAIT_MS = 5_000;
export const SCRIPT_MS = 30 * 60_000;
export const SHUTDOWN_MS = 3 * 60_000;

export interface BakeDeps {
  engine: VmEngine;
  sys: Pick<Sys, "now" | "sleep">;
  log(line: string): void;
  size: { cpus: number; memoryMB: number };
  guest: { user: string; loginShell: string[] };
  // One VM start at a time, until the guest answers.
  gate?: () => Promise<(() => void) | undefined>;
  stopIf?: () => string | false;
  step?: (text: string) => void;
}

export type Baked = { ok: true; base: BaseRecord } | { ok: false; why: string; stopped?: boolean };

class Stop extends Error {}

export async function bake(d: BakeDeps, s: Store, kind: Kind, image: string, gen: Generation): Promise<Baked> {
  const name = baseNameFor(kind, gen.id, image);
  const e = d.engine;
  const check = () => {
    const why = d.stopIf?.();
    if (why) throw new Stop(why);
  };
  let proc: { exited: Promise<number>; kill(): void } | undefined;
  let leave: (() => void) | undefined;
  let exited = false;
  try {
    check();
    // A bake cut short by an update or a restart leaves a half-made base.
    await e.stop(name, 10).catch(() => undefined);
    await e.delete(name).catch(() => undefined);
    if (d.gate) {
      leave = await d.gate();
      if (!leave) throw new Stop(jobs.bakeGateTooLong);
    }
    check();
    d.step?.(jobs.bakeCloning(kind));
    if ((await e.clone(image, name)).code !== 0) throw new Error(jobs.bakeCloneFailed);
    if ((await e.size(name, d.size.cpus, d.size.memoryMB)).code !== 0) throw new Error(jobs.bakeSetFailed);
    d.step?.(jobs.bakeStarting(kind));
    proc = e.startBake(name, BAKE_NET, { path: gen.dir, tag: SHARE_TAG });
    void proc.exited.then(() => (exited = true)).catch(() => (exited = true));
    let up = false;
    for (let i = 0; i < GUEST_TRIES && !exited; i++) {
      const r = await e.exec(name, ["/usr/bin/true"], undefined, 20_000).catch(() => ({ code: -1 }));
      if (r.code === 0) {
        up = true;
        break;
      }
      await d.sys.sleep(GUEST_WAIT_MS);
    }
    leave?.();
    leave = undefined;
    if (!up) throw new Error(jobs.bakeGuestNeverAnswered(kind));
    check();
    const sealed = await e.exec(name, ["/usr/bin/sudo", "-n", "/bin/sh", "-s"], sealScript(kind), 120_000).catch((x: Error) => ({ code: -1, stdout: "", stderr: x.message }));
    if (sealed.code !== 0 || !/(^|\n)sealed\s*$/.test(sealed.stdout)) throw new Error(jobs.bakeSshNotOff(kind, (sealed.stderr || sealed.stdout).trim().split("\n").pop()?.slice(0, 160) || jobs.bakeExit(sealed.code)));
    const said = await e.exec(name, [...d.guest.loginShell, TOOL_CACHE_PROBE], undefined, 30_000).catch(() => ({ code: -1, stdout: "" }));
    const toolCache = toolCacheOf(said.code === 0 ? said.stdout : "");
    d.step?.(jobs.bakeBaking(kind));
    const r = await e.exec(name, ["/usr/bin/sudo", "-n", "/bin/sh", "-s"], bakeScript(kind, gen.id, gen.manifest, toolCache, d.guest.user), SCRIPT_MS);
    if (r.code !== 0 || !/(^|\n)baked\s*$/.test(r.stdout)) throw new Error(jobs.bakeStepFailed((r.stderr || r.stdout).trim().split("\n").pop()?.slice(0, 160) ?? jobs.bakeExit(r.code)));
    // The guest shuts itself down so its disk is whole. Its exec may end with the connection.
    await e.exec(name, SHUTDOWN[kind], undefined, 30_000).catch(() => undefined);
    const until = d.sys.now() + SHUTDOWN_MS;
    while (!exited && d.sys.now() < until) await within(d.sys, proc.exited, 2_000);
    if (!exited) throw new Error(jobs.bakeGuestNoShutdown(kind));
    proc = undefined;
    // Not checked again: the base never boots again, and anything that could change it runs as
    // the service account, which could change the record too.
    const disk = await hashFile(e.diskPath(name));
    if (!disk) throw new Error(jobs.bakeDiskUnreadable);
    let diskBytes: number | undefined;
    try {
      diskBytes = statSync(e.diskPath(name)).blocks * 512;
    } catch {}
    const base: BaseRecord = { v: 1, name, kind, image, gen: gen.id, entries: gen.manifest.entries.map(pinKey), diskSha256: disk.hex, ...(diskBytes !== undefined ? { diskBytes } : {}), bakedAt: d.sys.now() };
    writeBase(s, base);
    d.log(jobs.bakeDone(name, gen.manifest.entries.length));
    return { ok: true, base };
  } catch (err) {
    leave?.();
    if (proc) {
      await e.stop(name, 10).catch(() => undefined);
      proc.kill();
    }
    await e.delete(name).catch(() => undefined);
    const why = (err as Error).message;
    d.log(jobs.bakeEnded(kind, err instanceof Stop ? jobs.bakeStopped : jobs.bakeFailed, why));
    return { ok: false, why, ...(err instanceof Stop ? { stopped: true } : {}) };
  }
}
