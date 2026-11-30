import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTartLine, PullRecorder, pullLine, readPull } from "../src/progress.ts";
import { screen } from "../src/watch.ts";

const dir = () => mkdtempSync(join(tmpdir(), "taskbox-progress-"));

// A recorder fed Tart's real line shapes on a fake clock.
function feed(lines: [number, string][]) {
  let t = 0;
  const file = join(dir(), "pull.json");
  const rec = new PullRecorder(file, "macos-tahoe-xcode 26.5", () => t);
  for (const [at, l] of lines) {
    t = at;
    rec.line(l);
  }
  return { rec, file };
}

describe("Tart's lines", () => {
  test("total and percent, with or without escape codes; anything else is no line", () => {
    expect(parseTartLine("pulling disk (69.3 GB compressed)...")).toEqual({ totalGB: 69.3 });
    expect(parseTartLine("45%")).toEqual({ percent: 45 });
    expect(parseTartLine("\x1b[1A\x1b[K45%\r")).toEqual({ percent: 45 });
    expect(parseTartLine('Error pulling image: "The network connection was lost.", attempting to re-try...')).toBeNull();
    expect(parseTartLine("pulling NVRAM...")).toBeNull();
  });
});

describe("what the owner reads", () => {
  test("downloading, stopped, failed and ready lines carry the image, the numbers and the cause", () => {
    const { file } = feed([[0, "pulling disk (77.0 GB compressed)..."], [1000, "53%"]]);
    expect(pullLine(readPull(file), 1000, true)).toContain("40.8 of 77.0 GB (53%)");
    const f = feed([[0, "pulling disk (3.1 GB compressed)..."], [1000, "40%"]]);
    expect(pullLine(readPull(f.file), 1000, false)).toContain("1.2 of 3.1 GB (40%)");
    f.rec.finish(false, "connection reset by peer");
    expect(pullLine(readPull(f.file), 2000)).toContain("connection reset by peer");
    const g = feed([[0, "pulling disk (3.1 GB compressed)..."]]);
    g.rec.finish(true);
    expect(pullLine(readPull(g.file), 1)).toContain("macos-tahoe-xcode 26.5");
  });

  test("stops are counted in a row, but not a stop for an update or a new digest", () => {
    const file = join(dir(), "pull.json");
    for (let i = 0; i < 3; i++) new PullRecorder(file, "x", () => i).finish(false, "unauthorized");
    expect(readPull(file)!.failures).toBe(3);
    const other = join(dir(), "pull.json");
    new PullRecorder(other, "x", () => 0).finish(false, "an update was installed", false);
    expect(readPull(other)!.failures).toBe(0);
    const d = join(dir(), "pull.json");
    new PullRecorder(d, "x", () => 0, "img@sha256:1").finish(false, "e");
    expect(new PullRecorder(d, "x", () => 1, "img@sha256:2").state.failures).toBe(0);
  });

  test("control characters never reach the screen, and odd fields in the file are dropped", () => {
    const f = feed([[0, "pulling disk (3.1 GB compressed)..."]]);
    f.rec.finish(false, "bad\x1b]0;owned\x07 thing\x9b2J");
    expect(pullLine(readPull(f.file), 1)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    const d = dir();
    writeFileSync(join(d, "loop.json"), JSON.stringify({ slot: "running a job", job: "evil\x1b[2Jjob", slotAt: 0 }));
    expect(screen({ pullFile: f.file, loopFile: join(d, "loop.json"), now: 1 }).join("\n")).not.toMatch(/\x1b/);
    writeFileSync(join(d, "bad.json"), JSON.stringify({ image: "x", state: "downloading", percent: "lots", failures: "x" }));
    expect(readPull(join(d, "bad.json"))).toMatchObject({ percent: undefined, failures: 0 });
    writeFileSync(join(d, "worse.json"), JSON.stringify({ image: 3, state: "downloading" }));
    expect(readPull(join(d, "worse.json"))).toBeUndefined();
  });
});
