// A fresh box's first trust.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { firstTrust, TRUST_ID } from "../src/cmd/confirm.ts";
import { paths } from "../src/config.ts";
import { readTrust, trustRow, trustWaiting, TRUST_WAITS, writeTrust } from "../src/trust.ts";
import { startUpdateOp } from "../src/update/start.ts";
import { FakeSys } from "./fake.ts";
import { CFG, tempRoot, testBox } from "./helpers.ts";

const ME = process.getuid!();
const FP = `SHA256:${"A".repeat(43)}`;
const own = { rootUid: ME, chown: () => {} };

describe("the release keys at the box's screen", () => {
  test("no record waits on nothing; an unchecked one, or one that can't be read, waits", async () => {
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.installId), { recursive: true });
    expect(trustWaiting(p, ME)).toBeUndefined();
    writeTrust(p, { v: 1, signers: [FP], placedAt: 1 }, own);
    expect(trustWaiting(p, ME)).toBe(TRUST_WAITS);
    const row = await trustRow({ sys: new FakeSys(), cfg: CFG, paths: p, uid: 0, serviceUid: undefined, rootUid: ME });
    expect(row.status).toBe("FAIL");
    writeFileSync(join(dirname(p.installId), "trust.json"), "{ broken");
    expect(trustWaiting(p, ME)).toMatch(/can't be read/);
  });

  test("confirm shows each key, takes a yes for each, and then the box takes updates", async () => {
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.installId), { recursive: true });
    const B = `SHA256:${"B".repeat(43)}`;
    writeTrust(p, { v: 1, signers: [FP, B], placedAt: 1 }, own);
    const said: string[] = [];
    const answers = ["yes", "no"];
    const c = { p, ops: { rootUid: ME, sys: new FakeSys() }, env: { SUDO_USER: "admin1" }, say: (l: string) => said.push(l), ask: async () => answers.shift() ?? "", chown: () => {} } as never;
    // A no for the second key leaves it waiting.
    expect(await firstTrust(c, undefined)).toEqual({ exit: 1, done: false });
    expect(said).toContain(`  ${FP}`);
    expect(trustWaiting(p, ME)).toBe(TRUST_WAITS);
    answers.push("yes", "yes");
    expect(await firstTrust(c, undefined)).toEqual({ exit: 0, done: true });
    const t = readTrust(p, ME);
    expect(t.kind === "ok" && t.value.confirmed?.by).toBe("admin1");
    expect(trustWaiting(p, ME)).toBeUndefined();
    // Nothing waits after: confirm passes over it.
    expect(await firstTrust(c, undefined)).toBeUndefined();
    expect(TRUST_ID).toBe("release-keys");
  });

  test("an update can't start while the keys wait; a rollback can", async () => {
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.installId), { recursive: true });
    writeTrust(p, { v: 1, signers: [FP], placedAt: 1 }, own);
    const r = await startUpdateOp({ p, rootUid: ME } as never, "update", {}, "an admin");
    expect(r).toEqual({ ok: false, code: "busy", said: `No update yet: ${TRUST_WAITS}.` });
    const back = await startUpdateOp({ p, rootUid: ME, state: { ops: join(tempRoot(), "ops") } } as never, "rollback", {}, "an admin").catch((e: Error) => ({ said: e.message }));
    expect(back.said).not.toContain("No update yet");
  });
});
