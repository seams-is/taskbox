// TaskboxSpike: the test app's main executable. Modes:
//   version             print the bundle version and run the bundled engine
//   replace NEW.app     replace this app's own bundle with NEW.app (the self-update test)
//   se-plain            Secure Enclave key, no user presence: make, sign, verify, reload from blob
//   se-presence         same with .userPresence (Touch ID or password prompt; needs a person)
//   notify              post a notification with an Approve action marked authenticationRequired; waits 120 s
//   lan HOST PORT       open a TCP connection to a LAN address (triggers the Local Network prompt); waits 60 s
//   shot APP PNG        screenshot APP's first window (or the main display if APP is "-"); needs Screen Recording
//   click X Y           left click at X,Y (global points); needs Accessibility
//   type TEXT           type TEXT into the frontmost app; needs Accessibility
import Foundation
import CryptoKit
import Security
import Network
import UserNotifications
import ScreenCaptureKit
import CoreGraphics
import ApplicationServices
import ImageIO
import UniformTypeIdentifiers

let args = Array(CommandLine.arguments.dropFirst())
let bundle = Bundle.main
let version = bundle.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
let log = FileHandle.standardOutput
func say(_ s: String) { print(s); fflush(stdout) }
// When started with `open`, stdout goes nowhere; mirror to a file the caller names.
if let path = ProcessInfo.processInfo.environment["SPIKE_LOG"] ?? args.first(where: { $0.hasPrefix("--log=") }).map({ String($0.dropFirst(6)) }) {
  FileManager.default.createFile(atPath: path, contents: nil)
  if let h = FileHandle(forWritingAtPath: path) { dup2(h.fileDescriptor, 1); dup2(h.fileDescriptor, 2) }
}
let mode = args.first(where: { !$0.hasPrefix("--") }) ?? "version"
say("app=\(bundle.bundlePath) version=\(version) uid=\(getuid()) mode=\(mode)")

switch mode {
case "version":
  let p = Process()
  p.executableURL = bundle.bundleURL.appendingPathComponent("Contents/Helpers/taskbox")
  try p.run(); p.waitUntilExit()
  say("engine exit=\(p.terminationStatus)")
case "replace":
  guard let src = args.dropFirst().first(where: { !$0.hasPrefix("--") }) else { say("replace needs NEW.app"); exit(2) }
  let fm = FileManager.default
  let target = bundle.bundleURL
  let parent = target.deletingLastPathComponent()
  // Stage next to the target (same volume), then swap atomically; keep the old copy for rollback.
  let staged = parent.appendingPathComponent(".TaskboxSpike.new.app")
  let kept = parent.appendingPathComponent(".TaskboxSpike.prev.app")
  try? fm.removeItem(at: staged); try? fm.removeItem(at: kept)
  do {
    try fm.copyItem(at: URL(fileURLWithPath: src), to: staged)
    say("staged ok")
    try fm.moveItem(at: target, to: kept)
    say("moved old aside ok")
    try fm.moveItem(at: staged, to: target)
    say("REPLACED ok")
  } catch {
    say("REPLACE FAILED: \(error)")
    if !fm.fileExists(atPath: target.path), fm.fileExists(atPath: kept.path) { try? fm.moveItem(at: kept, to: target); say("rolled back") }
    exit(1)
  }
case "se-plain", "se-presence":
  say("SecureEnclave.isAvailable=\(SecureEnclave.isAvailable)")
  let flags: SecAccessControlCreateFlags = mode == "se-presence" ? [.privateKeyUsage, .userPresence] : [.privateKeyUsage]
  var err: Unmanaged<CFError>?
  guard let ac = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &err) else { say("access control error \(String(describing: err))"); exit(2) }
  do {
    let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: ac)
    let msg = Data("taskbox spike".utf8)
    let sig = try key.signature(for: msg)
    say("made key (blob \(key.dataRepresentation.count) bytes), signed, valid=\(key.publicKey.isValidSignature(sig, for: msg))")
    // The app would keep only this blob (useless off this Mac's enclave) in a file; no keychain group needed.
    let again = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: key.dataRepresentation)
    let sig2 = try again.signature(for: msg)
    say("reloaded from blob, same public key=\(again.publicKey.rawRepresentation == key.publicKey.rawRepresentation), valid=\(key.publicKey.isValidSignature(sig2, for: msg))")
  } catch { say("SE error: \(error)"); exit(3) }
