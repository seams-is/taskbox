// Every "bug to report" says where: the issues page and the log to attach, from one constant.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { BUG, ISSUES, LOG_PATH } from "../src/shell/report.ts";
import { pathsFor } from "../src/shell/store.ts";

const ROOT = join(import.meta.dir, "..");
const files = (dir: string, ext: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f), ext) : f.endsWith(ext) ? [join(dir, f)] : []));

test("the constant names the issues page and the agent's log", () => {
  expect(LOG_PATH).toBe(pathsFor("~").log);
  expect(BUG).toBe(`a bug to report at ${ISSUES} (attach ${LOG_PATH})`);
});

test("no text says 'bug to report' without the constant", () => {
  const bad: string[] = [];
  for (const f of files(join(ROOT, "src"), ".ts")) {
    if (f.endsWith(join("engine", "report.ts"))) continue;
    readFileSync(f, "utf8").split("\n").forEach((l, i) => /bug (in [a-z]+ )?to report/i.test(l) && bad.push(`${relative(ROOT, f)}:${i + 1}`));
  }
  // Swift can't import the TS constant: its own must carry the same page and log.
  for (const f of files(join(ROOT, "app", "Sources"), ".swift"))
    readFileSync(f, "utf8").split("\n").forEach((l, i) => /bug to report/i.test(l) && !(l.includes(ISSUES) && l.includes(LOG_PATH)) && !/^\s*static let bug = "a bug to report at \\\(issues\) \(attach \\\(log\)\)"$/.test(l) && bad.push(`${relative(ROOT, f)}:${i + 1}`));
  expect(bad).toEqual([]);
});

test("the app's Report constant names the same page and log", () => {
  const swift = readFileSync(join(ROOT, "app", "Sources", "Feed.swift"), "utf8");
  expect(swift).toContain(`static let issues = "${ISSUES}"`);
  expect(swift).toContain(`static let log = "${LOG_PATH}"`);
});
