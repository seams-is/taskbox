// Fixed answers for the live screen's tests: two boxes, one updating and one that needs you.
import type { Read, Machine } from "../src/tui/view.ts";

export const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const ok = (result: Record<string, unknown>, lines: string[] = []): Read => ({ ok: true, result, lines });

export const ANSWERS: Record<string, Record<string, Read>> = {
  "taskbox-1": {
    status: ok({ state: "Updating", release: "3.0.0-rc.7", jobs: [], slots: { total: 2, busy: 0 } }, ["taskbox: Updating. Installing v3.0.0-rc.8."]),
    "op list --state running": ok({ ops: [{ id: "op_1", type: "update", state: "running", phase: "verifying", phases: ["resolving", "downloading", "verifying", "planning", "draining", "installing", "swap", "proving", "installed"], params: { to: "3.0.0-rc.8" } }] }),
    "release list": ok({ releases: [{ version: "3.0.0-rc.8", installed: false, bad: false }, { version: "3.0.0-rc.7", installed: true, bad: false }] }),
    check: ok({ checks: [{ name: "Sleep", status: "OK" }, { name: "Disk", status: "OK" }] }),
  },
  "taskbox-2": {
    status: { ok: false, result: { state: "Needs you", release: "3.0.0-rc.8", jobs: [], slots: { total: 1, busy: 0 } }, lines: ["taskbox: Needs you. The service account isn't logged in.", "Next: Log in as the service account at the box."], fix: "Log in as the service account at the box." },
    "op list --state running": ok({ ops: [] }),
    "release list": ok({ releases: [{ version: "3.0.0-rc.8", installed: true, bad: false }] }),
    check: ok({ checks: [{ name: "Service account logged in", status: "FAIL", detail: "log in as the service account at the box", fix: "type taskbox setup at the box" }, { name: "Disk", status: "OK" }] }),
  },
};

export const RUNNING: Record<string, Read> = {
  status: ok({ state: "Running", release: "3.0.0-rc.8", jobs: [{ name: "build-ios", kind: "macos", since: NOW - 12 * 60_000 }, { name: "test-linux", kind: "linux", since: NOW - 3 * 60_000 }], slots: { total: 2, busy: 2 } }, ["taskbox: Running. 2 jobs: build-ios, for 12 min and test-linux, for 3 min."]),
  "op list --state running": ok({ ops: [] }),
  "release list": ok({ releases: [{ version: "3.0.0-rc.8", installed: true, bad: false }] }),
  check: ok({ checks: [{ name: "Sleep", status: "OK" }, { name: "Disk", status: "OK" }, { name: "Screen Sharing", status: "OK" }] }),
  "logs --tail 20": ok({}, ["12:01 loop: job build-ios started", "12:02 loop: job test-linux started"]),
};

export function machine(name: string, by: Record<string, Read>): Machine {
  const key = { status: "status", ops: "op list --state running", releases: "release list", checks: "check" } as const;
  const got: Machine["got"] = {};
  for (const [k, v] of Object.entries(key)) if (by[v]) got[k as keyof typeof key] = by[v];
  return { name, got, busy: new Set(), at: {}, okAt: NOW };
}