case "notify":
  final class D: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
      say("response action=\(r.actionIdentifier)"); done(); exit(0)
    }
    func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) { done([.banner]) }
  }
  let c = UNUserNotificationCenter.current(); let d = D(); c.delegate = d
  let approve = UNNotificationAction(identifier: "approve", title: "Approve", options: [.authenticationRequired])
  c.setNotificationCategories([UNNotificationCategory(identifier: "req", actions: [approve], intentIdentifiers: [])])
  c.requestAuthorization(options: [.alert]) { ok, err in
    say("authorized=\(ok) err=\(String(describing: err))")
    let body = UNMutableNotificationContent(); body.title = "TaskboxSpike"; body.body = "Workspace request: approve?"; body.categoryIdentifier = "req"
    c.add(UNNotificationRequest(identifier: "r1", content: body, trigger: nil)) { say("posted err=\(String(describing: $0))") }
  }
  RunLoop.main.run(until: Date().addingTimeInterval(120)); say("no response in 120 s")
case "lan":
  let rest = args.filter { !$0.hasPrefix("--") }
  guard rest.count >= 3, let port = NWEndpoint.Port(rest[2]) else { say("lan needs HOST PORT"); exit(2) }
  let conn = NWConnection(host: NWEndpoint.Host(rest[1]), port: port, using: .tcp)
  conn.stateUpdateHandler = { say("lan state=\($0)") }
  conn.start(queue: .main)
  RunLoop.main.run(until: Date().addingTimeInterval(60)); conn.cancel()
case "shot":
  let rest = args.filter { !$0.hasPrefix("--") }
  guard rest.count >= 3 else { say("shot needs APP PNG"); exit(2) }
  say("CGPreflightScreenCaptureAccess=\(CGPreflightScreenCaptureAccess())")
  SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: false) { content, err in
    guard let content else { say("SHOT FAILED (shareable content): \(String(describing: err))"); exit(3) }
    say("displays=\(content.displays.map { "\($0.displayID) \($0.width)x\($0.height)" }) windows=\(content.windows.count)")
    let filter: SCContentFilter; let cfg = SCStreamConfiguration()
    if rest[1] == "-" {
      guard let d = content.displays.first else { say("NO DISPLAY: nothing to capture"); exit(4) }
      filter = SCContentFilter(display: d, excludingWindows: []); cfg.width = d.width * 2; cfg.height = d.height * 2
    } else {
      let ws = content.windows.filter { ($0.owningApplication?.applicationName ?? "").localizedCaseInsensitiveContains(rest[1]) && $0.frame.width > 50 }
      guard let w = ws.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { say("no window for \(rest[1])"); exit(4) }
      say("window \"\(w.title ?? "")\" frame=\(w.frame) onScreen=\(w.isOnScreen)")
      filter = SCContentFilter(desktopIndependentWindow: w); cfg.width = Int(w.frame.width) * 2; cfg.height = Int(w.frame.height) * 2
    }
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { img, err in
      guard let img else { say("SHOT FAILED: \(String(describing: err))"); exit(3) }
      guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: rest[2]) as CFURL, UTType.png.identifier as CFString, 1, nil) else { exit(5) }
      CGImageDestinationAddImage(dest, img, nil); CGImageDestinationFinalize(dest)
      say("SHOT ok \(img.width)x\(img.height) -> \(rest[2])"); exit(0)
    }
  }
  RunLoop.main.run(until: Date().addingTimeInterval(30)); say("SHOT timed out"); exit(6)
case "click", "type":
  let rest = args.filter { !$0.hasPrefix("--") }
  say("AXIsProcessTrusted=\(AXIsProcessTrusted())")
  let src = CGEventSource(stateID: .hidSystemState)
  if mode == "click" {
    guard rest.count >= 3, let x = Double(rest[1]), let y = Double(rest[2]) else { say("click needs X Y"); exit(2) }
    let p = CGPoint(x: x, y: y)
    for t in [CGEventType.leftMouseDown, .leftMouseUp] { CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap); usleep(50_000) }
    say("CLICK posted at \(p)")
  } else {
    let text = rest.dropFirst().joined(separator: " ")
    for ch in text.utf16 { for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down); var c = ch; e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c); e?.post(tap: .cghidEventTap) }; usleep(20_000) }
    say("TYPE posted \(text.count) chars")
  }
default:
  say("unknown mode"); exit(2)
}
