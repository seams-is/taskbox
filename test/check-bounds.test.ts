// taskbox check never sits silent: each row prints as it ends, a slow row is named first, and every row and the whole run have a limit.
import { describe, expect, test } from "bun:test";
import { type Check, type CheckContext, runChecks } from "../src/checks.ts";
import { check } from "../src/ops.ts";
import { paths } from "../src/config.ts";
import { status } from "../src/copy/index.ts";
import { FakeSys } from "./fake.ts";
import { CFG, tempRoot, testBox } from "./helpers.ts";

const never = () => new Promise<never>(() => {});
const okRow = async () => ({ status: "OK" as const, detail: "fine" });
const ctx = (sys = new FakeSys()): CheckContext => ({ sys, cfg: CFG, paths: paths(tempRoot(), testBox()), uid: 501, serviceUid: 502 });

describe("runChecks with limits", () => {
  test("a row that hangs fails with its own fix, and the rows after it still run", async () => {
    const seen: string[] = [];
    const out = await runChecks([["First", okRow], ["Hangs", never], ["Last", okRow]], ctx(), { rowMs: 40, slowMs: 10, onSlow: (n) => seen.push(`slow ${n}`), onRow: (k) => seen.push(`row ${k.name}`) });
    expect(out.map((k) => k.status)).toEqual(["OK", "FAIL", "OK"]);
    expect(out[1]!.detail).toBe(status.rowNoAnswer(1));
    expect(out[1]!.fix).toContain("taskbox check again");
    expect(seen).toEqual(["row First", "slow Hangs", "row Hangs", "row Last"]);
  });

  test("the whole run has a limit: rows past it fail as not checked, without starting", async () => {
    let started = 0;
    const hang = () => (started++, never());
    const t0 = Date.now();
    const out = await runChecks([["A", hang], ["B", hang], ["C", hang], ["D", hang]], ctx(), { rowMs: 60, totalMs: 100 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(out.every((k) => k.status === "FAIL")).toBe(true);
    expect(out.at(-1)!.detail).toBe(status.rowNotReached(1));
    expect(started).toBeLessThan(4);
  });

  test("a row that throws fails with what it said; with no limits, rows run to their end", async () => {
    const out = await runChecks([["Throws", async () => { throw new Error("no"); }], ["Slowish", async () => (await new Promise((r) => setTimeout(r, 30)), { status: "OK" as const, detail: "" })]], ctx());
    expect(out.map((k: Check) => [k.status, k.detail])).toEqual([["FAIL", status.checkErrored("no")], ["OK", ""]]);
  });
});

describe("taskbox check, with a command that never answers", () => {
  test("prints each row as it ends, names the slow row before it, and ends within its limit", async () => {
    const sys = new FakeSys();
    // netstat hangs; every other command fails at once, as on a box with nothing set up.
    sys.responders.unshift((cmd) => (cmd === "/usr/sbin/netstat" ? (never() as never) : { code: 1, stdout: "", stderr: "" }));
    const c = ctx(sys);
    const said: string[] = [];
    const t0 = Date.now();
    const code = await check(c, { sys, paths: c.paths, uid: 501, serviceUid: 502, say: (l) => void said.push(l), ask: async () => "" }, {} as never, false, { rowMs: 50, totalMs: 2_000, slowMs: 10 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(code).toBe(1);
    const late = said.findIndex((l) => l.includes(status.rowNoAnswer(1)));
    expect(late).toBeGreaterThan(0);
    const name = said[late]!.slice(2).split(":")[0]!;
    expect(said.slice(0, late)).toContain(`${status.checkingRow(name)}…`);
    expect(said[late + 1]).toContain("taskbox check again");
  });
});
