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
  // The background process is another version than this app: what the person should know.
  private(set) var skew: String?
  // When the last answer came, for "as of" on a stale read.
  private(set) var at = Date()

  struct Problem: Equatable {
    let text: String
    let action: Action?
    enum Action { case openLoginItems, showLog }
  }

  func start() {
    Notifier.setUp()
    // The key approvals are signed with: made here, on every Mac, before the agent first needs it.
    do { try PersonKey.ensure() } catch { problem = .init(text: "Taskbox couldn't make this Mac's approval key: \((error as? PersonKey.Failure)?.why ?? error.localizedDescription). This is \(Report.bug).", action: .showLog) }
    Thread.detachNewThread { Feed.follow() }
  }

  // Whether this app has seen taskbox running, so a Quit it sees is this taskbox's, not the end of one from before.
  private var sawRunning = false

  private func show(_ s: Snapshot) {
    // Quit, here or from taskbox quit: the app closes with it. Opened while one was still quitting, it waits for
    // that to finish, then starts taskbox again.
    if s.quitting == true {
      if sawRunning { NSApp.terminate(nil) }
      lost(.init(text: "taskbox is quitting; it starts again in a moment…", action: nil))
      return
    }
    sawRunning = true
    snapshot = s
    problem = nil
    skew = Skew.check(s)
    at = Date()
    Notifier.post(s)
    PairPopups.update(s)
    PersonAsks.update(s)
    PersonHandover.update(s)
  }

  private func lost(_ p: Problem) {
    snapshot = nil
    problem = p
  }

  // Runs on its own thread for the app's life: watch, and when the agent goes away, start it and watch again.
  nonisolated private static func follow() {
    let watch = try! JSONSerialization.data(withJSONObject: ["op": "watch"])
    var outage = Background.Outage()
    while true {
      var why = "it isn't running"
      var answered = false
      do {
        try Agent.exchange(watch) { line in
          answered = true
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
      if answered { outage = Background.Outage() }
      // Said before macOS is asked: with its record of the background item broken, the asking can hang, and
      // the menu shows this meanwhile rather than nothing.
      if outage.since == nil {
        outage.since = Date()
        let first = Feed.Problem(text: "taskbox isn't answering (\(why)). Checking its background process…", action: .showLog)
        DispatchQueue.main.async { MainActor.assumeIsolated { Feed.shared.lost(first) } }
      }
      let problem = Background.ensure(why: why, outage: &outage)
      DispatchQueue.main.async { MainActor.assumeIsolated { Feed.shared.lost(problem) } }
      Thread.sleep(forTimeInterval: 2)
    }
  }
}

// The background process as a per-user LaunchAgent inside the app (Contents/Library/LaunchAgents), so it
// needs no admin and updates with the app. macOS shows its own "background item added" notice.
enum Background {
  // As app/build.sh names it: is.seams.taskbox.agent.plist, or is.seams.taskbox.dev.agent.plist in a dev build.
  static let plist = "\(Bundle.main.bundleIdentifier ?? "is.seams.taskbox").agent.plist"

  // Since when nothing has answered, and whether the app registered the process again in that time.
  struct Outage {
    var since: Date?
    var tried = false
    var started = false // asked launchd to start it, once: it stays stopped after Quit until asked
  }

  static let label = plist.replacingOccurrences(of: ".plist", with: "")

  // launchctl on the background process: kickstart starts it if it isn't running (after Quit), kill TERM stops
  // it as a logout does. Neither changes how it's registered, so the next login starts it as ever.
  @discardableResult nonisolated static func launchctl(_ args: [String], out: UnsafeMutablePointer<String>? = nil) -> Bool {
    let p = Process()
    let pipe = Pipe()
    p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    p.arguments = args
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return false }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    out?.pointee = String(decoding: data, as: UTF8.self)
    return p.terminationStatus == 0
  }

  // A Mac updated from v4.0.0-rc.4 or earlier still has the agent loaded as it was then, restarted however it
  // exits (KeepAlive true), until it next logs in. Quit then takes it out of launchd (bootout); opening Taskbox
  // registers it again (ensure), from the plist in the app now, so it's fixed from then on.
  nonisolated static func alwaysRestarts() -> Bool {
    var text = ""
    guard Agent.override == nil, launchctl(["print", "gui/\(getuid())/\(label)"], out: &text) else { return false }
    return text.split(separator: "\n").contains { $0.contains("properties = ") && $0.contains("keepalive") }
  }
  nonisolated static func unloadOnceGone() {
    for _ in 0..<120 {
      guard let fd = try? Agent.connect(timeout: 1) else { break }
      close(fd)
      Thread.sleep(forTimeInterval: 0.5)
    }
    launchctl(["bootout", "gui/\(getuid())/\(label)"])
  }
  nonisolated static func start() -> Bool { launchctl(["kickstart", "gui/\(getuid())/\(label)"]) }
  @discardableResult nonisolated static func stop() -> Bool {
    Agent.override == nil && launchctl(["kill", "TERM", "gui/\(getuid())/\(label)"])
  }

  nonisolated static func ensure(why: String, outage: inout Outage) -> Feed.Problem {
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
        return .init(text: "taskbox couldn't start its background process: \(error.localizedDescription). Quit and open Taskbox again; if it lasts, this is \(Report.bug).", action: .showLog)
      }
    case .requiresApproval:
      return .init(text: "taskbox needs to run in the background. Turn it on in System Settings, Login Items.", action: .openLoginItems)
    case .enabled:
      // Quit leaves it registered but stopped: opening Taskbox starts it.
      if !outage.started {
        outage.started = true
        if start() { return .init(text: "Starting taskbox…", action: nil) }
        // Registered but not in launchd (Quit took out one loaded as it was before Quit): register it again now.
        outage.since = .distantPast
      }
      // macOS can say it's on while launchd can't start it (its app was deleted): register it again, once.
      let ownCopy = Identity.dev || Placement.places.contains(Bundle.main.bundleURL.resolvingSymlinksInPath().path)
      switch Heal.step(downFor: Date().timeIntervalSince(outage.since ?? Date()), tried: outage.tried, ownCopy: ownCopy) {
      case .wait:
        return .init(text: "taskbox's background process isn't answering (\(why)). It restarts by itself; if this lasts, its log says why.", action: .showLog)
      case .reregister:
        outage.tried = true
        do {
          try service.unregister()
          try service.register()
          return .init(text: "taskbox's background process wasn't answering, so Taskbox registered it again. Starting taskbox…", action: nil)
        } catch {
          return .init(text: "taskbox's background process isn't answering (\(why)), and registering it again failed: \(error.localizedDescription). Turn taskbox off and on in System Settings, General, Login Items, then quit and open Taskbox; if it lasts, this is \(Report.bug).", action: .openLoginItems)
        }
      case .report:
        return .init(text: "taskbox's background process isn't answering (\(why))\(outage.tried ? ", even after Taskbox registered it again" : ""). Quit Taskbox and open it from Applications; if it lasts, this is \(Report.bug).", action: .showLog)
      }
    @unknown default:
      return .init(text: "macOS can't find taskbox's background process in this app. Install taskbox again; if it lasts, this is \(Report.bug).", action: nil)
    }
  }
}

