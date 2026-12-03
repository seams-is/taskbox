// taskbox-1 runs rc.5's updater, which can't change: it proves a new release by rc.5's own rules (test/fixtures/rc5-prove.ts).
// rc.8 rolled back there. Its first guard pass took v2's agent remote as v3's, with no group of its own, and the Accounts row
// then read that missing group ID as -1, which is nogroup's on every Mac: a row OK before the swap failed after it.
// Here rc.9's first start runs on that box, and rc.5's rules judge it as rc.5's box.ts samples it.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { OLD_AGENT_HOME, readRecord, SYSTEM_HOME, SYSTEM_SHELL, writeRecord } from "../src/accounts.ts";
import { keeperBeat } from "../src/broker.ts";
import { paths, REMOTE_SHELL } from "../src/config.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { BROKER_LABEL, readBeat, watchPaths } from "../src/guardwatch.ts";
import { writeRollbackWatch } from "../src/hop.ts";
import { brokerPathsOf } from "../src/keys.ts";
import { v2SettingsPath, writeV2Copy } from "../src/migrate/v2settings.ts";
import { keepingPass } from "../src/passes/keeping.ts";
import { accountsRow } from "../src/rows/accounts.ts";
import { allRows } from "../src/rows/index.ts";
import { brokerBeatRow } from "../src/awaychecks.ts";
import { settings as settingsText, status } from "../src/copy/index.ts";
import { Dir } from "./fake-dir.ts";
import { CFG, fakeLaunchd, tempRoot, testBox } from "./helpers.ts";
import { BEATS_MS, type BeatName, judge } from "./fixtures/rc5-prove.ts";
import rc5Rows from "./fixtures/rc5-check-rows.json";

const me = process.getuid!();
const KEEPER_PID = 7777;

// A box moved from v2.6.1 and then updated by rc.5: remote, the account a person made, is v2's agent and in staff;
// _taskboxgh is taskbox's own, as the install made it; the box holds App keys, but an older undo removed the keeper's plist.
function v2MovedBox() {
  const dir = new Dir()
    .user("remote", { uid: 503, attrs: { UserShell: REMOTE_SHELL, NFSHomeDirectory: OLD_AGENT_HOME, PrimaryGroupID: "20", IsHidden: "0" } })
    .user("_taskboxgh", { uid: me, attrs: { IsHidden: "1", Password: "*", UserShell: SYSTEM_SHELL, NFSHomeDirectory: SYSTEM_HOME, PrimaryGroupID: "470" } })
    .group("_taskboxgh", 470);
  const sys = dir.sys();
  const p = paths(tempRoot(), testBox());
  const cfg = { ...CFG, accounts: { service: "ci", agent: "remote", people: [] } };
  writeRecord({ chown: () => {}, rootUid: me }, p.accountsRecord, { made: { _taskboxgh: { role: "gh", uid: me, guid: `0F0F0F0F-0000-0000-0000-${String(me).padStart(12, "0")}` } }, groups: { _taskboxgh: { gid: 470 } } });
  mkdirSync(dirname(v2SettingsPath(p.app)), { recursive: true });
  writeV2Copy(p.app, { project: "app", accounts: { service: "ci", agent: "remote", people: [] } }, { owner: me });
  mkdirSync(join(p.app, "launchd"), { recursive: true });
  copyFileSync(join(import.meta.dir, "../launchd", `${BROKER_LABEL}.plist`), join(p.app, "launchd", `${BROKER_LABEL}.plist`));
  mkdirSync(dirname(p.guardPlist), { recursive: true });
  mkdirSync(brokerPathsOf(p).keys, { recursive: true });
  writeFileSync(join(brokerPathsOf(p).keys, "runner-1234.pem"), "held");
  mkdirSync(dirname(watchPaths(p).brokerBeat), { recursive: true });
  mkdirSync(rootStateOf(p).dir, { recursive: true });
  const loaded = fakeLaunchd(sys);
  // The keeper beats as it starts (broker.ts keeperBeat): its first beat is written when launchd starts it.
  const bootstrapped: number[] = [];
  sys.responders.unshift((cmd, args) => {
    if (cmd !== "/bin/launchctl") return undefined;
    if (args[0] === "print-disabled") return { code: 0, stdout: "disabled services = {\n}\n", stderr: "" };
    if (args[0] === "bootstrap" && args[2]?.endsWith(`${BROKER_LABEL}.plist`)) bootstrapped.push(sys.now());
    return undefined;
  });
  // No account unlocks the disk.
  sys.responders.unshift((cmd) => (cmd === "/usr/sbin/diskutil" ? { code: 0, stdout: "", stderr: "" } : undefined));
  sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/dscl" && args[1] === "-list" && args[3] === "UserShell" ? { code: 0, stdout: `remote ${REMOTE_SHELL}\n`, stderr: "" } : undefined));
  const logs: string[] = [];
  const c = { sys, cfg, p, log: { write: (l: string) => void logs.push(l) }, writer: true, rootUid: me, chown: () => {} };
  const check = { sys, cfg, paths: p, uid: me, serviceUid: me, rootUid: me };
  return { dir, sys, p, c, check, loaded, bootstrapped, logs };
}

