// Remove's last part, in a new instance of the app that the engine opens with --remove once its own removal is
// done (and, for Remove everything, taskbox's VMs and images deleted): the background process unregistered, this
// account's taskbox files and Secure Enclave keys deleted, the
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
    let data = removedData()
    deleteKeys(&r)
    delete(support, as: Copy.appRemoveSettings(folder: Identity.name), &r)
    if rootParts.contains(where: there) { root(&r) }
    // Its uninstall stays at hand while a root part is left.
    if !rootParts.contains(where: there) { trashApp(&r) }
    // The log stays while anything is left, for a bug report.
    if r.left.isEmpty { delete(logs, as: Copy.appRemoveLog(folder: Identity.name), &r) } else { r.stays.append(Copy.appRemoveLogStays(path: logs.path, url: issues)) }
    if let data { tart(data, &r) } else if there(home.appendingPathComponent(".tart").path) { r.stays.append(Copy.appRemoveTart) }
    if let github { r.stays.append(Copy.removeGithubApp(slug: github.slug, url: "https://github.com/organizations/\(github.org)/settings/apps/\(github.slug)/advanced")) }
    r.stays.append(Copy.appRemoveTailscale)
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
        r.removed.append(Copy.appRemoveBackground)
      } catch {
        r.left.append(Copy.appRemoveBackgroundLeft(why: error.localizedDescription))
      }
    }
    // Host jobs' helper, if host jobs were ever offered: macOS takes it out of Login Items. Its account goes in the
    // root step (Uninstall.swift).
    let helper = SMAppService.daemon(plistName: HostHelper.plist)
    if helper.status == .enabled || helper.status == .requiresApproval {
      do {
        try helper.unregister()
        r.removed.append(Copy.appRemoveHostHelper)
      } catch {
        r.left.append(Copy.appRemoveHostHelperLeft(why: error.localizedDescription))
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

  // What the engine did with taskbox's VMs and images (src/shell/lifecycle.ts removedDataFile), read before its
  // folder goes. Without it (an engine that didn't get that far), the one line about ~/.tart.
  private static func removedData() -> RemovedData? {
    guard let d = try? Data(contentsOf: support.appendingPathComponent("removed-data.json")) else { return nil }
    return try? JSONDecoder().decode(RemovedData.self, from: d)
  }

  // Each VM and image: deleted, with the space that freed; not deleted, and how to; kept, as the person chose; or not
  // taskbox's, and left alone.
  private static func tart(_ d: RemovedData, _ r: inout Report) {
    for e in d.deleted { r.removed.append(Copy.appRemoveDataDeleted(name: e.name, size: e.size, path: e.path)) }
    if !d.deleted.isEmpty, let freed = d.freed { r.removed.append(Copy.appRemoveDataFreed(size: TartData.text(freed))) }
    for e in d.left { r.left.append(Copy.appRemoveDataLeft(name: e.name, size: e.size, why: e.why ?? "", path: e.path)) }
    if !d.everything { for e in d.ours { r.stays.append(Copy.appRemoveDataKept(name: e.name, size: e.size, path: e.path)) } }
    if let u = d.unread { r.stays.append(u) }
    for e in d.notOurs { r.stays.append(Copy.appRemoveDataNotOurs(name: e.name, size: e.size, path: e.path)) }
  }

  // The Secure Enclave keys taskbox made: the person key and its pin (PersonKey.swift), and the device keys by the hashes it wrote when it made them (src/shell/keys.ts).
  // The person key goes only with the person's yes: the menu's Remove deleted it already, or Touch ID or the password here.
  // Neither waits for ever: a sheet no one answers is taken away after PersonKey.askWithin, and sc_auth is stopped
  // after scAuthWithin; what stays is said, with what to do.
  static let scAuthWithin: TimeInterval = 30

  private static func deleteKeys(_ r: inout Report) {
    // The sheet comes in front of whatever is open, since the engine opens this instance in the background.
    NSApp.activate()
    switch PersonKey.forgetAsked(reason: Copy.appSheetRemoveKey) {
    case .yes: break
    case .no: r.left.append(Copy.appRemovePersonKeyKept)
    case .unanswered: r.left.append(Copy.appRemovePersonKeyUnanswered(minutes: String(Int(PersonKey.askWithin / 60))))
    }
    let dir = support.appendingPathComponent("key")
    let made = ((try? fm.contentsOfDirectory(atPath: dir.path)) ?? []).filter { $0 == "made" || $0.hasSuffix(".made") }
    var gone = 0
    for f in made {
      guard let hash = (try? String(contentsOf: dir.appendingPathComponent(f), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines),
        hash.range(of: "^[0-9A-F]{40}$", options: .regularExpression) != nil
      else { continue }
      switch run("/usr/sbin/sc_auth", ["delete-ctk-identity", "-h", hash], within: scAuthWithin) {
      case 0: gone += 1
      case nil: r.left.append(Copy.appRemoveKeyStuck(hash: hash, seconds: String(Int(scAuthWithin))))
      default: r.left.append(Copy.appRemoveKeyLeft(hash: hash))
      }
    }
    if gone > 0 { r.removed.append(gone == 1 ? Copy.appRemoveKey : Copy.appRemoveKeys) }
  }

  // A tool's exit status (-1 when it couldn't start), or nil when it was still running after `within` seconds: then
  // it is stopped.
  private static func run(_ tool: String, _ args: [String], within: TimeInterval) -> Int32? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tool)
    p.arguments = args
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    let ended = DispatchSemaphore(value: 0)
    p.terminationHandler = { @Sendable _ in ended.signal() }
    guard (try? p.run()) != nil else { return -1 }
    if ended.wait(timeout: .now() + within) == .success { return p.terminationStatus }
    p.terminate()
    if ended.wait(timeout: .now() + 2) != .success { kill(p.processIdentifier, SIGKILL) }
    return nil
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
        a.messageText = Copy.appRemoveAdminTitle
        a.informativeText = Copy.appRemoveAdminWhy(why: why)
        a.addButton(withTitle: Copy.appRemoveTryAgain)
        a.addButton(withTitle: Copy.appRemoveLeave)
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
      return p.terminationStatus == 0 ? .success(text) : .failure(Failure(why: Copy.appRemoveSudoExit(status: String(p.terminationStatus))))
    }
    // Base64 has no character AppleScript or the shell would read as anything but text.
    let b64 = Data(script.utf8).base64EncodedString()
    // The prompt's words, as an AppleScript string.
    let prompt = Copy.appRemoveAdminPrompt.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    let src = "do shell script \"/bin/sh -c \\\"$(/bin/echo \(b64) | /usr/bin/base64 --decode)\\\"\" with prompt \"\(prompt)\" with administrator privileges"
    var err: NSDictionary?
    guard let out = NSAppleScript(source: src)?.executeAndReturnError(&err) else {
      if (err?[NSAppleScript.errorNumber] as? Int) == -128 { return .failure(Failure(why: Copy.appRemoveCancelled)) }
      return .failure(Failure(why: (err?[NSAppleScript.errorMessage] as? String) ?? Copy.appRemoveNotRun))
    }
    // do shell script ends lines with a carriage return.
    return .success((out.stringValue ?? "").replacingOccurrences(of: "\r", with: "\n"))
  }

  private static func trashApp(_ r: inout Report) {
    let app = Bundle.main.bundleURL
    guard Placement.places.contains(app.path), fm.fileExists(atPath: app.path) else { return }
    do {
      try fm.trashItem(at: app, resultingItemURL: nil)
      r.removed.append(Copy.appRemoveApp)
    } catch {
      r.left.append(Copy.appRemoveAppLeft(why: error.localizedDescription))
    }
  }

  static func text(_ r: Report) -> String {
    let list = { (lines: [String]) in lines.map { "- \($0)\n" }.joined() }
    var s = "\(Copy.appRemoveRemoved)\n" + list(r.removed.isEmpty ? [Copy.appRemoveNothing] : r.removed)
    if !r.left.isEmpty { s += "\n\(Copy.appRemoveNotRemoved)\n" + list(r.left) }
    s += "\n\(Copy.appRemoveStays)\n" + list(r.stays)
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
    a.messageText = r.left.isEmpty ? Copy.appRemoveDone : Copy.appRemovePartly
    a.informativeText = body
    NSApp.activate()
    a.runModal()
  }
}
