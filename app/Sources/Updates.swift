// Taskbox's updates, by Sparkle (sparkle-project.org): it reads the feed in Info.plist every hour, downloads a newer
// release by itself and checks it (the EdDSA key the app pins, or the same Developer ID team), and this app installs it
// at once and relaunches. The background process runs from inside the app: it restarts on the new version by
// itself once no work runs, so an update never cuts a job. A candidate (an rc) takes candidates and releases; a
// release, releases only. taskbox update (from the CLI or a paired Mac) asks for a check now.
import AppKit
import notify
import Sparkle

@MainActor
final class Updates: NSObject, SPUUpdaterDelegate {
  static let shared = Updates()
  // The Darwin notification taskbox update posts (/usr/bin/notifyutil -p): a check now. Anyone may post it; it only checks.
  static let checkNowName = "is.seams.taskbox.check-for-updates"

  private var controller: SPUStandardUpdaterController?
  private var token: Int32 = 0

  func start() {
    // A dev build names no feed (app/build.sh), so it never updates itself to a release.
    guard Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") != nil else { return }
    controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
    notify_register_dispatch(Updates.checkNowName, &token, .main) { _ in
      MainActor.assumeIsolated { Updates.shared.checkNow() }
    }
  }

  func checkNow() {
    controller?.updater.checkForUpdatesInBackground()
  }

  // A candidate's channel: Sparkle offers items tagged beta only to an app that allows them.
  func allowedChannels(for updater: SPUUpdater) -> Set<String> {
    Updates.channels(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
  }

  nonisolated static func channels(_ version: String) -> Set<String> {
    version.contains("-rc.") ? ["beta"] : []
  }

  // A menu-bar app rarely quits, so a downloaded update is installed now, not at quit. Only the app relaunches.
  func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem, immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
    DispatchQueue.main.async { immediateInstallHandler() }
    return true
  }
}
