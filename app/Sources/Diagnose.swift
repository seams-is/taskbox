// About, Log and Report for one Mac, here or paired, each in its own window from the row's ⋯ menu: the same
// requests and the same text as taskbox about, taskbox log [--since] --follow and taskbox report (src/shell/diagnose.ts).
import AppKit
import SwiftUI

enum Diagnosis: String { case about = "About", log = "Log", report = "Report" }

@MainActor
enum Diagnose {
  private static var windows: [String: NSWindow] = [:]

  // One window per Mac and panel: shown again if it's open, else made.
  static func show(_ kind: Diagnosis, name: String, on: String?) {
    let key = "\(kind.rawValue) \(name)"
    if let w = windows[key], w.isVisible {
      w.makeKeyAndOrderFront(nil)
      NSApp.activate()
      return
    }
    let w = NSWindow(contentViewController: NSHostingController(rootView: DiagnoseView(kind: kind, name: name, on: on)))
    w.title = "\(kind.rawValue): \(name)"
    w.styleMask.insert(.resizable)
    w.setContentSize(NSSize(width: 720, height: 480))
    w.isReleasedWhenClosed = false
    windows[key] = w
    // Closed, its view goes, and with it a log's follow.
    NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: w, queue: .main) { _ in
      MainActor.assumeIsolated {
        windows[key]?.contentViewController = nil
        windows[key] = nil
      }
    }
    w.center()
    w.makeKeyAndOrderFront(nil)
    NSApp.activate()
  }

  // The answers these panels read; any field may be missing.
  struct Answer: Decodable {
    var ok = false
    var why: String?
    var lines: [String]? // about
    var tail: String? // log
    var end: Int?
    var cut: Bool?
    var path: String? // report
    var text: String?
    init(why: String) { self.why = why }
  }

  static func ask(_ request: [String: Any]) async -> Answer {
    guard let data = try? JSONSerialization.data(withJSONObject: request) else { return Answer(why: "bug: a request the app couldn't write") }
    return await Task.detached {
      var got: Answer?
      do {
        try Agent.exchange(data, timeout: 60) { l in
          got = (try? JSONDecoder().decode(Answer.self, from: l)) ?? Answer(why: "bug: an answer the app couldn't read")
          return false
        }
      } catch let e as Agent.Failure {
        return Answer(why: "taskbox isn't answering on this Mac (\(e.why)). Its log is \(Agent.logPath).")
      } catch {
        return Answer(why: error.localizedDescription)
      }
      return got ?? Answer(why: "taskbox closed the connection without answering")
    }.value
  }
}

struct DiagnoseView: View {
  let kind: Diagnosis
  let name: String
  let on: String?
  @State private var text = ""
  @State private var problem: String?
  @State private var path: String?
  @State private var since = 0 // seconds; 0: the last 100 lines
  @State private var round = 0 // Refresh and Make another start the read again

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        if kind == .log {
          Picker("Show", selection: $since) {
            Text("Last 100 lines").tag(0)
            Text("Last hour").tag(3600)
            Text("Last day").tag(86400)
          }.fixedSize()
          Text("New lines appear as they come.").font(.caption).foregroundStyle(.secondary)
        }
        if kind == .report, let path {
          Text("Saved to \(path). Keys and tokens are cut out; it went nowhere. Read it, then attach it to your bug report.")
            .font(.caption).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
        Spacer()
        if kind == .report, let path {
          Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
        }
        Button("Copy") {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(text, forType: .string)
        }.disabled(text.isEmpty)
        if kind != .log { Button(kind == .report ? "Make another" : "Refresh") { round += 1 } }
      }
      if let problem { Text(problem).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled) }
      ScrollViewReader { proxy in
        ScrollView([.vertical, .horizontal]) {
          Text(text.isEmpty && problem == nil ? "Reading \(name)…" : text)
            .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading).padding(4)
          Color.clear.frame(height: 1).id("end")
        }
        .onChange(of: text) { if kind == .log { proxy.scrollTo("end") } }
      }
    }
    .padding(12)
    .frame(minWidth: 520, minHeight: 320)
    .task(id: "\(since) \(round)") { await read() }
  }

  private func request(_ op: String) -> [String: Any] {
    var r: [String: Any] = ["op": op]
    if let on { r["on"] = on }
    return r
  }

  private func read() async {
    text = ""
    problem = nil
    switch kind {
    case .about:
      let r = await Diagnose.ask(request("about"))
      if r.ok { text = (r.lines ?? []).joined(separator: "\n") } else { problem = r.why }
    case .report:
      var req = request("report")
      req["by"] = "Taskbox.app \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")"
      let r = await Diagnose.ask(req)
      if r.ok { text = r.text ?? ""; path = r.path } else { problem = r.why }
    case .log:
      var req = request("log")
      if since > 0 { req["sinceMs"] = since * 1000 }
      let r = await Diagnose.ask(req)
      guard r.ok else { problem = r.why; return }
      let empty = since > 0 ? "Nothing in taskbox's log in that time yet." : "taskbox's log is empty."
      text = (r.cut == true ? "(earlier lines left out: taskbox sends at most 64 KB of its log. All of it is \(Report.log)\(on.map { " on \($0)" } ?? "").)\n" : "") + (r.tail?.isEmpty == false ? r.tail! : empty)
      var end = r.end
      // Follow, as taskbox log --follow does, while the window is open.
      while !Task.isCancelled, let at = end {
        try? await Task.sleep(for: .seconds(2))
        if Task.isCancelled { return }
        var next = request("log")
        next["offset"] = at
        let n = await Diagnose.ask(next)
        guard n.ok else { problem = n.why; return }
        if let t = n.tail, !t.isEmpty {
          if text == empty { text = "" }
          text += (text.isEmpty ? "" : "\n") + t.trimmingCharacters(in: .newlines)
          if text.utf8.count > 1_000_000 { text = String(text.suffix(500_000)) } // a long follow keeps its newest part
        }
        end = n.end
        problem = nil
      }
    }
  }
}
