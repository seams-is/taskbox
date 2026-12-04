// The one stream the app draws from: the background process's watch, a line each time the view changes.
// It holds only the last answer. If the agent isn't answering, it says why and what to do.
import AppKit
import Foundation
import Observation
import ServiceManagement
import UserNotifications

@MainActor @Observable
final class Feed {
  static let shared = Feed()

  private(set) var snapshot: Snapshot?
  private(set) var problem: Problem?
  // When the last answer came, for "as of" on a stale read.
  private(set) var at = Date()

  struct Problem: Equatable {
    let text: String
    let action: Action?
    enum Action { case openLoginItems, showLog }
  }

  func start() {
    Thread.detachNewThread { Feed.follow() }
  }

  private func show(_ s: Snapshot) {
    snapshot = s
    problem = nil
    at = Date()
    Notifier.post(s.view.alarms)
  }

  private func lost(_ p: Problem) {
    snapshot = nil
    problem = p
  }

  // Runs on its own thread for the app's life: watch, and when the agent goes away, start it and watch again.
  nonisolated private static func follow() {
    let watch = try! JSONSerialization.data(withJSONObject: ["op": "watch"])
    while true {
      var why = "it isn't running"
      do {
        try Agent.exchange(watch) { line in
          if let s = try? JSONDecoder().decode(Snapshot.self, from: line) {
            DispatchQueue.main.async { MainActor.assumeIsolated { Feed.shared.show(s) } }
          }
          return true
        }
        why = "it stopped answering"
      } catch let e as Agent.Failure {
        why = e.why
      } catch {
        why = error.localizedDescription
      }
      let problem = Background.ensure(why: why)
      DispatchQueue.main.async { MainActor.assumeIsolated { Feed.shared.lost(problem) } }
      Thread.sleep(forTimeInterval: 2)
    }
  }
}

// The background process as a per-user LaunchAgent inside the app (Contents/Library/LaunchAgents), so it
// needs no admin and updates with the app. macOS shows its own "background item added" notice.
enum Background {
  static let plist = "is.seams.taskbox.agent.plist"

  nonisolated static func ensure(why: String) -> Feed.Problem {
    if let socket = Agent.override {
      return .init(text: "Nothing answers at \(socket) (\(why)).", action: nil)
    }
    let service = SMAppService.agent(plistName: plist)
    switch service.status {
    // A service never registered reads as notFound on a fresh Mac, as well as notRegistered.
    case .notRegistered, .notFound:
      do {
        try service.register()
        return .init(text: "Starting taskbox…", action: nil)
      } catch {
        return .init(text: "taskbox couldn't start its background process: \(error.localizedDescription). Quit and open Taskbox again; if it lasts, this is a bug to report.", action: .showLog)
      }
    case .requiresApproval:
      return .init(text: "taskbox needs to run in the background. Turn it on in System Settings, Login Items.", action: .openLoginItems)
    case .enabled:
      return .init(text: "taskbox's background process isn't answering (\(why)). It restarts by itself; if this lasts, its log says why.", action: .showLog)
    @unknown default:
      return .init(text: "macOS can't find taskbox's background process in this app. Install taskbox again; if it lasts, this is a bug to report.", action: nil)
    }
  }
}

extension Background {
  // Remove's last step: unregister the agent (macOS stops it), then put this app in the Trash. 0 if both went.
  nonisolated static func remove() -> Int32 {
    var code: Int32 = 0
    let service = SMAppService.agent(plistName: plist)
    if service.status != .notRegistered {
      do { try service.unregister() } catch {
        FileHandle.standardError.write(Data("taskbox couldn't unregister its background process: \(error.localizedDescription)\n".utf8))
        code = 1
      }
    }
    let app = Bundle.main.bundleURL
    if app.path == "/Applications/Taskbox.app", FileManager.default.fileExists(atPath: app.path) {
      do { try FileManager.default.trashItem(at: app, resultingItemURL: nil) } catch { code = 1 }
    }
    return code
  }
}

// What the pkg removed of taskbox v3, said once after the install that removed it.
@MainActor
enum MovedNote {
  static let path = "/Library/Application Support/Taskbox/moved-from-v3.txt"

  static func showOnce() {
    guard Agent.override == nil,
      let text = try? String(contentsOfFile: path, encoding: .utf8), !text.isEmpty,
      let at = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date
    else { return }
    let key = "movedFromV3Shown"
    guard UserDefaults.standard.double(forKey: key) != at.timeIntervalSince1970 else { return }
    UserDefaults.standard.set(at.timeIntervalSince1970, forKey: key)
    let alert = NSAlert()
    alert.messageText = "taskbox v4 replaced taskbox v3 on this Mac"
    alert.informativeText = text
    NSApp.activate()
    alert.runModal()
  }
}

// Alarms become notifications, each once while it lasts.
@MainActor
enum Notifier {
  private static var shown = Set<String>()

  static func post(_ alarms: [Alarm]) {
    shown.formIntersection(alarms.map(\.id))
    let fresh = alarms.filter { !shown.contains($0.id) }
    guard !fresh.isEmpty else { return }
    shown.formUnion(fresh.map(\.id))
    let notes = fresh.map { (id: $0.id, text: $0.text) }
    Task {
      let center = UNUserNotificationCenter.current()
      guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
      for n in notes {
        let c = UNMutableNotificationContent()
        c.title = "taskbox"
        c.body = n.text
        try? await center.add(UNNotificationRequest(identifier: n.id, content: c, trigger: nil))
      }
    }
  }
}
