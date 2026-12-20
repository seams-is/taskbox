// Host jobs' helper (app/Host): registered here once host jobs are offered, so macOS lists Taskbox under App
// Background Activity in Login Items for the person to allow once. The engine says whether the helper answers
// (its host-helper check, with "Allow in Login Items"); this only registers it. If macOS says it is allowed but the
// engine still can't reach it a minute later (the app moved since it was registered), it registers it again, once.
import Foundation
import ServiceManagement

@MainActor
enum HostHelper {
  // As app/build.sh names it: is.seams.taskbox.host.plist, or is.seams.taskbox.dev.host.plist in a dev build.
  nonisolated static let plist = "\(Bundle.main.bundleIdentifier ?? "is.seams.taskbox").host.plist"
  private static var busy = false
  private static var allowedSince: Date?
  private static var reRegistered = false

  static func update(_ s: Snapshot) {
    guard Agent.override == nil, s.offers?["host"] == true, !busy else { return }
    let waiting = s.view.offered?.contains { $0.type == "host" && $0.action == "Allow in Login Items" } == true
    guard waiting else {
      allowedSince = nil
      return
    }
    busy = true
    let again = !reRegistered && allowedSince.map { Date().timeIntervalSince($0) > 60 } == true
    DispatchQueue.global(qos: .utility).async {
      let service = SMAppService.daemon(plistName: plist)
      let status = service.status
      switch status {
      // Registering asks nothing: macOS lists it, off, and posts its own notice.
      case .notRegistered, .notFound: try? service.register()
      case .enabled where again:
        try? service.unregister()
        try? service.register()
      default: break
      }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          busy = false
          if status == .enabled { allowedSince = allowedSince ?? Date() } else { allowedSince = nil }
          if again { reRegistered = true }
        }
      }
    }
  }
}
