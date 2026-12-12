// What the work executors read from other programs' output: macOS's memory pressure, and the runner's
// end-of-job line; and the memory budget the guard admits VMs by.
import { describe, expect, test } from "bun:test";
import { hostReserveGB, vmBudgetGB } from "../src/engine/index.ts";
import { pressureOf } from "../src/shell/work/guard.ts";
import { runnerResult } from "../src/shell/work/vm.ts";

describe("memory pressure", () => {
  test("XNU's dispatch levels: 1 normal, 2 warning, 4 critical; anything else is unread", () => {
    expect(["1", "2", "4\n"].map(pressureOf)).toEqual(["normal", "warning", "critical"]);
    for (const x of ["0", "3", "", "high", undefined]) expect(pressureOf(x)).toBeUndefined();
  });
});

describe("the host's reserve", () => {
  test("a quarter of the RAM, at least 4 GB; VMs budget the rest", () => {
    expect([8, 16, 32, 64, 128].map(hostReserveGB)).toEqual([4, 4, 8, 16, 32]);
    expect([8, 16, 32, 64, 128].map(vmBudgetGB)).toEqual([4, 12, 24, 48, 96]);
    expect(vmBudgetGB(2)).toBe(0);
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
