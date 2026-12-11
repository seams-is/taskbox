// Swift probes: app/Sources files built with a test's own main.swift, then run. Built and run without
// blocking, so under bun test --concurrent the file's other tests keep their time while swiftc works.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSwift } from "../scripts/copy.ts";

export const SWIFTC = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;
export const SOURCES = join(import.meta.dir, "..", "app", "Sources");
// Copy.swift isn't committed: it is made from src/copy before any test compiles the app's sources.
writeSwift();
export const source = (name: string) => join(SOURCES, name);
// Every app source but the app's entry point and its updater: what a harness with its own @main builds with.
export const appSources = () => readdirSync(SOURCES).filter((f) => f.endsWith(".swift") && f !== "App.swift" && f !== "Updates.swift").map(source);

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(argv: string[], o: { stdin?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {}): Promise<Ran> {
  const p = Bun.spawn(argv, { stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]), stdout: "pipe", stderr: "pipe", env: o.env, timeout: o.timeoutMs });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
}

// Writes main into dir/main.swift and builds it with sources into dir/name. A harness with @main (an AppKit
// app) is built as a library for macOS 26. Returns the binary and swiftc's warnings; a failed build throws.
export async function buildSwift(o: { dir: string; name: string; main: string; sources: string[]; app?: boolean }): Promise<{ bin: string; warnings: string }> {
  const main = join(o.dir, "main.swift");
  writeFileSync(main, o.main);
  const bin = join(o.dir, o.name);
  const flags = o.app ? ["-parse-as-library", "-swift-version", "6", "-target", "arm64-apple-macos26.0"] : ["-swift-version", "6"];
  const r = await run(["/usr/bin/xcrun", "swiftc", ...flags, "-o", bin, ...o.sources, main]);
  if (r.code !== 0) throw new Error(`swiftc failed (${r.code}):\n${r.stderr}`);
  return { bin, warnings: r.stderr };
}
