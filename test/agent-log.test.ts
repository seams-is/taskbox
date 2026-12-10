// taskbox's own log (diagnose.ts agentLog): only this account can open its folder or read it, and it moves aside
// past its limit, keeping one older file, so it never grows without end. A follow carries on in the new file.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLog, readLog } from "../src/shell/diagnose.ts";

const mode = (p: string) => statSync(p).mode & 0o777;

test("its folder is 0700 and the file 0600, an older install's wider modes made narrow", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "agent-log-")), "taskbox");
  mkdirSync(dir, { mode: 0o755 });
  const file = join(dir, "agent.log");
  writeFileSync(file, "", { mode: 0o644 });
  const log = agentLog(file, () => 0);
  log("started");
  expect(mode(dir)).toBe(0o700);
  expect(mode(file)).toBe(0o600);
  expect(readFileSync(file, "utf8")).toBe("1970-01-01T00:00:00.000Z started\n");
});

test("past its limit the log moves to agent.log.1, replacing the one before, and a follow starts again at 0", () => {
  const file = join(mkdtempSync(join(tmpdir(), "agent-log-")), "logs", "agent.log");
  const log = agentLog(file, () => 0, 200);
  for (let i = 0; i < 4; i++) log(`line ${i} ${"x".repeat(40)}`);
  const end = readLog(file, { lines: 100 }).end;
  for (let i = 4; i < 12; i++) log(`line ${i} ${"x".repeat(40)}`);
  expect(statSync(file).size).toBeLessThanOrEqual(200);
  expect(existsSync(`${file}.1`)).toBe(true);
  expect(existsSync(`${file}.2`)).toBe(false);
  expect(mode(file)).toBe(0o600);
  expect(readFileSync(file, "utf8")).toContain("line 11");
  expect(readFileSync(`${file}.1`, "utf8")).not.toContain("line 0 ");
  // The follow's offset is past the new file's end: it reads from the start.
  expect(readLog(file, { offset: end + 10_000 }).text).toContain("line 11");
});
