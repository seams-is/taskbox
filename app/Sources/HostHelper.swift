// Host jobs' helper (app/Host): registered here once host jobs are offered, so macOS lists Taskbox under App
// Background Activity in Login Items for the person to allow once. The engine says whether the helper answers
// (its host-helper check, with "Allow in Login Items"; host-start, with "Reinstall Taskbox", when macOS refused
// to start it); this only registers it. Allowed but not answering:
// - it registers it again at once: after the pkg's postinstall boots the service out (src/shell/setup/postinstall),
//   that alone brings it back. Unregistering first would lose the person's yes.
// - a minute later, still not answering (the app moved, or its helper's plist changed, since it was registered),
//   it unregisters and registers it, once.
// A helper refused because its file was changed stays refused through both: only a reinstall restores it.
import Foundation
import ServiceManagement

@MainActor
enum HostHelper {
  // As app/build.sh names it: is.seams.taskbox.host.plist, or is.seams.taskbox.dev.host.plist in a dev build.
  nonisolated static let plist = "\(Bundle.main.bundleIdentifier ?? "is.seams.taskbox").host.plist"
  private static var busy = false
  private static var allowedSince: Date?
  private static var registered = false
  private static var reRegistered = false

  static func update(_ s: Snapshot) {
    guard Agent.override == nil, s.offers?["host"] == true, !busy else { return }
    let waiting = s.view.offered?.contains { $0.type == "host" && ["Allow in Login Items", "Reinstall Taskbox"].contains($0.action) } == true
    guard waiting else {
      allowedSince = nil
      return
    }
    busy = true
    let once = !registered
    let again = registered && !reRegistered && allowedSince.map { Date().timeIntervalSince($0) > 60 } == true
    DispatchQueue.global(qos: .utility).async {
      let service = SMAppService.daemon(plistName: plist)
      let status = service.status
      switch status {
      // Registering asks nothing: macOS lists it, off, and posts its own notice.
      case .notRegistered, .notFound: try? service.register()
      case .enabled where once: try? service.register()
      case .enabled where again:
        try? service.unregister()
        try? service.register()
      default: break
      }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          busy = false
          if status == .enabled { allowedSince = allowedSince ?? Date() } else { allowedSince = nil }
          if status == .enabled { registered = true }
          if again { reRegistered = true }
        }
      }
    }
  }
}
