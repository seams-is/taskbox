// What a person does at the VM's screen, for the self-test, in the VM:
//   selftest-allow switch NAME...  allows a background item in Login Items once System Settings shows it. NAME is the
//                                row's: the developer's name for a signed app on macOS 26, the app's name on macOS 27;
//                                the first that shows is used. The switch is found by accessibility (macOS names it
//                                background-switch-NAME), not by its place on the screen.
//   selftest-allow type          types the line on stdin and Return, as into a password dialog.
import AppKit
import ApplicationServices

let verb = CommandLine.arguments.dropFirst().first ?? ""
let names = Array(CommandLine.arguments.dropFirst(2))
guard verb == "type" || (verb == "switch" && !names.isEmpty) else { print("usage: selftest-allow switch NAME... | type"); exit(2) }
var name = names.joined(separator: " or ")
guard AXIsProcessTrusted() else { print("failed: this VM's user may not use accessibility, so nothing can be pressed or typed"); exit(1) }
if verb == "type" {
  let text = readLine() ?? ""
  let source = CGEventSource(stateID: .hidSystemState)
  for unit in Array(text.utf16) {
    var u = unit
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
      e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
      e?.post(tap: .cghidEventTap)
      usleep(20_000)
    }
  }
  usleep(300_000)
  for down in [true, false] { CGEvent(keyboardEventSource: source, virtualKey: 36, keyDown: down)?.post(tap: .cghidEventTap); usleep(20_000) }
  exit(0)
}
func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
}
func find(_ e: AXUIElement, _ depth: Int = 0) -> AXUIElement? {
  if let id = attr(e, kAXIdentifierAttribute) as? String, let n = names.first(where: { id == "background-switch-\($0)" }), attr(e, kAXSubroleAttribute) as? String == "AXSwitch" { name = n; return e }
  guard depth < 40 else { return nil }
  for k in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { if let f = find(k, depth + 1) { return f } }
  return nil
}
func on(_ e: AXUIElement) -> Bool { (attr(e, kAXValueAttribute) as? Int) == 1 }
for _ in 0..<60 {
  if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").first {
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    for w in (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
      guard let sw = find(w) else { continue }
      if on(sw) { print("\(name) was already allowed"); exit(0) }
      AXUIElementPerformAction(sw, kAXPressAction as CFString)
      for _ in 0..<20 {
        usleep(500_000)
        if on(sw) { print("allowed \(name) in Login Items"); exit(0) }
      }
      print("failed: \(name)'s switch stayed off after it was pressed")
      exit(1)
    }
  }
  usleep(500_000)
}
// What System Settings shows instead: each switch, and each element whose identifier names a switch or a background
// item, so the log says what to match when macOS renames them.
func shown(_ e: AXUIElement, _ depth: Int = 0, _ out: inout [String]) {
  let id = attr(e, kAXIdentifierAttribute) as? String ?? ""
  let sub = attr(e, kAXSubroleAttribute) as? String ?? ""
  let role = attr(e, kAXRoleAttribute) as? String ?? ""
  if sub == "AXSwitch" || role == "AXCheckBox" || id.lowercased().contains("switch") || id.lowercased().contains("background") {
    out.append("\(role)/\(sub) id=\(id) title=\(attr(e, kAXTitleAttribute) as? String ?? "") description=\(attr(e, kAXDescriptionAttribute) as? String ?? "")")
  }
  guard depth < 40 else { return }
  for k in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { shown(k, depth + 1, &out) }
}
print("failed: Login Items shows no switch for \(name) after 30 s")
if let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").first {
  let ax = AXUIElementCreateApplication(app.processIdentifier)
  var out: [String] = []
  for w in (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? [] { out.append("window: \(attr(w, kAXTitleAttribute) as? String ?? "")"); shown(w, 0, &out) }
  print("System Settings shows:\n" + (out.isEmpty ? "no window" : out.joined(separator: "\n")))
} else {
  print("System Settings isn't running")
}
exit(1)
