// Running another program: by its full path, with no environment but PATH and TERM, no input, a time
// limit and an output cap. Fake executables as real processes.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realRun } from "../src/shell/run.ts";

function fake(body: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(process.env.HOME!, "fake-"));
  const path = join(dir, "prog");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return { dir, path };
}

describe("running another program", () => {
  test("it gets PATH and TERM only: nothing from the caller's environment", async () => {
    const f = fake(`/usr/bin/env > "$(dirname "$0")/env"`);
    const saved = { ...process.env };
    Object.assign(process.env, { SSH_AUTH_SOCK: "/tmp/agent", SSH_ASKPASS: "/tmp/pw", DISPLAY: ":0", SSH_SK_PROVIDER: "/tmp/sk", TS_DEBUG: "1", ANTHROPIC_API_KEY: "x" });
    try {
      const r = await realRun([f.path], { limitMs: 3_000, maxBytes: 1_000 });
      expect(r.code).toBe(0);
    } finally {
      for (const k of ["SSH_AUTH_SOCK", "SSH_ASKPASS", "DISPLAY", "SSH_SK_PROVIDER", "TS_DEBUG", "ANTHROPIC_API_KEY"]) delete process.env[k];
      Object.assign(process.env, saved);
    }
    const env = readFileSync(join(f.dir, "env"), "utf8").trim().split("\n").map((l) => l.split("=")[0]);
    // sh adds PWD, SHLVL and _ itself.
    expect(env.filter((k) => !["PWD", "SHLVL", "_"].includes(k!)).sort()).toEqual(["PATH", "TERM"]);
  });

  test("a program past its time limit is killed", async () => {
    const f = fake("sleep 30");
    const t = Date.now();
    const r = await realRun([f.path], { limitMs: 300, maxBytes: 1_000 });
    expect(r).toMatchObject({ code: null, timedOut: true });
    expect(Date.now() - t).toBeLessThan(3_000);
  });

  test("output past the cap stops the program", async () => {
    const f = fake("while true; do echo xxxxxxxxxxxxxxxxxxxxxxxx; done");
    const r = await realRun([f.path], { limitMs: 3_000, maxBytes: 10_000 });
    expect(r).toMatchObject({ code: null, tooBig: true });
    expect(r.stdout.length).toBeLessThanOrEqual(10_000);
  });

  test("a program is run by its full path only, with no input", async () => {
    await expect(realRun(["ssh"], { limitMs: 1_000, maxBytes: 1_000 })).rejects.toThrow();
    const f = fake("cat; echo done");
    const r = await realRun([f.path], { limitMs: 2_000, maxBytes: 1_000 });
    expect(r.stdout).toBe("done\n");
  });
});
