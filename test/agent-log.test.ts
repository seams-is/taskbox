// Workshop's own log (diagnose.ts agentLog): a JSON line each, with its level; only this account can open its folder
// or read it, and it moves aside past its limit, keeping one older file, so it never grows without end. A follow
// carries on in the new file. An older version's text lines still read, by time too.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentLog, logLines, readLog } from "../src/shell/diagnose.ts";
import { tmp } from "./tmpclean.ts";

const mode = (p: string) => statSync(p).mode & 0o777;

test("its folder is 0700 and the file 0600, an older install's wider modes made narrow", () => {
  const dir = join(tmp("agent-log-"), "workshop");
  mkdirSync(dir, { mode: 0o755 });
  const file = join(dir, "agent.log");
  writeFileSync(file, "", { mode: 0o644 });
  const log = agentLog(file, () => 0);
  log("started");
  expect(mode(dir)).toBe(0o700);
  expect(mode(file)).toBe(0o600);
  expect(readFileSync(file, "utf8")).toBe('{"time":"1970-01-01T00:00:00.000Z","level":"info","msg":"started"}\n');
});

test("past its limit the log moves to agent.log.1, replacing the one before, and a follow starts again at 0", () => {
  const file = join(tmp("agent-log-"), "logs", "agent.log");
  const log = agentLog(file, () => 0, { max: 200 });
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

test("a JSON line each: its time first, its level and any attrs; read as text for a person, or as JSON lines", () => {
  const file = join(tmp("agent-log-"), "agent.log");
  let t = Date.UTC(2026, 11, 12, 9);
  const log = agentLog(file, () => t);
  log("Workshop 4.1.0 started on box");
  t += 1000;
  log("GitHub: no answer", "warn");
  t += 1000;
  log("bug: effect failed: x. This is a bug to report", "bug");
  t += 1000;
  log("job-1: its commit is abc123", "info", { item: "job-1", level: "ignored", time: "ignored" });
  const raw = readFileSync(file, "utf8").trim().split("\n");
  expect(raw.map((l) => JSON.parse(l))).toEqual([
    { time: "2026-12-12T09:00:00.000Z", level: "info", msg: "Workshop 4.1.0 started on box" },
    { time: "2026-12-12T09:00:01.000Z", level: "warn", msg: "GitHub: no answer" },
    { time: "2026-12-12T09:00:02.000Z", level: "bug", msg: "bug: effect failed: x. This is a bug to report" },
    { time: "2026-12-12T09:00:03.000Z", level: "info", msg: "job-1: its commit is abc123", item: "job-1" },
  ]);
  for (const l of raw) expect(l).toStartWith('{"time":"2026-12-12T09:00:0');
  const r = readLog(file, { lines: 100 });
  // Text: the time, then the line; how bad when it's more than news, said once.
  expect(logLines(r.text).split("\n")).toEqual([
    "2026-12-12T09:00:00.000Z Workshop 4.1.0 started on box",
    "2026-12-12T09:00:01.000Z warn: GitHub: no answer",
    "2026-12-12T09:00:02.000Z bug: effect failed: x. This is a bug to report",
    "2026-12-12T09:00:03.000Z job-1: its commit is abc123",
  ]);
  expect(logLines(r.text, true)).toBe(raw.join("\n"));
  // By time and by offset, as before.
  expect(readLog(file, { since: Date.UTC(2026, 11, 12, 9, 0, 2) }).text.split("\n").length).toBe(2);
  expect(readLog(file, { offset: r.end }).text).toBe("");
  log("after");
  expect(logLines(readLog(file, { offset: r.end }).text)).toBe("2026-12-12T09:00:03.000Z after\n");
});

test("an older version's text lines read beside the new ones: by time, as text, and as JSON lines", () => {
  const file = join(tmp("agent-log-"), "agent.log");
  writeFileSync(file, "2026-12-12T08:00:00.000Z an old line\n  its second line\n2026-12-12T08:30:00.000Z a later old line\n", { mode: 0o600 });
  agentLog(file, () => Date.UTC(2026, 11, 12, 9))("a new line", "error");
  const since = readLog(file, { since: Date.UTC(2026, 11, 12, 8, 15) });
  expect(logLines(since.text).split("\n")).toEqual(["2026-12-12T08:30:00.000Z a later old line", "2026-12-12T09:00:00.000Z error: a new line"]);
  const all = readLog(file, { lines: 100 }).text;
  expect(logLines(all).split("\n")).toEqual(["2026-12-12T08:00:00.000Z an old line", "  its second line", "2026-12-12T08:30:00.000Z a later old line", "2026-12-12T09:00:00.000Z error: a new line"]);
  expect(logLines(all, true).split("\n").map((l) => JSON.parse(l))).toEqual([
    { time: "2026-12-12T08:00:00.000Z", level: "info", msg: "an old line" },
    { level: "info", msg: "  its second line" },
    { time: "2026-12-12T08:30:00.000Z", level: "info", msg: "a later old line" },
    { time: "2026-12-12T09:00:00.000Z", level: "error", msg: "a new line" },
  ]);
  // Made text or JSON again, a line stays as it is: a Mac that sent text, or JSON, reads the same.
  expect(logLines(logLines(all))).toBe(logLines(all));
  expect(logLines(logLines(all, true), true)).toBe(logLines(all, true));
  expect(logLines(logLines(all, true))).toBe(logLines(all));
});

test("rotation holds for JSON lines: at most twice the limit, a follow starting again in the new file", () => {
  const file = join(tmp("agent-log-"), "agent.log");
  const log = agentLog(file, () => 0, { max: 1000 });
  for (let i = 0; i < 100; i++) log(`line ${i}`, i % 2 ? "warn" : "info", { n: i });
  expect(statSync(file).size).toBeLessThanOrEqual(1000);
  expect(statSync(`${file}.1`).size).toBeLessThanOrEqual(1000);
  for (const f of [file, `${file}.1`]) for (const l of readFileSync(f, "utf8").trim().split("\n")) expect(JSON.parse(l).msg).toMatch(/^line \d+$/);
  expect(logLines(readLog(file, { offset: 1_000_000 }).text)).toEndWith("warn: line 99\n");
});
