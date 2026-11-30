// The acceptance criteria for the real box (src/timings.ts acceptance), from its job lines.
import { describe, expect, test } from "bun:test";
import type { Config } from "../src/config.ts";
import type { JobRecord } from "../src/jobs.ts";
import { acceptance } from "../src/timings.ts";
import { CFG } from "./helpers.ts";

const M = 60_000;
const T0 = 1_800_000_000_000;
const C2: Config = { ...CFG, vmsAtOnce: 2, linux: { label: "taskbox-linux", image: CFG.image.replace("tahoe", "x"), vmCpus: 4, vmMemoryMB: 8192 } };
const byId = (c: ReturnType<typeof acceptance>, id: string) => c.find((x) => x.id === id)!;
const line = (o: { at: number; run: number; vk?: "macos" | "linux"; queued?: number; cls?: string; result?: JobRecord["result"]; vmDeleted?: boolean }): JobRecord => ({
  v: 1,
  startedAt: T0 + o.at - 60_000,
  jobAt: T0 + o.at,
  endedAt: T0 + o.at + o.run,
  repo: "o/r",
  vmKind: o.vk ?? "linux",
  result: o.result ?? "passed",
  vmDeleted: o.vmDeleted ?? true,
  guard: "ok",
  ...(o.cls ? { className: o.cls } : {}),
  phases: { ...(o.queued !== undefined ? { queued: o.queued } : {}), runnerStarted: 50_000, jobStarted: 60_000, jobDone: 60_000 + o.run },
});
const now = T0 + 10 * 3600_000;

describe("the acceptance criteria", () => {
  test("Linux bursts: both slots busy passes; one slot idle through the burst fails; a macOS job in the other slot counts", () => {
    const two = [0, 0, 3, 3].map((a) => line({ at: a * M, run: 3 * M }));
    expect(byId(acceptance(C2, two, [], now, false), "linux-burst")).toMatchObject({ status: "PASS", value: "100%" });
    const one = [0, 3, 6, 9].map((a) => line({ at: a * M, run: 2.5 * M }));
    expect(byId(acceptance(C2, one, [], now, false), "linux-burst")).toMatchObject({ status: "FAIL", value: "43%" });
    expect(byId(acceptance(CFG, two, [], now, false), "linux-burst").status).toBe("NOT MEASURED");
  });
  test("give-ways per busy hour, VMs deleted, and box failures", () => {
    const jobs = [line({ at: 0, run: M }), line({ at: 30 * M, run: M, vmDeleted: false }), line({ at: 70 * M, run: M, result: "box failure" })];
    const gave = Array.from({ length: 9 }, (_, i) => ({ at: T0 + i * M }));
    const c = acceptance(C2, jobs, gave, now, true);
    expect(byId(c, "give-ways")).toMatchObject({ status: "FAIL", value: "4.5" });
    expect(byId(acceptance(C2, jobs, gave, now, false), "give-ways").status).toBe("PASS");
    expect(byId(c, "vms-deleted")).toMatchObject({ status: "FAIL", value: "1 not deleted" });
    expect(byId(c, "box-failures")).toMatchObject({ status: "FAIL", value: "33.3%" });
    // Only the last 48 h count.
    const old = [line({ at: -60 * 3600_000, run: M, vmDeleted: false })];
    expect(byId(acceptance(C2, old, [], now, true), "vms-deleted").status).toBe("NOT MEASURED");
  });
});
