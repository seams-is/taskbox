// Taskbox.app: a menu-bar app over the background process. It draws what the engine shows and sends the
// events a person makes; the engine (Contents/Helpers/taskbox, also the CLI) owns every state.
import AppKit
import SwiftUI

@main
struct TaskboxApp: App {
  @State private var feed = Feed.shared

  init() {
    // The engine's Remove opens a new instance with --remove: it removes the rest (Remove.swift), then quits.
    if CommandLine.arguments.contains("--remove") {
      NSApplication.shared.setActivationPolicy(.accessory)
      exit(Remove.run())
    }
    Feed.shared.start()
    DispatchQueue.main.async { MovedNote.showOnce() }
  }

  var body: some Scene {
    MenuBarExtra {
      MenuContent(feed: feed)
    } label: {
      MenuIcon(feed: feed)
    }
    .menuBarExtraStyle(.window)
    Window("Set up taskbox", id: "setup") { SetupView(feed: feed) }
      .windowResizability(.contentSize)
    WindowGroup("Add a Mac", id: "add", for: String.self) { $host in AddMacView(feed: feed, host: host ?? "") }
      .windowResizability(.contentSize)
  }
}

struct MenuIcon: View {
  let feed: Feed
  @Environment(\.openWindow) private var openWindow
  @State private var offeredSetup = false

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
      // A Mac that isn't set up opens setup once, at launch.
      .onChange(of: feed.snapshot?.install) { _, install in
        guard let install, !offeredSetup else { return }
        offeredSetup = true
        if install != "installed" {
          openWindow(id: "setup")
          NSApp.activate()
        }
      }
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
