// Sparkle's gentle reminders for a menu-bar app (https://sparkle-project.org/documentation/gentle-reminders/,
// SPUStandardUserDriverDelegate in Sparkle.framework's headers). Taskbox has no Dock icon or window of its own, so
// with Install updates automatically off, Sparkle's update window for a scheduled check can open behind other
// windows and go unseen. While such an update waits, Taskbox shows in the Dock with a badge and comes forward, as
// the page's example does; once the person has seen it, or the session ends, it goes back to the menu bar.
import AppKit

@MainActor
enum GentleReminder {
  // Sparkle is about to show an update. A check the person asked for needs nothing: they are looking at it.
  static func willShow(userInitiated: Bool) {
    guard !userInitiated else { return }
    DockIcon.holding = true
    NSApp.dockTile.badgeLabel = "1"
    DockIcon.update()
    NSApp.activate()
  }

  // The update has the person's attention (they brought it forward, or chose): the badge has done its work.
  static func attended() {
    NSApp.dockTile.badgeLabel = ""
  }

  // The update session ended (installed, skipped, dismissed, or failed): back to the menu bar.
  static func finished() {
    attended()
    DockIcon.holding = false
    DockIcon.update()
  }
}
