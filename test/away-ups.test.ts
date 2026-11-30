// check --away's UPS line, from pmset -g ps.
import { describe, expect, test } from "bun:test";
import { verdict } from "../src/away.ts";
import type { CheckContext } from "../src/checks.ts";
import { parsePowerSource, UPS_LIMIT_MS, upsCheck, upsRow } from "../src/ups.ts";
import { FakeSys } from "./fake.ts";
import { CFG, loopDeps, tempRoot } from "./helpers.ts";

// pmset -g ps as macOS prints it: a desktop Mac with a UPS on USB, on AC and on the UPS's battery;
// a desktop with none; a portable Mac's own battery.
const UPS_AC = "Now drawing from 'AC Power'\n -Example UPS 1500 (id=4128768)\t100%; charged; 0:00 remaining present: true\n";
const UPS_CHARGING = "Now drawing from 'AC Power'\n -Example UPS 1500 (id=4128768)\t87%; charging present: true\n";
const UPS_BATTERY = "Now drawing from 'UPS Power'\n -Example UPS 1500 (id=4128768)\t64%; discharging; 0:21 remaining present: true\n";
const NONE = "Now drawing from 'AC Power'\n";
const BATTERY = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=6488163)\t85%; discharging; 4:12 remaining present: true\n";

describe("pmset -g ps", () => {
  test("a UPS with its level and state; the Mac's own battery isn't one", () => {
    expect(parsePowerSource(UPS_AC)).toEqual({ from: "AC Power", ups: { name: "Example UPS 1500", percent: 100, state: "charged" } });
    expect(parsePowerSource(UPS_CHARGING)?.ups).toEqual({ name: "Example UPS 1500", percent: 87, state: "charging" });
    expect(parsePowerSource(UPS_BATTERY)).toEqual({ from: "UPS Power", ups: { name: "Example UPS 1500", percent: 64, state: "discharging" } });
    expect(parsePowerSource(NONE)).toEqual({ from: "AC Power" });
    expect(parsePowerSource(BATTERY)).toEqual({ from: "Battery Power" });
    expect(parsePowerSource("")).toBeUndefined();
  });
  test("a device name is cut to printable text", () => {
    const odd = parsePowerSource(`Now drawing from 'AC Power'\n -Bad\u001b[2J‮Name${"x".repeat(80)} (id=1)\t50%; charging present: true\n`);
    expect(odd?.ups?.name).toMatch(/^[\x20-\x7e]{1,40}$/);
    expect(odd?.ups?.name).not.toContain("\u001b");
  });
});

describe("the UPS line", () => {
  test("OK on AC through a UPS whatever the plan; WARN on its battery, or none seen under accept; SKIP otherwise", () => {
    const row = (out: string | undefined, plan?: string) => upsRow(out === undefined ? undefined : parsePowerSource(out), plan).status;
    expect([row(UPS_AC, "accept"), row(UPS_CHARGING, "kvm")]).toEqual(["OK", "OK"]);
    expect([row(UPS_BATTERY, "accept"), row(NONE, "accept"), row(BATTERY, "accept")]).toEqual(["WARN", "WARN", "WARN"]);
    for (const plan of ["kvm", "filevault-off", undefined]) expect(row(NONE, plan)).toBe("SKIP");
    expect(row(undefined, "accept")).toBe("SKIP");
  });
  test("reads pmset -g ps with a time ceiling; a failed run reads SKIP", async () => {
    const sys = new FakeSys();
    const seen: number[] = [];
    let out: { code: number; stdout: string; stderr: string } = { code: 0, stdout: NONE, stderr: "" };
    sys.responders.unshift((cmd, args, opts) => {
      if (cmd !== "/usr/bin/pmset" || args.join(" ") !== "-g ps") return undefined;
      seen.push(opts?.timeoutMs ?? -1);
      return out;
    });
    const d = loopDeps(sys, tempRoot());
    const c = { sys, cfg: { ...CFG, away: { restartPlan: "accept" } }, paths: d.paths, uid: 501, serviceUid: 501 } as unknown as CheckContext;
    expect((await upsCheck(c)).status).toBe("WARN");
    expect(seen).toEqual([UPS_LIMIT_MS]);
    expect(UPS_LIMIT_MS).toBeLessThanOrEqual(10_000);
    out = { code: 1, stdout: "", stderr: "timed out" };
    expect((await upsCheck(c)).status).toBe("SKIP");
  });
  test("a WARN never holds the owner back", () => {
    const warn = { name: "UPS", status: "WARN" as const, detail: "" };
    expect(verdict([{ name: "a", status: "OK", detail: "" }, warn])).toStartWith("Ready to leave.");
    expect(verdict([{ name: "a", status: "FAIL", detail: "" }, warn])).toStartWith("1 thing to do");
  });
});
