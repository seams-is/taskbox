// Remove's last part, in a new instance of the app that the engine opens with --remove once its own removal is
// done: the background process unregistered, this account's taskbox files and Secure Enclave keys deleted, the
// parts the pkg placed as root removed with macOS's one admin approval (Uninstall.swift), the app put in the
// Trash, then exactly what was removed and what stays.
import AppKit
import ServiceManagement

@MainActor
enum Remove {
  private static let fm = FileManager.default
  private static let home = fm.homeDirectoryForCurrentUser
  static let support = home.appendingPathComponent("Library/Application Support/\(Identity.name)")
  static let logs = home.appendingPathComponent("Library/Logs/\(Identity.name)")
  // The pkg's, so the installed app's: a dev build never takes them.
  static let rootParts = Identity.dev ? [] : ["/usr/local/bin/taskbox", "/Library/Application Support/Taskbox"]
  static let issues = "https://github.com/seams-is/taskbox/issues"

  struct Failure: Error { let why: String }

  struct Report {
    var removed: [String] = []
    var left: [String] = []
    var stays: [String] = []
  }

  // 0 when everything taskbox placed is gone.
  static func run() -> Int32 {
    var r = Report()
    unregister(&r)
    let github = githubApp()
    deleteKeys(&r)
    delete(support, as: "taskbox's settings, state and keys (~/Library/Application Support/\(Identity.name))", &r)
    if rootParts.contains(where: there) { root(&r) }
    // Its uninstall stays at hand while a root part is left.
    if !rootParts.contains(where: there) { trashApp(&r) }
    // The log stays while anything is left, for a bug report.
    if r.left.isEmpty { delete(logs, as: "taskbox's log (~/Library/Logs/\(Identity.name))", &r) } else { r.stays.append("taskbox's log, \(logs.path): attach it to a bug report at \(issues)") }
    if there(home.appendingPathComponent(".tart").path) { r.stays.append("Tart's VM images in ~/.tart: delete them there if you don't need them") }
    if let github { r.stays.append(Copy.removeGithubApp(slug: github.slug, url: "https://github.com/organizations/\(github.org)/settings/apps/\(github.slug)/advanced")) }
    r.stays.append("Tailscale: it is Tailscale's own app, not taskbox's")
    show(r)
    return r.left.isEmpty ? 0 : 1
  }

  private static func there(_ path: String) -> Bool {
    var st = stat()
    return lstat(path, &st) == 0
  }

  private static func unregister(_ r: inout Report) {
    // The menu-bar app starts the agent again whenever it stops answering, so it quits first.
    quitOthers()
    let service = SMAppService.agent(plistName: Background.plist)
    if service.status == .enabled || service.status == .requiresApproval {
      do {
        try service.unregister()
        r.removed.append("taskbox's background process")
      } catch {
        r.left.append("taskbox's background process (\(error.localizedDescription)): turn it off in System Settings, General, Login Items")
      }
    }
    // macOS stops it; its files go only once it no longer writes them.
    for _ in 0..<40 {
      guard let fd = try? Agent.connect(timeout: 1) else { break }
      close(fd)
      Thread.sleep(forTimeInterval: 0.25)
    }
  }

