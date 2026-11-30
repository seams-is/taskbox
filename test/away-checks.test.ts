// check --away's rows (src/awaychecks.ts): GitHub, the heartbeat, automatic macOS updates, restart
// after power loss, the restart plan and FileVault, each from fakes. Each row's status is checked.
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { AWAY_ROWS, githubRow, heartbeatRow, macosUpdatesRow, powerRestartRow, restartPlanRow } from "../src/awaychecks.ts";
import { beatFor } from "../src/beat.ts";
import { CHECK_EXTRA, type CheckContext } from "../src/checks.ts";
import { GitHubError } from "../src/ghfail.ts";
import type { GitHub } from "../src/github.ts";
import { writeLoopState } from "../src/loop.ts";
import { FakeSys } from "./fake.ts";
import { CFG, loopDeps, tempRoot } from "./helpers.ts";

function ctx(o: { uid?: number; away?: Record<string, unknown>; respond?: (cmd: string, args: string[]) => { code: number; stdout: string } | undefined } = {}): CheckContext & { sys: FakeSys } {
  const sys = new FakeSys();
  if (o.respond) sys.responders.unshift((cmd, args) => {
    const r = o.respond!(cmd, args);
    return r ? { ...r, stderr: "" } : undefined;
  });
  const d = loopDeps(sys, tempRoot());
  mkdirSync(d.paths.projectState, { recursive: true });
  return { sys, cfg: { ...CFG, ...(o.away ? { away: o.away } : {}) }, paths: d.paths, uid: o.uid ?? 501, serviceUid: 501 } as never;
}
const gh = (f: () => Promise<{ offsetS: number | null }>) => ({ appCheck: f }) as unknown as GitHub;

type Respond = (cmd: string, args: string[]) => { code: number; stdout: string } | undefined;
const prefs = (values: Record<string, string>): Respond => (cmd, args) => (cmd === "/usr/bin/defaults" ? (`${args[1]} ${args[2]}` in values ? { code: 0, stdout: `${values[`${args[1]} ${args[2]}`]}\n` } : { code: 1, stdout: "" }) : undefined);
const OWN = "/Library/Preferences/com.apple.SoftwareUpdate";
const MANAGED = "/Library/Managed Preferences/com.apple.SoftwareUpdate";
const pmset = (out: string): Respond => (cmd) => (cmd === "/usr/bin/pmset" ? { code: 0, stdout: out } : undefined);
const fv = (on: string, auto: string | null): Respond => (cmd, args) => (cmd === "/usr/bin/fdesetup" ? { code: 0, stdout: `${on}\n` } : cmd === "/usr/bin/defaults" && args[2] === "autoLoginUser" ? (auto ? { code: 0, stdout: `${auto}\n` } : { code: 1, stdout: "" }) : undefined);
const autoOn: Respond = (cmd, args) => (cmd === "/usr/bin/defaults" ? (args[2] === "AutomaticallyInstallMacOSUpdates" ? { code: 0, stdout: "1\n" } : { code: 1, stdout: "" }) : undefined);

