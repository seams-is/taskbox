// Sparkle's gentle reminders for a menu-bar app (app/Sources/GentleReminder.swift, DockIcon.swift): while a
// scheduled update waits, Taskbox stays in the Dock with no window of its own open, so the update can't be missed;
// with nothing open and nothing waiting it is menu-bar-only. The policy is the pure part: no window server needed.
import { describe, expect, test } from "bun:test";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const main = `import AppKit
func name(_ p: NSApplication.ActivationPolicy) -> String { p == .regular ? "regular" : "accessory" }
print("none", name(DockIcon.policy(windows: 0, holding: false)))
print("window", name(DockIcon.policy(windows: 1, holding: false)))
print("waiting", name(DockIcon.policy(windows: 0, holding: true)))
print("both", name(DockIcon.policy(windows: 2, holding: true)))
`;

describe.skipIf(!SWIFTC)("gentle reminders", () => {
  test("a waiting update keeps Taskbox in the Dock until it is dealt with", async () => {
    const { bin, warnings } = await buildSwift({ dir: tmp("gentle-"), name: "gentle", sources: [source("DockIcon.swift")], main });
    expect(warnings).toBe("");
    expect((await run([bin], { timeoutMs: 30_000 })).stdout.trim().split("\n")).toEqual(["none accessory", "window regular", "waiting regular", "both regular"]);
  }, 120_000);
});