// The background process answering is another version than this app: an install replaced the app but left one
// of the two running from before. Neither restart cuts running work: this app, if the one on disk is newer, opens
// that one and quits (work runs in the background process); the background process restarts only once no job
// or service runs, by itself (restartDue) or, for one from before it could, by launchd when this app asks.
@MainActor
enum Skew {
  static let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
  private static var reopening = false
  private static var asked = Date.distantPast

  static func check(_ s: Snapshot) -> String? {
    guard !mine.isEmpty, s.agent != mine else { return nil }
    let was = s.agent.map { "still \($0)" } ?? "an older version"
    guard Agent.override == nil else { return "taskbox's background process is \(was), but this app is \(mine)." }
    let plist = Bundle.main.bundleURL.appendingPathComponent("Contents/Info.plist")
    if let onDisk = NSDictionary(contentsOf: plist)?["CFBundleShortVersionString"] as? String, onDisk != mine {
      if !reopening {
        reopening = true
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: config) { _, _ in
          DispatchQueue.main.async { NSApp.terminate(nil) }
        }
      }
      return "Opening Taskbox \(onDisk), just installed…"
    }
    let busy = (s.items ?? []).contains { ["starting", "running", "ending"].contains($0.state) } || (s.services ?? []).contains(where: \.open)
    if busy { return "taskbox's background process is \(was): it restarts on \(mine) when the running work ends." }
    // Idle: one that restarts by itself does so within a turn; an older one is restarted here, at most once a minute.
    if s.restartDue == nil, Date().timeIntervalSince(asked) > 60 {
      asked = Date()
      let restart = Process()
      restart.executableURL = URL(fileURLWithPath: "/bin/launchctl")
      restart.arguments = ["kickstart", "-k", "gui/\(getuid())/\(Background.label)"]
      do { try restart.run() } catch {
        return "taskbox's background process is \(was), but this app is \(mine), and it couldn't be restarted (\(error.localizedDescription)). Quit Taskbox and open it again."
      }
    }
    return "Restarting taskbox's background process on \(mine)…"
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

// Where a bug is reported, and the log to attach: one place, as src/shell/report.ts.
enum Report {
  static let issues = "https://github.com/seams-is/taskbox/issues"
  static let log = "~/Library/Logs/taskbox/agent.log"
  static let bug = "a bug to report at \(issues) (attach \(log))"
}

// Alarms, approval requests and notices become notifications, each once while it lasts. The menu shows them
// all too: nothing depends on a notification being allowed or seen.
@MainActor
enum Notifier {
  private static var shown = Set<String>()
  // Notices from before the app started were shown then, or are old news.
  private static let since = Date().timeIntervalSince1970 * 1000 - 60_000

