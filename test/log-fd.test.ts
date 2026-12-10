// A job's log is one open descriptor while it runs, not an open, a write and a close a line: closed when the run
// ends, and never more than LOGS_OPEN at once.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLog, closeLog, dropSource, freshFolder, LOGS_OPEN, NOTE, openLogs } from "../src/shell/work/folder.ts";

const root = mkdtempSync(join(tmpdir(), "log-fd-"));

test("lines go to one open log, in order, and the run's end closes it", () => {
  const f = freshFolder(join(root, "j1"));
  for (let i = 0; i < 100; i++) appendLog(f, `line ${i}`);
  appendLog(f, "a note", NOTE);
  expect(openLogs()).toContain(f.log);
  expect(readFileSync(f.log, "utf8").split("\n").slice(-3)).toEqual(["line 99", `${NOTE}a note`, ""]);
  dropSource(f);
  expect(openLogs()).not.toContain(f.log);
  appendLog(f, "after");
  expect(readFileSync(f.log, "utf8").endsWith("after\n")).toBe(true);
  closeLog(f);
});

test("a folder removed while its log is open: the line is dropped quietly, and the log reopens once it's back", () => {
  const f = freshFolder(join(root, "j2"));
  appendLog(f, "one");
  rmSync(f.dir, { recursive: true, force: true });
  appendLog(f, "lost");
  closeLog(f);
  mkdirSync(f.dir);
  appendLog(f, "two");
  expect(readFileSync(f.log, "utf8")).toBe("two\n");
  closeLog(f);
});

test(`at most ${LOGS_OPEN} logs stay open: the oldest closes and reopens when it writes again`, () => {
  const fs = Array.from({ length: LOGS_OPEN + 5 }, (_, i) => freshFolder(join(root, `many-${i}`)));
  for (const f of fs) appendLog(f, "start");
  expect(openLogs().length).toBeLessThanOrEqual(LOGS_OPEN);
  expect(openLogs()).not.toContain(fs[0]!.log);
  appendLog(fs[0]!, "again");
  expect(readFileSync(fs[0]!.log, "utf8")).toBe("start\nagain\n");
  for (const f of fs) closeLog(f);
  for (const f of fs) expect(openLogs()).not.toContain(f.log);
});
