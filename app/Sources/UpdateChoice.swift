// The person's say over Workshop's updates: Install updates automatically (Settings) and Check for Updates… (the
// menu). Both are Sparkle's own: the switch is SPUUpdater's automaticallyDownloadsUpdates, which Sparkle keeps in
// the app's user defaults (SUAutomaticallyUpdate), on by default from Info.plist; the menu item is its
// checkForUpdates, live while its canCheckForUpdates is. Nothing here keeps a setting of its own. Updates.swift
// attaches Sparkle's updater; a dev build attaches none, so the switch isn't shown and the item stays dimmed.
// Off, Sparkle still checks every hour and shows the update it finds, to install with one click. Either way the
// background process restarts on a new version only once no work runs (src/shell/update/restart.ts).
import Foundation
import Observation

// What of SPUUpdater this uses, so a test can stand in for it.
@MainActor
protocol UpdaterControl: AnyObject {
  var automaticallyDownloadsUpdates: Bool { get set }
  func checkForUpdates()
}

@MainActor @Observable
final class UpdateChoice {
  static let shared = UpdateChoice()

  // Sparkle's canCheckForUpdates as it last said (Updates.swift watches it): false while a check runs or downloads.
  private(set) var canCheck = false
  // Sparkle's automaticallyDownloadsUpdates, read when attached and after each change the person makes.
  private(set) var autoInstall = false
  @ObservationIgnored private var updater: (any UpdaterControl)?

  var attached: Bool { updater != nil }

  func attach(_ u: any UpdaterControl) {
    updater = u
    autoInstall = u.automaticallyDownloadsUpdates
  }

  func canCheckChanged(_ can: Bool) { canCheck = can }

  // Set only when the person moves the switch, as Sparkle asks: never on launch. Read back after, since Sparkle
  // ignores it when Info.plist's SUAllowsAutomaticUpdates is false.
  func setAutoInstall(_ on: Bool) {
    guard let u = updater else { return }
    u.automaticallyDownloadsUpdates = on
    autoInstall = u.automaticallyDownloadsUpdates
  }

  func check() {
    guard canCheck, let u = updater else { return }
    u.checkForUpdates()
  }
}
