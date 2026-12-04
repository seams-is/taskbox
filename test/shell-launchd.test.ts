// A real per-user LaunchAgent, only when TASKBOX_LAUNCHD_TEST=1: a test label running /bin/sleep, placed in a
// temp home, started in this user's GUI domain, then booted out and its plist deleted. Never taskbox's own label.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realClock } from "../src/clock.ts";
import { realRun } from "../src/controller/run.ts";
import { install, LABEL, plistPath, remove, running } from "../src/shell/launchagent.ts";

test.if(process.env.TASKBOX_LAUNCHD_TEST === "1")("a per-user LaunchAgent starts as this user and is removed after", async () => {
  const home = mkdtempSync(join(tmpdir(), "la-"));
  const label = `is.seams.taskbox.test-${process.pid}`;
  expect(label).not.toBe(LABEL);
  const p = { run: realRun, uid: process.getuid!(), home, label };
  try {
    const r = await install(p, ["/bin/sleep", "60"], join(home, "agent.log"));
    expect(r).toEqual({ ok: true });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) (up = await running(p)) || (await realClock.sleep(100));
    expect(up).toBe(true);
  } finally {
    await remove(p);
  }
  expect(await running(p)).toBe(false);
  expect(existsSync(plistPath(home, label))).toBe(false);
});
