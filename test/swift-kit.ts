// Swift probes: app/Sources files built with a test's own main.swift, then run. Built and run without
// blocking, so under bun test --concurrent the file's other tests keep their time while swiftc works.
// A build is kept by the hash of all it was built from (swiftc's version, the flags, each source and the
// main), so an unchanged probe isn't built again: in node_modules/.cache/workshop-swift, which CI keeps
// between runs. A build unused for a week goes.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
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
  const flags = o.app ? ["-parse-as-library", "-swift-version", "6", "-target", "arm64-apple-macos26.0"] : ["-swift-version", "6"];
  const h = createHash("sha256").update(await toolchain()).update(JSON.stringify([flags, o.main]));
  for (const f of o.sources) h.update(`\0${f.startsWith(SOURCES) ? f.slice(SOURCES.length) : f}\0`).update(readFileSync(f));
  const kept = join(CACHE, h.digest("hex").slice(0, 32));
  const bin = join(kept, o.name);
  if (existsSync(join(kept, "warnings"))) {
    const now = new Date();
    utimesSync(kept, now, now);
    return { bin, warnings: readFileSync(join(kept, "warnings"), "utf8") };
  }
  const main = join(o.dir, "main.swift");
  writeFileSync(main, o.main);
  // Built beside the cache and put in place whole, by one rename, so a run beside this one sees all of it or none.
  const part = join(CACHE, `.part-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(part);
  try {
    const r = await run(["/usr/bin/xcrun", "swiftc", ...flags, "-o", join(part, o.name), ...o.sources, main]);
    if (r.code !== 0) throw new Error(`swiftc failed (${r.code}):\n${r.stderr}`);
    writeFileSync(join(part, "warnings"), r.stderr);
    try {
      renameSync(part, kept);
    } catch (e) {
      if (!existsSync(join(kept, "warnings"))) throw e; // else another run put the same build there first
    }
    return { bin, warnings: r.stderr };
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
}

const CACHE = join(import.meta.dir, "..", "node_modules", ".cache", "workshop-swift");
let chain: Promise<string> | undefined;
// swiftc's version and the SDK it builds against, asked once a run; and builds unused for a week removed.
function toolchain(): Promise<string> {
  chain ??= (async () => {
    mkdirSync(CACHE, { recursive: true });
    const old = Date.now() - 7 * 24 * 3600_000;
    for (const n of readdirSync(CACHE)) {
      try {
        if (statSync(join(CACHE, n)).mtimeMs < old) rmSync(join(CACHE, n), { recursive: true, force: true });
      } catch {}
    }
    const [v, sdk] = await Promise.all([run(["/usr/bin/xcrun", "swiftc", "--version"]), run(["/usr/bin/xcrun", "--show-sdk-version"])]);
    return v.stdout + sdk.stdout;
  })();
  return chain;
}