// The rows rc.9's keeping pass can change: the Accounts row, and the key keeper's beat.
async function rowsOf(b: ReturnType<typeof v2MovedBox>): Promise<Record<string, string>> {
  return {
    [settingsText.accountsRowName]: (await accountsRow(b.check as never)).status,
    [status.rowKeyBrokerBeat]: (await brokerBeatRow(b.check as never)).status,
  };
}

describe("rc.5's proof of rc.9's first start on a v2-moved box", () => {
  test.serial("the keeper beats within the guard's first minute, every row OK before is OK after, and remote waits for the proof", async () => {
    const b = v2MovedBox();
    // rc.5's swap: the baseline rows, the keeper's beat before, the rollback watch placed, the box drained for the update.
    const before = await rowsOf(b);
    expect(before[settingsText.accountsRowName]).toBe("OK");
    const swappedAt = b.sys.now();
    const keeperBefore = readBeat(watchPaths(b.p).brokerBeat, me)?.pid;
    writeRollbackWatch(b.p, { v: 1, tag: "v3.0.0-rc.9", to: "/opt/new", back: "/opt/old", placedAt: swappedAt, deadline: swappedAt + 30 * 60_000 });
    expect(existsSync(watchPaths(b.p).brokerPlist)).toBe(false);

    // rc.9's guard starts: its first keeping pass.
    await keepingPass.make(b.c as never)!.start!(b.sys.now())!();
    expect(b.loaded.has(BROKER_LABEL)).toBe(true);
    expect(b.bootstrapped.length).toBe(1);
    expect(b.bootstrapped[0]! - swappedAt).toBeLessThan(60_000);
    await (await keeperBeat(b.sys, watchPaths(b.p).brokerBeat, me, KEEPER_PID))();
    // Nothing changed account records while the release is unproved.
    expect(readRecord(b.p.accountsRecord).made.remote).toBeUndefined();
    expect(b.dir.users.remote!.attrs.IsHidden).toBe("0");

    // rc.5's sample (box.ts signals): the keeper is needed once its plist is there, and its beat is fresh.
    const need: BeatName[] = ["guard", ...(existsSync(watchPaths(b.p).brokerPlist) ? (["keeper"] as const) : []), "loop"];
    expect(need).toContain("keeper");
    const mono = Number((await b.sys.run("/usr/sbin/sysctl", ["-n", "kern.monotonicclock_usecs"])).stdout.split(" ")[0]) / 1000;
    const kb = readBeat(watchPaths(b.p).brokerBeat, me);
    const keeper = !!kb && kb.pid !== keeperBefore && mono >= kb.mono && mono - kb.mono < 120_000;
    expect(b.sys.now() - swappedAt).toBeLessThan(BEATS_MS);
    const rows = await rowsOf(b);
    const proof = judge({ swappedAt, now: b.sys.now(), need, before, proveMs: 30 * 60_000, testJob: false, paused: "the box is drained for this update", s: { beats: { guard: true, keeper, loop: true }, rows, selftest: "none" } });
    expect(proof).toMatchObject({ kind: "pass" });

    // Proved: the next pass takes remote as v3's agent, with no group of its own, and the Accounts row stays OK beside nogroup.
    writeRollbackWatch(b.p, { v: 1, tag: "v3.0.0-rc.9", to: "/opt/new", back: "/opt/old", placedAt: swappedAt, deadline: swappedAt + 30 * 60_000, proved: true });
    await keepingPass.make(b.c as never)!.start!(b.sys.now())!();
    expect(readRecord(b.p.accountsRecord).made.remote).toMatchObject({ role: "placed", uid: 503 });
    expect(readRecord(b.p.accountsRecord).groups?.remote).toBeUndefined();
    expect(b.dir.groups.nogroup?.gid).toBe(-1);
    expect(await accountsRow(b.check as never)).toMatchObject({ status: "OK" });
  });

  test("every check row's name is byte for byte rc.5's, as rc.5 matches rows by name", () => {
    const now = [...new Set(allRows().filter((r) => r.in.includes("check")).map((r) => r.name))].sort();
    expect(now).toEqual(rc5Rows);
    expect(readFileSync(join(import.meta.dir, "fixtures/rc5-check-rows.json"), "utf8")).toBe(`${JSON.stringify(now, null, 1)}\n`);
  });
});
