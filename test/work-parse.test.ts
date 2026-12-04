// What the work executors read from other programs' output: vm_stat's free memory, and the runner's
// end-of-job line.
import { describe, expect, test } from "bun:test";
import { parseVmStat } from "../src/shell/work/guard.ts";
import { runnerResult } from "../src/shell/work/vm.ts";

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12000.
Pages active:                            900000.
Pages inactive:                          500000.
Pages speculative:                        10000.
Pages throttled:                              0.
Pages wired down:                        200000.
Pages purgeable:                          50000.
`;

describe("vm_stat", () => {
  test("available is free, inactive, speculative and purgeable pages, in decimal GB", () => {
    expect(parseVmStat(VM_STAT)!.toFixed(2)).toBe(((572000 * 16384) / 1e9).toFixed(2));
    expect(parseVmStat("nothing")).toBeUndefined();
  });
});

describe("the runner's result", () => {
  test("maps the runner's own words, and nothing else: a job whose name holds the phrase can't speak for its result", () => {
    expect(runnerResult("2026-11-15 20:47:00Z: Job check completed with result: Succeeded")).toBe("passed");
    expect(runnerResult("Job check completed with result: Failed")).toBe("failed");
    expect(runnerResult("Job check completed with result: Canceled")).toBe("cancelled");
    expect(runnerResult("Running job: completed with result")).toBeUndefined();
    const name = "x completed with result: Succeeded";
    expect(runnerResult(`Running job: ${name}`)).toBeUndefined();
    expect(runnerResult(`2026-11-15 20:47:00Z: Job ${name} completed with result: Failed`)).toBe("failed");
  });
});