describe("each row's status", () => {
  const fileVault = async (c: CheckContext) => (await import("../src/checks.ts")).PRESTART.find(([n]) => n === "FileVault")![1](c);
  const rows: [string, (c: CheckContext) => Promise<{ status: string }>, Parameters<typeof ctx>[0], string][] = [
    ["macOS updates off", macosUpdatesRow, { respond: prefs({ [`${OWN} AutomaticallyInstallMacOSUpdates`]: "0" }) }, "OK"],
    ["macOS updates on", macosUpdatesRow, { respond: prefs({ [`${OWN} AutomaticallyInstallMacOSUpdates`]: "1" }) }, "FAIL"],
    ["macOS updates not set", macosUpdatesRow, { respond: prefs({}) }, "FAIL"],
    ["a managed setting wins over the box's own", macosUpdatesRow, { respond: prefs({ [`${MANAGED} AutomaticallyInstallMacOSUpdates`]: "1", [`${OWN} AutomaticallyInstallMacOSUpdates`]: "0" }) }, "FAIL"],
    ["macOS updates on, under a plan past FileVault", macosUpdatesRow, { away: { restartPlan: "kvm" }, respond: autoOn }, "OK"],
    ["macOS updates on, under accept", macosUpdatesRow, { away: { restartPlan: "accept" }, respond: autoOn }, "FAIL"],
    ["restart after power loss on", powerRestartRow, { respond: pmset(" sleep 0\n autorestart          1\n") }, "OK"],
    ["restart after power loss off", powerRestartRow, { respond: pmset(" autorestart          0\n") }, "FAIL"],
    ["a Mac with no such setting", powerRestartRow, { respond: pmset(" sleep 0\n") }, "SKIP"],
    ["no restart plan", restartPlanRow, {}, "FAIL"],
    ["plan kvm", restartPlanRow, { away: { restartPlan: "kvm" } }, "OK"],
    ["plan accept", restartPlanRow, { away: { restartPlan: "accept" } }, "OK"],
    ["filevault-off with FileVault off and ci logging in", restartPlanRow, { away: { restartPlan: "filevault-off" }, respond: fv("false", "taskbox") }, "OK"],
    ["filevault-off with FileVault on", restartPlanRow, { away: { restartPlan: "filevault-off" }, respond: fv("true", "taskbox") }, "FAIL"],
    ["filevault-off with no automatic login", restartPlanRow, { away: { restartPlan: "filevault-off" }, respond: fv("false", null) }, "FAIL"],
    ["filevault-off logging in as another user", restartPlanRow, { away: { restartPlan: "filevault-off" }, respond: fv("false", "pat") }, "FAIL"],
    ["FileVault off before a VM, with no plan", fileVault, { respond: fv("false", null) }, "FAIL"],
    ["FileVault off before a VM, under filevault-off", fileVault, { away: { restartPlan: "filevault-off" }, respond: fv("false", null) }, "OK"],
    ["FileVault off before a VM, under kvm", fileVault, { away: { restartPlan: "kvm" }, respond: fv("false", null) }, "FAIL"],
  ];
  for (const [name, row, o, status] of rows) test(name, async () => expect((await row(ctx(o))).status).toBe(status));
});

describe("the GitHub row", () => {
  test("as ci: the App's key and the clock; a clock minutes off or a gone installation fails", async () => {
    expect((await githubRow(ctx(), gh(async () => ({ offsetS: 3 })))).status).toBe("OK");
    expect(await githubRow(ctx(), gh(async () => ({ offsetS: -300 })))).toMatchObject({ status: "FAIL", detail: expect.stringContaining("5 min slow") });
    const gone = await githubRow(ctx(), gh(async () => {
      throw new GitHubError("gone", 404, "x");
    }));
    expect(gone).toMatchObject({ status: "FAIL", detail: expect.stringContaining("(404)") });
  });

  test("as anyone else: the loop's last runner request, with no key read", async () => {
    const c = ctx({ uid: 502 });
    expect((await githubRow(c)).status).toBe("SKIP");
    writeLoopState(c.paths, { github: { failures: 0, since: null, last: null, status: null, offsetS: null, waitUntil: null, at: c.sys.now() - 10 * 60_000, threshold: 3 } });
    expect((await githubRow(c)).status).toBe("OK");
    writeLoopState(c.paths, { github: { failures: 3, since: c.sys.now(), last: "key", status: 401, offsetS: null, waitUntil: null, at: c.sys.now(), threshold: 3 } });
    expect((await githubRow(c)).status).toBe("FAIL");
  });
});

test("the heartbeat row: SKIP with no beat, OK within the deadline, FAIL past it", async () => {
  const c = ctx();
  expect((await heartbeatRow(c)).status).toBe("SKIP");
  writeLoopState(c.paths, { slotCount: 1 }, { slot: 1, patch: { slot: "idle", beat: beatFor("idle", c.sys.now()) } });
  expect((await heartbeatRow(c)).status).toBe("OK");
  writeLoopState(c.paths, { slotCount: 1 }, { slot: 1, patch: { slot: "idle", beat: beatFor("idle", c.sys.now() - 60 * 60_000) } });
  expect((await heartbeatRow(c)).status).toBe("FAIL");
});

test("check runs the away rows last, without the restart plan", () => {
  expect(CHECK_EXTRA.slice(-AWAY_ROWS.length).map(([n]) => n)).toEqual(["GitHub", "Loop heartbeat", "macOS updates", "Restart after power loss"]);
});

test("the log in memory keeps the last 10,000 lines", async () => {
  const { Log, LOG_LINES_KEPT } = await import("../src/log.ts");
  const log = new Log();
  for (let i = 0; i <= LOG_LINES_KEPT; i++) log.write(`line ${i}`);
  expect(log.lines).toHaveLength(LOG_LINES_KEPT);
  expect(log.lines[0]).toEndWith(" line 1");
});
