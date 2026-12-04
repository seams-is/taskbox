// What a button does outside the engine: Touch ID for a person's yes, and opening the Mac's own apps
// and Settings panes. taskbox changes no macOS setting; it only opens the pane where the person can.
import AppKit
import ServiceManagement

enum Person {
  // This Mac's person key (src/shell/keys.ts): made by the agent with -t bio, so every signature needs Touch ID.
  static let handle = URL(fileURLWithPath: Agent.socketPath).deletingLastPathComponent().appendingPathComponent("key/person").path

  // A person's proof for the engine (src/shell/person.ts): Touch ID signs what the person said yes to, here.
  // .none: this Mac has no Touch ID key, so it sends none and the agent judges. .failed: Touch ID didn't pass.
  enum Proof { case signed([String: Any]), none, failed(String) }
  struct Failure: Error { let why: String }

  static func proof(me: String, on: String, action: String, id: String) async -> Proof {
    guard FileManager.default.fileExists(atPath: handle) else { return .none }
    let at = Int64(Date().timeIntervalSince1970 * 1000)
    let text = "taskbox-person v1\n\(me)\n\(on)\n\(action)\n\(id)\n\(at)\n"
    let signed = await Task.detached { () -> Result<String, Failure> in
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/bin/ssh-keygen")
      p.arguments = ["-Y", "sign", "-n", "taskbox-person", "-f", handle]
      p.environment = ["SSH_SK_PROVIDER": "/usr/lib/ssh-keychain.dylib", "PATH": "/usr/bin:/bin"]
      let input = Pipe(), output = Pipe()
      p.standardInput = input
      p.standardOutput = output
      p.standardError = FileHandle.nullDevice
      do { try p.run() } catch { return .failure(Failure(why: "Touch ID couldn't be asked for: \(error.localizedDescription)")) }
      input.fileHandleForWriting.write(Data(text.utf8))
      try? input.fileHandleForWriting.close()
      let sig = output.fileHandleForReading.readDataToEndOfFile()
      p.waitUntilExit()
      guard p.terminationStatus == 0, let s = String(data: sig, encoding: .utf8), !s.isEmpty else { return .failure(Failure(why: "Touch ID didn't pass, so nothing was done.")) }
      return .success(s)
    }.value
    switch signed {
    case let .success(sig): return .signed(["mac": me, "on": on, "action": action, "id": id, "at": at, "sig": sig])
    case let .failure(f): return .failed(f.why)
    }
  }

  // A request that needs a person: with this Mac's Touch ID proof added, or why not.
  @MainActor static func ask(_ request: [String: Any], me: String, on: String, action: String, id: String) async -> Reply {
    var req = request
    switch await proof(me: me, on: on, action: action, id: id) {
    case let .signed(p): req["proof"] = p
    case .none: break
    case let .failed(why): return Reply(why: why)
    }
    return await Agent.ask(req)
  }
}

@MainActor
enum Open {
  // Tailscale's own app, standalone or App Store; its download page if neither is here.
  static func tailscale() {
    let ids = ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"]
    if let app = ids.lazy.compactMap({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }).first {
      NSWorkspace.shared.openApplication(at: app, configuration: .init())
    } else {
      NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!)
    }
  }

  static func log() {
    let url = URL(fileURLWithPath: Agent.logPath)
    if FileManager.default.fileExists(atPath: url.path) {
      NSWorkspace.shared.activateFileViewerSelecting([url])
    } else {
      NSWorkspace.shared.open(url.deletingLastPathComponent())
    }
  }

  static func loginItems() { SMAppService.openSystemSettingsLoginItems() }

  private static let panes: [String: String] = [
    "Open Software Update": "com.apple.Software-Update-Settings.extension",
    "Open Date & Time": "com.apple.Date-Time-Settings.extension",
    "Open Privacy settings": "com.apple.settings.PrivacySecurity.extension",
    "Free space": "com.apple.settings.Storage",
  ]

  // The engine's fix for a check, where it is a place to go. False if it isn't one.
  static func fix(_ action: String) -> Bool {
    switch action {
    case "Open Tailscale": tailscale()
    case "Report a bug": log()
    default:
      guard let pane = panes[action] else { return false }
      NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:\(pane)")!)
    }
    return true
  }
}
