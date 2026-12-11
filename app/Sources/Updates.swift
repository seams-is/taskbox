// Taskbox's updates, by Sparkle (sparkle-project.org): it reads the feed in Info.plist about hourly (a jittered 60 to 75 minutes), downloads a newer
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
    // Each start, this Mac checks at its own interval, 60 to 75 minutes, so Macs that wake or start together don't
    // all ask GitHub at the same moment, and the checks don't keep step with when a Mac is in use.
    controller?.updater.updateCheckInterval = Updates.interval(Double.random(in: 0..<1))
    notify_register_dispatch(Updates.checkNowName, &token, .main) { _ in
      MainActor.assumeIsolated { Updates.shared.checkNow() }
    }
  }

  // r in 0..<1: the base hour (SUScheduledCheckInterval in Info.plist) and up to a quarter of an hour more.
  nonisolated static func interval(_ r: Double) -> TimeInterval { 3600 + 900 * min(max(r, 0), 1) }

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

  // How each check went goes to the background process, which logs it and shows it in taskbox about and status:
  // a check that failed (the feed unreachable, an update that didn't verify) is never silent. Sparkle ends a check
  // that found nothing newer with its no-update error (SUNoUpdateError, 1001): that is up to date.
  func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    Updates.say(["state": "found", "version": item.displayVersionString])
  }

  func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
    guard let e = error as NSError? else { return }
    if e.domain == SUSparkleErrorDomain && e.code == 1001 { return Updates.say(["state": "up-to-date"]) }
    Updates.say(["state": "failed", "why": e.localizedDescription])
  }

  private static func say(_ said: [String: Any]) {
    Task { @MainActor in _ = await Agent.ask(said.merging(["op": "update-said"]) { a, _ in a }) }
  }

  // A menu-bar app rarely quits, so a downloaded update is installed now, not at quit. Only the app relaunches.
  func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem, immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
    DispatchQueue.main.async { immediateInstallHandler() }
    return true
  }
}