  private static func quitOthers() {
    let me = ProcessInfo.processInfo.processIdentifier
    let others = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "is.seams.taskbox").filter { $0.processIdentifier != me }
    for a in others { a.terminate() }
    // isTerminated needs a run loop, which this instance doesn't run yet: ask the kernel instead.
    let alive = { (a: NSRunningApplication) in kill(a.processIdentifier, 0) == 0 }
    for _ in 0..<20 where others.contains(where: alive) { Thread.sleep(forTimeInterval: 0.25) }
    for a in others where alive(a) { a.forceTerminate() }
  }

  // The GitHub App setup made, by its name and org, before its record goes with the folder: Remove names the page
  // on GitHub that deletes it.
  private static func githubApp() -> (slug: String, org: String)? {
    guard let d = try? Data(contentsOf: support.appendingPathComponent("github/app.json")),
      let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let slug = o["slug"] as? String, let org = o["org"] as? String,
      slug.range(of: "^[a-z0-9][a-z0-9-]{0,63}$", options: .regularExpression) != nil, org.range(of: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}$", options: .regularExpression) != nil
    else { return nil }
    return (slug, org)
  }

  // The Secure Enclave keys taskbox made: the person key and its pin (PersonKey.swift), and the device keys by the hashes it wrote when it made them (src/shell/keys.ts).
  private static func deleteKeys(_ r: inout Report) {
    PersonKey.store.forget()
    let dir = support.appendingPathComponent("key")
    let made = ((try? fm.contentsOfDirectory(atPath: dir.path)) ?? []).filter { $0 == "made" || $0.hasSuffix(".made") }
    var gone = 0
    for f in made {
      guard let hash = (try? String(contentsOf: dir.appendingPathComponent(f), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines),
        hash.range(of: "^[0-9A-F]{40}$", options: .regularExpression) != nil
      else { continue }
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/sbin/sc_auth")
      p.arguments = ["delete-ctk-identity", "-h", hash]
      p.standardOutput = FileHandle.nullDevice
      p.standardError = FileHandle.nullDevice
      if (try? p.run()) != nil { p.waitUntilExit() }
      if p.terminationStatus == 0 { gone += 1 } else { r.left.append("a Secure Enclave key of taskbox's (\(hash)): sc_auth delete-ctk-identity -h \(hash) removes it") }
    }
    if gone > 0 { r.removed.append("taskbox's Secure Enclave key\(gone == 1 ? "" : "s") on this Mac") }
  }

  private static func delete(_ url: URL, as what: String, _ r: inout Report) {
    guard there(url.path) else { return }
    do {
      try fm.removeItem(at: url)
      r.removed.append(what)
    } catch {
      r.left.append("\(what): \(error.localizedDescription)")
    }
  }

  // The pkg's root parts: Uninstall.script, as root, with one admin approval. What it prints is what it did.
  private static func root(_ r: inout Report) {
    while true {
      switch admin(Uninstall.script) {
      case let .success(out):
        for line in out.split(whereSeparator: \.isNewline).map(String.init) {
          if line.hasPrefix("removed: ") { r.removed.append(String(line.dropFirst(9))) } else if line.hasPrefix("left: ") { r.left.append(String(line.dropFirst(6))) }
        }
        return
      case let .failure(f):
        let why = f.why
        let a = NSAlert()
        a.messageText = "Removing taskbox needs an admin"
        a.informativeText = "Softnet, the taskbox command and this Mac's taskbox record were installed for every account, so macOS asks an admin to remove them (\(why))."
        a.addButton(withTitle: "Try Again")
        a.addButton(withTitle: "Leave Them")
        NSApp.activate()
        if a.runModal() == .alertFirstButtonReturn { continue }
        r.left.append(contentsOf: rootParts.filter(there).map { Copy.removeRootLeft(path: $0) })
        return
      }
    }
  }

  // The script goes as text, never as a path: root runs the words compiled into this signed app, not a file.
  private static func admin(_ script: String) -> Result<String, Failure> {
    // The VM self-test: sudo without a password stands in for the admin, as it does for Installer.
    if ProcessInfo.processInfo.environment["TASKBOX_SELFTEST_SUDO"] == "1" {
      let p = Process(), out = Pipe()
      p.executableURL = URL(fileURLWithPath: "/usr/bin/sudo")
      p.arguments = ["-n", "/bin/sh", "-c", script]
      p.standardOutput = out
      p.standardError = FileHandle.nullDevice
      do { try p.run() } catch { return .failure(Failure(why: error.localizedDescription)) }
      let text = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      p.waitUntilExit()
      return p.terminationStatus == 0 ? .success(text) : .failure(Failure(why: "sudo exit \(p.terminationStatus)"))
    }
    // Base64 has no character AppleScript or the shell would read as anything but text.
    let b64 = Data(script.utf8).base64EncodedString()
    let src = "do shell script \"/bin/sh -c \\\"$(/bin/echo \(b64) | /usr/bin/base64 --decode)\\\"\" with prompt \"Taskbox is removing what it installed for every account on this Mac: Softnet, the taskbox command and this Mac's taskbox record.\" with administrator privileges"
    var err: NSDictionary?
    guard let out = NSAppleScript(source: src)?.executeAndReturnError(&err) else {
      if (err?[NSAppleScript.errorNumber] as? Int) == -128 { return .failure(Failure(why: "the admin prompt was cancelled")) }
      return .failure(Failure(why: (err?[NSAppleScript.errorMessage] as? String) ?? "macOS didn't run it"))
    }
    // do shell script ends lines with a carriage return.
    return .success((out.stringValue ?? "").replacingOccurrences(of: "\r", with: "\n"))
  }

  private static func trashApp(_ r: inout Report) {
    let app = Bundle.main.bundleURL
    guard Placement.places.contains(app.path), fm.fileExists(atPath: app.path) else { return }
    do {
      try fm.trashItem(at: app, resultingItemURL: nil)
      r.removed.append("Taskbox.app (in the Trash)")
    } catch {
      r.left.append("Taskbox.app: drag it from Applications to the Trash (\(error.localizedDescription))")
    }
  }

  static func text(_ r: Report) -> String {
    var s = "Removed:\n" + (r.removed.isEmpty ? "- nothing\n" : r.removed.map { "- \($0)\n" }.joined())
    if !r.left.isEmpty { s += "\nNot removed:\n" + r.left.map { "- \($0)\n" }.joined() }
    s += "\nStays, as it isn't taskbox's to remove:\n" + r.stays.map { "- \($0)\n" }.joined()
    return s
  }

  private static func show(_ r: Report) {
    let body = text(r)
    // The VM self-test reads the report from a file: there is no one at the screen.
    if let path = ProcessInfo.processInfo.environment["TASKBOX_REMOVE_REPORT"] {
      try? body.write(toFile: path, atomically: true, encoding: .utf8)
      return
    }
    let a = NSAlert()
    a.messageText = r.left.isEmpty ? "taskbox is removed from this Mac" : "taskbox is removed, except what's listed"
    a.informativeText = body
    NSApp.activate()
    a.runModal()
  }
}
