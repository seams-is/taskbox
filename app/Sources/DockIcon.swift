// While any of Taskbox's windows is open (setup, Add a Mac, an alert), Taskbox shows in the Dock and ⌘-Tab, so a
// window behind other apps can be found again; once the last one closes it is menu-bar-only again. The menu's
// own panel doesn't count: it comes and goes with a click on the icon.
import AppKit

@MainActor
enum DockIcon {
  private static var watching: [NSObjectProtocol] = []
  // Set while a scheduled update waits for the person (GentleReminder.swift): the Dock icon stays until it is dealt with.
  static var holding = false

  static func start() {
    guard watching.isEmpty else { return }
    let names = [NSWindow.didBecomeKeyNotification, NSWindow.didBecomeMainNotification, NSWindow.didChangeOcclusionStateNotification, NSWindow.willCloseNotification, NSWindow.didMiniaturizeNotification]
    for name in names {
      // A window shown but not made key (macOS may keep another app in front) still changes its occlusion. After
      // the change lands: a window that will close is still visible while it's told.
      watching.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { n in
        // The window closing never counts, whatever it still says of itself.
        let closing = name == NSWindow.willCloseNotification ? (n.object as? NSWindow).map(ObjectIdentifier.init) : nil
        DispatchQueue.main.async { MainActor.assumeIsolated { update(closing: closing) } }
      })
    }
    update()
  }

  // A window a person opened: titled, and open or in the Dock. Not the menu's panel nor the status item.
  static func counts(_ w: NSWindow) -> Bool {
    (w.isVisible || w.isMiniaturized) && w.styleMask.contains(.titled) && !w.styleMask.contains(.nonactivatingPanel)
  }

  // In the Dock while a window is open, or while an update reminder is held.
  nonisolated static func policy(windows: Int, holding: Bool) -> NSApplication.ActivationPolicy { windows == 0 && !holding ? .accessory : .regular }

  static func update(closing: ObjectIdentifier? = nil) {
    let open = NSApplication.shared.windows.filter { counts($0) && ObjectIdentifier($0) != closing }
    let want = policy(windows: open.count, holding: holding)
    guard NSApplication.shared.activationPolicy() != want else { return }
    NSApplication.shared.setActivationPolicy(want)
    // Becoming a Dock app can leave the window behind the app in front: bring it forward.
    if want == .regular {
      NSApp.activate()
      (NSApp.keyWindow ?? open.first(where: \.isVisible))?.makeKeyAndOrderFront(nil)
    }
  }
}
