// docs/state-machine.md is generated from the engine's tables: it fails here when a row, transition or
// invariant changed and the doc wasn't made again.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ROWS } from "../src/engine/tables.ts";
import { SPEC_PATH, spec } from "../scripts/spec.ts";

describe("state-machine spec", () => {
  test("docs/state-machine.md is what scripts/spec.ts makes now: run bun run spec", () => {
    expect(readFileSync(SPEC_PATH, "utf8")).toBe(spec());
  });

  test("every row id is in it", () => {
    const doc = spec();
    for (const r of ROWS) expect([r.id, doc.includes(`| ${r.id} |`)]).toEqual([r.id, true]);
  });
});
