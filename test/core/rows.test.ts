import { describe, expect, test } from "bun:test";
import { CHECK_EXTRA, type CheckContext } from "../../src/checks.ts";
import { type Row, rowsFor, rowsProblem } from "../../src/core/rows.ts";
import { allRows } from "../../src/rows/index.ts";
import { CFG } from "../helpers.ts";

const names = (l: [string, unknown][]) => l.map(([n]) => n);
const ctx = () => ({ cfg: CFG }) as unknown as CheckContext;

describe("the check-row registry", () => {
  test("every row is valid where it runs", () => {
    expect(rowsProblem(allRows())).toBeUndefined();
  });
  test("a later package's row takes its place between two, with no edit to v2's lists", () => {
    const fn: Row["fn"] = async () => ({ status: "OK", detail: "" });
    const mine: Row = { name: "Accounts", fn, order: 2005, in: ["check", "away"] };
    const list = rowsFor([...allRows(), mine], "check", ctx());
    const i = names(list).indexOf("Accounts");
    expect(names(list)[i - 1]).toBe(CHECK_EXTRA[0]![0]);
    expect(names(list)[i + 1]).toBe(CHECK_EXTRA[1]![0]);
  });
  test("a name or a number twice in one place is refused", () => {
    const fn: Row["fn"] = async () => ({ status: "OK", detail: "" });
    expect(rowsProblem([{ name: "A", fn, order: 1, in: ["check"] }, { name: "A", fn, order: 2, in: ["check"] }])).toContain("named A");
    expect(rowsProblem([{ name: "A", fn, order: 1, in: ["check"] }, { name: "B", fn, order: 1, in: ["check"] }])).toContain("place 1");
    expect(rowsProblem([{ name: "A", fn, order: 1, in: ["check"] }, { name: "A", fn, order: 1, in: ["preflight"] }])).toBeUndefined();
  });
});
