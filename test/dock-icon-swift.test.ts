// Workshop in the Dock and ⌘-Tab while one of its windows is open (app/Sources/DockIcon.swift): a titled window
// shown makes it a regular app, closing the last one makes it menu-bar-only again, a minimised one keeps it in the
// Dock, and the menu's own panel never counts. Driven by the windows' own notifications, as in the app.
import { expect, test } from "bun:test";
import { describeOnScreen } from "./ui-gate.ts";
import { buildSwift, run, source } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const harness = `import AppKit

// Each step in a running app, as Workshop is: its policy is awaited until it is what the step expects (the window
// server's own notifications come when they come), and a step expecting no change is given a moment to show one.
@MainActor func steps(_ list: [(String, String, () -> Void)]) {
  guard let (name, want, act) = list.first else { exit(0) }
  func policy() -> String { NSApp.activationPolicy() == .regular ? "regular" : NSApp.activationPolicy() == .accessory ? "accessory" : "other" }
  let before = policy()
  act()
  let started = Date()
  func check() {
    let now = policy()
    let settled = Date().timeIntervalSince(started) > (want == before ? 0.7 : 20)
    if (now == want && want != before) || settled {
      print(name, now)
      steps(Array(list.dropFirst()))
    } else {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { check() }
    }
  }
  check()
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
        ("start", "accessory", {}),
        ("menu", "accessory", { menu.orderFrontRegardless() }),
        // As the app shows a window: forward, and active.
        ("window", "regular", { menu.orderOut(nil); w.makeKeyAndOrderFront(nil); NSApp.activate() }),
        ("minimised", "regular", { w.miniaturize(nil) }),
        ("restored", "regular", { w.deminiaturize(nil) }),
        ("closed", "accessory", { w.close() }),
      ])
    }
    app.run()
  }
}
`;

describeOnScreen("Workshop's Dock icon", () => {
  test("shows while a window is open or minimised, never for the menu's panel, and goes once the last closes", async () => {
    const { bin } = await buildSwift({ dir: tmp("dock-icon-"), name: "dock", main: harness, sources: [source("DockIcon.swift")], app: true });
    expect((await run([bin], { timeoutMs: 90_000 })).stdout.trim().split("\n")).toEqual(["start accessory", "menu accessory", "window regular", "minimised regular", "restored regular", "closed accessory"]);
  }, 120_000);
});