  static func setUp() {
    let center = UNUserNotificationCenter.current()
    center.delegate = NotificationActions.shared
    let approve = UNNotificationAction(identifier: "approve", title: "Approve", options: [.foreground])
    let deny = UNNotificationAction(identifier: "deny", title: "Deny", options: [.foreground])
    center.setNotificationCategories([UNNotificationCategory(identifier: "approval", actions: [approve, deny], intentIdentifiers: [])])
  }

  struct Note: Sendable {
    let id: String
    let body: String
    var mac: String?
    var item: String?
  }

  static func notes(_ s: Snapshot) -> [Note] {
    s.view.alarms.map { Note(id: "alarm|\($0.id)", body: $0.text) }
      + s.view.needsYou.compactMap { n in
        n.item.map {
          let body = n.mac == s.name ? n.text : "\(n.mac): \(n.text)"
          return Note(id: "approval|\(n.mac)|\($0)", body: n.command.map { "\(body)\n\(Copy.approvalRuns(command: $0))" } ?? body, mac: n.mac, item: $0)
        }
      }
      + (s.notices ?? []).filter { $0.at >= since }.map { Note(id: "notice|\($0.id)", body: $0.text) }
  }

  static func post(_ s: Snapshot) {
    let all = notes(s)
    shown.formIntersection(all.map(\.id))
    let fresh = all.filter { !shown.contains($0.id) }
    guard !fresh.isEmpty else { return }
    shown.formUnion(fresh.map(\.id))
    Task { await send(fresh) }
  }

  static func send(_ notes: [Note]) async {
    let center = UNUserNotificationCenter.current()
    guard (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true else { return }
    for n in notes {
      let c = UNMutableNotificationContent()
      c.title = n.item == nil ? "taskbox" : "taskbox: approve?"
      c.body = n.body
      if let mac = n.mac, let item = n.item {
        c.categoryIdentifier = "approval"
        c.userInfo = ["mac": mac, "item": item]
      }
      try? await center.add(UNNotificationRequest(identifier: n.id, content: c, trigger: nil))
    }
  }
}

// A notification's Approve or Deny: the app still asks for Touch ID or the password before it takes effect.
final class NotificationActions: NSObject, UNUserNotificationCenterDelegate, Sendable {
  static let shared = NotificationActions()

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
    [.banner, .list, .sound]
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    let info = response.notification.request.content.userInfo
    let action = response.actionIdentifier
    guard let mac = info["mac"] as? String, let item = info["item"] as? String, action == "approve" || action == "deny" else { return }
    let r = await Approvals.answer(item, on: mac, yes: action == "approve")
    if !r.ok { await Notifier.send([.init(id: "answer|\(item)|\(Date().timeIntervalSince1970)", body: r.why ?? Copy.appRefusedNoReason)]) }
  }
}

// Approve or Deny an item asking on a box: this Mac's person signs the yes or no for that item on that box,
// which checks it against this Mac's pinned key.
@MainActor
enum Approvals {
  static func answer(_ item: String, on box: String, yes: Bool) async -> Reply {
    guard let me = Feed.shared.snapshot?.name else { return Reply(why: "taskbox isn't answering on this Mac yet: try again in a moment") }
    let action = yes ? "approve" : "deny"
    var req: [String: Any] = ["op": "command", "event": ["type": action, "id": item]]
    if box != me { req["on"] = box }
    // macOS's sheet names the exact command a host job here would run, so the yes is to that command.
    let command = Feed.shared.snapshot?.view.needsYou.first { $0.mac == box && $0.item == item }?.command
    let reason = yes ? command.map { Copy.appPersonApproveCommand(id: item, mac: box, command: $0) } : nil
    return await Person.ask(req, me: me, on: box, action: action, id: item, reason: reason)
  }
}
