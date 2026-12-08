// Taskbox in the Dock and ⌘-Tab while one of its windows is open (app/Sources/DockIcon.swift): a titled window
// shown makes it a regular app, closing the last one makes it menu-bar-only again, a minimised one keeps it in the
// Dock, and the menu's own panel never counts. Driven by the windows' own notifications, as in the app.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "dock-icon-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const harness = `import AppKit

// Each step after the one before has settled, in a running app, as Taskbox is.
@MainActor func steps(_ list: [(String, () -> Void)]) {
  guard let (name, act) = list.first else { exit(0) }
  act()
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) {
    let p = NSApp.activationPolicy()
    print(name, p == .regular ? "regular" : p == .accessory ? "accessory" : "other")
    steps(Array(list.dropFirst()))
  }
}

@main struct Harness {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    DispatchQueue.global().asyncAfter(deadline: .now() + 60) { print("gave up after 60 s"); exit(3) }
    setvbuf(stdout, nil, _IOLBF, 0)
    DockIcon.start()
    let rect = NSRect(x: 200, y: 200, width: 300, height: 120)
    // As the menu's window: a non-activating panel.
    let menu = NSPanel(contentRect: rect, styleMask: [.titled, .nonactivatingPanel, .fullSizeContentView], backing: .buffered, defer: false)
    let w = NSWindow(contentRect: rect, styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    DispatchQueue.main.async {
      steps([
        ("start", {}),
        ("menu", { menu.orderFrontRegardless() }),
        ("window", { menu.orderOut(nil); w.makeKeyAndOrderFront(nil) }),
        ("minimised", { w.miniaturize(nil) }),
        ("restored", { w.deminiaturize(nil) }),
        ("closed", { w.close() }),
      ])
    }
    app.run()
  }
}
`;

describe.skipIf(!swiftc)("Taskbox's Dock icon", () => {
  test("shows while a window is open or minimised, never for the menu's panel, and goes once the last closes", () => {
    writeFileSync(join(dir, "main.swift"), harness);
    const bin = join(dir, "dock");
    const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-parse-as-library", "-swift-version", "6", "-target", "arm64-apple-macos26.0", "-o", bin, join(import.meta.dir, "..", "app", "Sources", "DockIcon.swift"), join(dir, "main.swift")]);
    expect(built.stderr.toString()).not.toContain("error:");
    const run = Bun.spawnSync([bin], { timeout: 90_000 });
    expect(run.stdout.toString().trim().split("\n")).toEqual(["start accessory", "menu accessory", "window regular", "minimised regular", "restored regular", "closed accessory"]);
  }, 120_000);
});
