// About, Log and Report for one Mac, here or paired, each in its own window from the row's ⋯ menu: the same
// requests and the same text as workshop about, workshop log [--since] --follow and workshop report (src/shell/diagnose.ts).
import AppKit
import SwiftUI

enum Diagnosis: String {
  case about, log, report
  func title(_ mac: String) -> String {
    switch self {
    case .about: Copy.appDiagnoseAbout(mac: mac)
    case .log: Copy.appDiagnoseLog(mac: mac)
    case .report: Copy.appDiagnoseReport(mac: mac)
    }
  }
}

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
    w.title = kind.title(name)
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
    guard let data = try? JSONSerialization.data(withJSONObject: request) else { return Answer(why: Copy.appAgentCantWrite) }
    return await Task.detached {
      var got: Answer?
      do {
        try Agent.exchange(data, timeout: 60) { l in
          got = (try? JSONDecoder().decode(Answer.self, from: l)) ?? Answer(why: Copy.appAgentCantRead)
          return false
        }
      } catch let e as Agent.Failure {
        return Answer(why: Copy.appAgentNotAnswering(why: e.why, path: Agent.logPath))
      } catch {
        return Answer(why: error.localizedDescription)
      }
      return got ?? Answer(why: Copy.socketCutOff)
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
          Picker(Copy.appDiagnoseShow, selection: $since) {
            Text(Copy.appDiagnoseLastLines).tag(0)
            Text(Copy.appDiagnoseLastHour).tag(3600)
            Text(Copy.appDiagnoseLastDay).tag(86400)
          }.fixedSize()
          Text(Copy.appDiagnoseFollows).font(.caption).foregroundStyle(.secondary)
        }
        if kind == .report, let path {
          Text(Copy.appDiagnoseSaved(path: path))
            .font(.caption).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
        Spacer()
        if kind == .report, let path {
          Button(Copy.appDiagnoseShowInFinder) { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
        }
        Button(Copy.appDiagnoseCopy) {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(text, forType: .string)
        }.disabled(text.isEmpty)
        if kind != .log { Button(kind == .report ? Copy.appDiagnoseAgain : Copy.appDiagnoseRefresh) { round += 1 } }
      }
      if let problem { Text(problem).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled) }
      ScrollViewReader { proxy in
        ScrollView([.vertical, .horizontal]) {
          Text(text.isEmpty && problem == nil ? Copy.appDiagnoseReading(mac: name) : text)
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
      req["by"] = Copy.appDiagnoseBy(version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
      let r = await Diagnose.ask(req)
      if r.ok { text = r.text ?? ""; path = r.path } else { problem = r.why }
    case .log:
      var req = request("log")
      if since > 0 { req["sinceMs"] = since * 1000 }
      let r = await Diagnose.ask(req)
      guard r.ok else { problem = r.why; return }
      let empty = since > 0 ? Copy.appDiagnoseNoneSince : Copy.cliLogEmpty
      text = (r.cut == true ? Copy.cliLogCut(path: Report.log, on: on.map { " on \($0)" } ?? "") + "\n" : "") + (r.tail?.isEmpty == false ? r.tail! : empty)
      var end = r.end
      // Follow, as workshop log --follow does, while the window is open.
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
