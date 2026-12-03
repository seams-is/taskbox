// The box's GPU busy share each minute for usage.box (hooks/measure.ts): one one-second powermetrics sample, which only root may run. Box-wide, not per VM.
import type { PlacedMaker } from "../core/passes.ts";
import { GUARD_TICK_MS } from "../guard.ts";
import { type GpuFile, parseGpuBusy, readGpu, writeGpu } from "../measure.ts";
import { jobs } from "../copy/index.ts";

export const GPU_EVERY_MS = 60_000;
export const POWERMETRICS = "/usr/bin/powermetrics";
export const POWERMETRICS_ARGS = ["--samplers", "gpu_power", "-n", "1", "-i", "1000"];

export const gpuPass: PlacedMaker = {
  name: "gpu",
  order: 1100,
  make(c) {
    if (!c.writer) return undefined;
    const root = c.rootUid ?? 0;
    const every = Math.max(1, Math.round(GPU_EVERY_MS / GUARD_TICK_MS));
    let ticks = 0;
    const job = (now: number) => async () => {
      const r = await c.sys.run(POWERMETRICS, POWERMETRICS_ARGS, { timeoutMs: 10_000 }).catch(() => ({ code: -1, stdout: "" }));
      const busy = r.code === 0 ? parseGpuBusy(r.stdout) : undefined;
      const was: GpuFile = readGpu(c.p, root) ?? { v: 1, samples: [] };
      const next: GpuFile = busy === undefined ? { v: 1, samples: was.samples, why: r.code === 0 ? jobs.gpuNoLine : jobs.gpuExited(r.code) } : { v: 1, samples: [...was.samples, { at: now, busy }] };
      if (JSON.stringify(next) !== JSON.stringify(was)) writeGpu(c.p, next, root);
    };
    return {
      name: "gpu",
      at: "after",
      start: (now) => job(now),
      next(now) {
        ticks += 1;
        if (ticks < every) return undefined;
        ticks = 0;
        return job(now);
      },
    };
  },
};
