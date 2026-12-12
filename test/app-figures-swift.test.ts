// Taskbox.app's own figures (app/Sources/AppFigures.swift): its phys_footprint from task_info(TASK_VM_INFO) on
// itself, its uptime and pid, in the app-said op the agent takes. Built with a stand-in Agent; nothing is sent.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const main = `import Foundation

enum Agent { @MainActor static func ask(_ r: [String: Any]) async -> Int { 0 } }

let before = AppFigures.footprint() ?? 0
let hold = [Double](repeating: 1, count: 16_000_000) // 128 MB, touched
let after = AppFigures.footprint() ?? 0
let s = AppFigures.said() ?? [:]
print(s["op"] as? String ?? "", (s["pid"] as? Int) == Int(getpid()), (s["uptime"] as? Double ?? -1) >= 0, before > 1_000_000, after > before + 100_000_000, hold[0])
`;

describe.skipIf(!SWIFTC)("Taskbox's own figures", () => {
  test("its footprint moves with what it holds, and app-said carries it with its pid and uptime", async () => {
    const { bin, warnings } = await buildSwift({ dir: tmp("app-figures-"), name: "app-figures", sources: [source("AppFigures.swift")], main });
    expect(warnings).toBe("");
    expect((await run([bin], { timeoutMs: 30_000 })).stdout.trim()).toBe("app-said true true true true 1.0");
  }, 120_000);

  test("the app starts it, every 60 s", () => {
    const src = (f: string) => readFileSync(source(f), "utf8");
    expect(src("App.swift")).toContain("AppFigures.start()");
    expect(src("AppFigures.swift")).toContain("static let every: TimeInterval = 60");
  });
});
