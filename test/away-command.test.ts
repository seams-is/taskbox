// `taskbox check --away` (src/away.ts, awaychecks.ts, ups.ts): row statuses, the verdict, and what
// remote may see. No row names a user; remote sees no details.
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { away, AWAY_ANSWERS, AWAY_ONLY, awayAnswer, verdict } from "../src/away.ts";
import { macosUpdatesRow, powerRestartRow, restartPlanRow } from "../src/awaychecks.ts";
import { type CheckContext, PRESTART } from "../src/checks.ts";
import { parsePowerSource, UPS_LIMIT_MS, upsCheck, upsRow } from "../src/ups.ts";
import { FakeSys } from "./fake.ts";
import { CFG, loopDeps, tempRoot } from "./helpers.ts";

type Respond = (cmd: string, args: string[]) => { code: number; stdout: string } | undefined;
function box(o: { uid?: number; away?: Record<string, unknown>; respond?: Respond } = {}) {
  const sys = new FakeSys();
  if (o.respond) sys.responders.unshift((cmd, args) => {
    const r = o.respond!(cmd, args);
    return r ? { ...r, stderr: "" } : undefined;
  });
  // A box nobody has readied to leave.
  sys.fallbacks.push((cmd, args) => {
    const no = (stderr: string, code = 1) => ({ code, stdout: "", stderr });
    const yes = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (cmd === "/usr/bin/defaults") return no("The domain/default pair does not exist\n");
    if (cmd === "/usr/bin/pmset") return yes(args[1] === "ps" ? "Now drawing from 'AC Power'\n" : " sleep 1\n");
    if (cmd === "/usr/bin/id" && args[1] === "remote") return no("id: remote: no such user\n");
    if (cmd === "/usr/bin/dscl" && args[2] === "/Groups/admin") return yes("GroupMembership: root\n");
    if (cmd === "/usr/bin/dscl" && args[2] === "/Users/ci") return yes("GeneratedUID: 5C0F1A2B-0000-4000-8000-000000000502\n");
    if (cmd === "/usr/sbin/diskutil") return yes("Cryptographic users for disk3s5 (1 found)\n+-- 7D1E2F30-0000-4000-8000-000000000501\n    Type: Local Open Directory User\n");
    if (cmd.endsWith("/tailscale")) return no("failed to connect to local tailscaled\n");
    if (cmd === "/bin/launchctl" && args[0] === "print") return no("Could not find service\n", 113);
    if (cmd === "/usr/sbin/sysadminctl" && args.join(" ") === "-screenLock status") return no("screenLock is off\n", 0);
    return undefined;
  });
  const d = loopDeps(sys, tempRoot());
  mkdirSync(d.paths.projectState, { recursive: true });
  const c = { sys, cfg: { ...CFG, ...(o.away ? { away: o.away } : {}) }, paths: d.paths, uid: o.uid ?? 501, serviceUid: 501 } as unknown as CheckContext;
  return { sys, d, c };
}

const OWN = "/Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates";
const MANAGED = "/Library/Managed Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates";
const prefs = (values: Record<string, string>): Respond => (cmd, args) => (cmd === "/usr/bin/defaults" ? (`${args[1]} ${args[2]}` in values ? { code: 0, stdout: `${values[`${args[1]} ${args[2]}`]}\n` } : { code: 1, stdout: "" }) : undefined);
const pmset = (out: string): Respond => (cmd) => (cmd === "/usr/bin/pmset" ? { code: 0, stdout: out } : undefined);
const fv = (on: string, auto: string | null): Respond => (cmd, args) => (cmd === "/usr/bin/fdesetup" ? { code: 0, stdout: `${on}\n` } : cmd === "/usr/bin/defaults" && args[2] === "autoLoginUser" ? (auto ? { code: 0, stdout: `${auto}\n` } : { code: 1, stdout: "" }) : undefined);
const fileVault = (c: CheckContext) => PRESTART.find(([n]) => n === "FileVault")![1](c);

describe("row statuses", () => {
  const rows: [string, (c: CheckContext) => Promise<{ status: string }>, Parameters<typeof box>[0], string][] = [
    ["macOS updates off", macosUpdatesRow, { respond: prefs({ [OWN]: "0" }) }, "OK"],
    ["macOS updates not set", macosUpdatesRow, { respond: prefs({}) }, "FAIL"],
    ["a managed setting wins over the box's own", macosUpdatesRow, { respond: prefs({ [MANAGED]: "1", [OWN]: "0" }) }, "FAIL"],
    ["restart after power loss off", powerRestartRow, { respond: pmset(" autorestart          0\n") }, "FAIL"],
    ["no restart plan", restartPlanRow, {}, "FAIL"],
    ["filevault-off with FileVault on", restartPlanRow, { away: { restartPlan: "filevault-off" }, respond: fv("true", "taskbox") }, "FAIL"],
    ["filevault-off logging in as another user", restartPlanRow, { away: { restartPlan: "filevault-off" }, respond: fv("false", "pat") }, "FAIL"],
    // FileVault off holds VMs back unless the owner chose that plan.
    ["FileVault off before a VM, with no plan", fileVault, { respond: fv("false", null) }, "FAIL"],
    ["FileVault off before a VM, under filevault-off", fileVault, { away: { restartPlan: "filevault-off" }, respond: fv("false", null) }, "OK"],
    ["FileVault off before a VM, under kvm", fileVault, { away: { restartPlan: "kvm" }, respond: fv("false", null) }, "FAIL"],
  ];
  test.each(rows)("%s", async (_n, row, o, status) => expect((await row(box(o).c)).status).toBe(status));

  test("logged in: counts other users and names none", async () => {
    const who = "ci       console  Nov 18 09:00\npat      ttys001  Nov 18 09:01\nsam      console  Nov 18 09:02\n";
    const r = await AWAY_ONLY.find(([n]) => n === "Logged in")![1](box({ respond: (cmd) => (cmd === "/usr/bin/who" ? { code: 0, stdout: who } : undefined) }).c);
    expect(r.status).toBe("FAIL");
    expect(r.detail).not.toMatch(/pat|sam/);
  });
});

