// What a button does outside the engine: Touch ID for a person's approval, and opening the Mac's own apps
// and Settings panes. taskbox changes no macOS setting; it only opens the pane where the person can.
import AppKit
import LocalAuthentication
import ServiceManagement

enum Person {
  // Touch ID, or this Mac's password where there is none. True only if it passed just now.
  static func confirm(_ reason: String) async -> Bool {
    let context = LAContext()
    var error: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return false }
    return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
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
