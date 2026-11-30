// What the person at the box reads: every line says what happened and what to do, or that it is a
// bug in taskbox to report. "agents fix it" told them neither.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BUG, BUG_IF_STAYS, ISSUES, REPORT, UPDATE_OR_BUG, bug, isBug } from "../src/bug.ts";

const SRC = join(import.meta.dir, "..", "src");
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));

describe("messages", () => {
  test("no line under src says agents fix it, or sends the reader to agents", () => {
    expect(files.length).toBeGreaterThan(50);
    const found: string[] = [];
    for (const f of files) {
      readFileSync(join(SRC, f), "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/agents fix it|agents? (fix|look|add)\b/i.test(line)) found.push(`src/${f}:${i + 1}`);
        });
    }
    expect(found).toEqual([]);
  });

  test("every bug line asks for the report in the same words", () => {
    expect(REPORT).toBe(`Report it at ${ISSUES} with the output of taskbox status --json.`);
    for (const s of [BUG, BUG_IF_STAYS, UPDATE_OR_BUG, bug("Nothing was installed.")]) {
      expect(s).toContain(REPORT);
      expect(isBug(s)).toBe(true);
    }
    expect(bug("Nothing was installed.")).toBe(`Nothing was installed. This is a bug in taskbox. ${REPORT}`);
  });
});