describe("the UPS row", () => {
  const UPS_AC = "Now drawing from 'AC Power'\n -Example UPS 1500 (id=4128768)\t100%; charged; 0:00 remaining present: true\n";
  const UPS_BATTERY = "Now drawing from 'UPS Power'\n -Example UPS 1500 (id=4128768)\t64%; discharging; 0:21 remaining present: true\n";
  const BATTERY = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=6488163)\t85%; discharging; 4:12 remaining present: true\n";

  test("pmset -g ps: a UPS with its level; the Mac's own battery isn't one; a device name is cut to printable text", () => {
    expect(parsePowerSource(UPS_AC)).toEqual({ from: "AC Power", ups: { name: "Example UPS 1500", percent: 100, state: "charged" } });
    expect(parsePowerSource(BATTERY)).toEqual({ from: "Battery Power" });
    expect(parsePowerSource("")).toBeUndefined();
    const odd = parsePowerSource(`Now drawing from 'AC Power'\n -Bad\u001b[2J‮Name${"x".repeat(80)} (id=1)\t50%; charging present: true\n`);
    expect(odd?.ups?.name).toMatch(/^[\x20-\x7e]{1,40}$/);
  });

  test("OK through a UPS, WARN on its battery, SKIP when pmset fails; a WARN never holds the owner back", async () => {
    expect(upsRow(parsePowerSource(UPS_AC), "kvm").status).toBe("OK");
    expect(upsRow(parsePowerSource(UPS_BATTERY), "accept").status).toBe("WARN");
    let out = { code: 1, stdout: "", stderr: "timed out" };
    const seen: number[] = [];
    const { c, sys } = box({ away: { restartPlan: "accept" } });
    sys.responders.unshift((cmd, args, opts) => (cmd === "/usr/bin/pmset" && args.join(" ") === "-g ps" ? (seen.push(opts?.timeoutMs ?? -1), out) : undefined));
    expect((await upsCheck(c)).status).toBe("SKIP");
    expect(seen).toEqual([UPS_LIMIT_MS]);
    out = { code: 0, stdout: UPS_BATTERY, stderr: "" };
    expect((await upsCheck(c)).status).toBe("WARN");
    const warn = { name: "UPS", status: "WARN" as const, detail: "" };
    expect(verdict([{ name: "a", status: "OK", detail: "" }, warn])).toStartWith("Ready to leave.");
  });
});

describe("the verdict and --json", () => {
  test("Ready to leave, or how many things to do; a row that waits by itself isn't one", () => {
    const wait = { name: "Images", status: "FAIL" as const, detail: "the macOS image isn't on the box yet. Nothing to do: wait for its download" };
    const todo = { name: "Sleep", status: "FAIL" as const, detail: "the box sleeps. At the box: ..." };
    expect(verdict([wait])).toStartWith("Ready to leave");
    expect(verdict([wait, todo, todo])).toStartWith("2 things");
  });

  test("taskbox check --away prints every row and exits 1 on a box not ready", async () => {
    const { c, d, sys } = box();
    const said: string[] = [];
    expect(await away(c, { sys, paths: d.paths, uid: 501, serviceUid: 501, say: (l) => said.push(l), ask: async () => "" })).toBe(1);
    for (const [n] of AWAY_ONLY) expect(said.some((l) => l.includes(` ${n}`))).toBe(true);
  });

  test("details only for ci and root: --json as remote is one line with none", async () => {
    const checks = [{ name: "Sleep", status: "FAIL" as const, detail: "the box sleeps" }];
    expect(awayAnswer(checks, true).checks[0]).toEqual(checks[0]);
    expect(awayAnswer(checks, false).checks[0]).toEqual({ name: "Sleep", status: "FAIL" });
    const { c, d, sys } = box({ uid: 502 });
    const said: string[] = [];
    await away(c, { sys, paths: d.paths, uid: 502, serviceUid: 501, say: (l) => said.push(l), ask: async () => "" }, true);
    expect(said).toHaveLength(1);
    const v = JSON.parse(said[0]!);
    expect(v).toMatchObject({ answers: AWAY_ANSWERS, kind: "away" });
    expect(v.checks.every((k: Record<string, unknown>) => !("detail" in k))).toBe(true);
  });
});
