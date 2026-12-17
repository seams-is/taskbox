// Taskbox.app: a menu-bar app over the background process. It draws what the engine shows and sends the
// events a person makes; the engine (Contents/Helpers/taskbox, also the CLI) owns every state.
import AppKit
import SwiftUI

@main
struct TaskboxApp: App {
  @State private var feed = Feed.shared

  init() {
    // The background process asks for this Mac's person key here: only the app reads it (PersonKey.swift).
    if CommandLine.arguments.contains(PersonKey.arg) { exit(PersonKey.answer()) }
    // While Add a Mac is open, the background process runs this for Bonjour (Bonjour.swift): no window, no app.
    if CommandLine.arguments.contains(BonjourHelper.arg) { BonjourHelper.run(CommandLine.arguments) }
    // A release outside ~/Applications and /Applications registers and starts nothing: it offers to move or open, then quits.
    if !Placement.runs(team: Placement.ownTeam(), bundle: Bundle.main.bundleURL.resolvingSymlinksInPath().path) {
      NSApplication.shared.setActivationPolicy(.accessory)
      DockIcon.start()
      exit(Misplaced.run())
    }
    // The engine's Remove opens a new instance with --remove: it removes the rest (Remove.swift), then quits.
    if CommandLine.arguments.contains("--remove") {
      NSApplication.shared.setActivationPolicy(.accessory)
      DockIcon.start()
      exit(Remove.run())
    }
    // In the Dock and ⌘-Tab while one of its windows is open (DockIcon.swift).
    DockIcon.start()
    Feed.shared.start()
    Updates.shared.start()
    DispatchQueue.main.async { MovedNote.showOnce() }
  }

  var body: some Scene {
    MenuBarExtra {
      MenuContent(feed: feed)
    } label: {
      MenuIcon(feed: feed)
    }
    .menuBarExtraStyle(.window)
    Window(Copy.appSetupTitle, id: "setup") { SetupView(feed: feed) }
      .windowResizability(.contentSize)
    WindowGroup(Copy.appAddTitle, id: "add", for: String.self) { $host in AddMacView(feed: feed, host: host ?? "") }
      .windowResizability(.contentSize)
  }
}

struct MenuIcon: View {
  let feed: Feed
  @Environment(\.openWindow) private var openWindow

  // What needs a person: each "Needs you" row and alarm, or 1 when taskbox isn't answering.
  private var count: Int {
    guard let s = feed.snapshot else { return feed.problem != nil ? 1 : 0 }
    return s.view.needsYou.count + s.view.alarms.count
  }

  var body: some View {
    HStack(spacing: 2) {
      Image(systemName: count > 0 ? "exclamationmark.triangle.fill" : "shippingbox")
      if count > 0 { Text("\(count)").monospacedDigit() }
    }
      .modifier(OfferSetup(install: feed.snapshot?.install) {
        openWindow(id: "setup")
        NSApp.activate()
      })
      .task { await Snapshotter.runIfAsked(feed) }
  }
}

// TASKBOX_SNAPSHOT=PATH writes the menu, as it shows now, to a PNG: a picture of the app with no Screen
// Recording permission. For development only.
@MainActor
enum Snapshotter {
  static func runIfAsked(_ feed: Feed) async {
    guard let path = ProcessInfo.processInfo.environment["TASKBOX_SNAPSHOT"] else { return }
    for _ in 0..<100 where feed.snapshot == nil { try? await Task.sleep(for: .milliseconds(200)) }
    try? await Task.sleep(for: .seconds(1))
    let view = NSHostingView(rootView: MenuContent(feed: feed).background(Color(nsColor: .windowBackgroundColor)))
    view.frame.size = view.fittingSize
    let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = view
    view.layoutSubtreeIfNeeded()
    guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
    view.cacheDisplay(in: view.bounds, to: rep)
    try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
  }
}

// The one window a release outside both Applications folders shows (Placement.swift): move it there, or open the copy
// that is there, or quit. Nothing else of taskbox runs in this instance.
@MainActor
enum Misplaced {
  static func run() -> Int32 {
    let fm = FileManager.default
    let here = Bundle.main.bundleURL.resolvingSymlinksInPath()
    let installed = Placement.places.first { fm.fileExists(atPath: $0) }
    let dest = URL(fileURLWithPath: Placement.destination(installed: installed, canWriteSystem: fm.isWritableFile(atPath: "/Applications"), home: Placement.home()))
    let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    let there = installed != nil ? Bundle(url: dest)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" : nil
    // ~/Applications may not be there yet: it is made, in the home folder.
    let folder = dest.deletingLastPathComponent().path
    let canWrite = (fm.isWritableFile(atPath: folder) || (!fm.fileExists(atPath: folder) && fm.isWritableFile(atPath: NSHomeDirectory())))
      && (there == nil || fm.isWritableFile(atPath: dest.path))
    let offer = Placement.offer(mine: mine, installed: there, canWrite: canWrite)

    let a = NSAlert()
    a.messageText = Copy.appMisplacedTitle
    let at = Copy.appMisplacedHere(folder: here.deletingLastPathComponent().path)
    switch offer {
    case .move:
      a.informativeText = at + (there.map { " " + Copy.appMisplacedReplaces(version: $0) } ?? "")
      a.addButton(withTitle: Copy.appMisplacedMove)
    case .openInstalled:
      a.informativeText = at + " " + Copy.appMisplacedInstalled(version: there.map { $0.isEmpty ? "" : " v\($0)" } ?? "")
      a.addButton(withTitle: Copy.appMisplacedOpen)
    case .neither:
      a.informativeText = at + " " + Copy.appMisplacedNeither
    }
    a.addButton(withTitle: Copy.appQuit)
    NSApp.activate()
    // With neither, the first button is Quit.
    guard a.runModal() == .alertFirstButtonReturn, offer != .neither else { return 0 }
    if offer == .move {
      do {
        quitInstalled(dest)
        if there != nil { try fm.trashItem(at: dest, resultingItemURL: nil) }
        try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        // A copy macOS runs from a read-only place (App Translocation) can't be moved, only copied.
        do { try fm.moveItem(at: here, to: dest) } catch { try fm.copyItem(at: here, to: dest) }
      } catch {
        let e = NSAlert()
        e.messageText = Copy.appMisplacedCantMove
        e.informativeText = Copy.appMisplacedCantMoveWhy(why: error.localizedDescription)
        e.runModal()
        return 1
      }
    }
    let open = Process()
    open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    open.arguments = [dest.path]
    try? open.run()
    open.waitUntilExit()
    return 0
  }

  // The installed copy quits before it is replaced, so nothing runs from the Trash.
  private static func quitInstalled(_ dest: URL) {
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "is.seams.taskbox")
      .filter { $0.bundleURL?.resolvingSymlinksInPath() == dest }
    for r in running { r.terminate() }
    let alive = { (r: NSRunningApplication) in kill(r.processIdentifier, 0) == 0 }
    for _ in 0..<20 where running.contains(where: alive) { Thread.sleep(forTimeInterval: 0.25) }
    for r in running where alive(r) { r.forceTerminate() }
  }
}
