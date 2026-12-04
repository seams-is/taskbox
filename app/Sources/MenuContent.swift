// The menu: this Mac and each paired Mac with its word, its live work, what needs you, and the alarms.
// Every button sends one event to the engine; what changes comes back through the feed.
import AppKit
import SwiftUI

struct MenuContent: View {
  let feed: Feed
  @Environment(\.openWindow) private var openWindow
  @State private var note: String?
  @State private var removing = false

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let s = feed.snapshot {
        content(s)
      } else if let p = feed.problem {
        problem(p)
      } else {
        Text("Connecting to taskbox…").foregroundStyle(.secondary)
      }
      if let note {
        Text(note).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
      }
      Divider()
      HStack {
        Button("Add a Mac…") { show("add") }
        if let s = feed.snapshot, s.install != "installed" { Button("Set up…") { show("setup") } }
        Spacer()
        if let s = feed.snapshot, s.install == "installed" {
          Button("Remove…") { removing = true }
            .confirmationDialog("Remove taskbox from \(s.name)?", isPresented: $removing) {
              Button("Remove taskbox", role: .destructive) { remove(s.name) }
            } message: { Text("Its work stops being offered, its VMs are deleted, and paired Macs are told. Touch ID confirms it.") }
        }
        Button("Quit") { NSApp.terminate(nil) }
      }
    }
    .padding(14)
    .frame(width: 360)
  }

  @ViewBuilder private func content(_ s: Snapshot) -> some View {
    if let banner = s.view.banner { Label(banner, systemImage: "wifi.slash").foregroundStyle(.orange) }
    MacRow(name: s.name, here: true, headline: s.view.me, items: s.items ?? [], services: s.services ?? [], generation: s.generation, act: act)
    ForEach(s.view.peers) { p in
      MacRow(name: p.name, here: false, headline: p.headline, items: s.peerItems?[p.name] ?? [], services: s.peerServices?[p.name] ?? [], generation: s.generations?[p.name], act: act)
    }
    if !s.view.needsYou.isEmpty {
      Divider()
      Text("Needs you").font(.headline)
      ForEach(s.view.needsYou) { n in needs(n, s) }
    }
    ForEach(s.pairing ?? []) { p in PairingRow(pairing: p, me: s.name, act: act) }
    if !s.view.alarms.isEmpty {
      Divider()
      ForEach(s.view.alarms) { a in
        Label(a.text, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.callout)
      }
    }
  }

  @ViewBuilder private func needs(_ n: NeedsYou, _ s: Snapshot) -> some View {
    let on = n.mac == s.name ? nil : n.mac
    VStack(alignment: .leading, spacing: 4) {
      Text(n.mac == s.name ? n.text : "\(n.mac): \(n.text)").fixedSize(horizontal: false, vertical: true)
      HStack {
        if let item = n.item {
          Button("Approve") { approve(item, on: on, me: s.name, yes: true) }.buttonStyle(.borderedProminent)
          Button("Deny") { approve(item, on: on, me: s.name, yes: false) }
        } else if n.action == "Resume" {
          Button("Resume") { act { await Agent.send(["type": "resume", "generation": (on.flatMap { s.generations?[$0] } ?? s.generation) ?? 0], on: on) } }
        } else if n.action == "Pair again" {
          Button("Pair again") { show("add", n.mac) }
        } else if setupSteps.contains(n.action) {
          Button("Open setup") { show("setup") }
        } else if !n.action.isEmpty {
          Button(n.action) { if !Open.fix(n.action) { note = "Do this on \(n.mac): \(n.action)." } }
        }
      }
    }
  }

  @ViewBuilder private func problem(_ p: Feed.Problem) -> some View {
    Text(p.text).fixedSize(horizontal: false, vertical: true)
    switch p.action {
    case .openLoginItems: Button("Open Login Items") { Open.loginItems() }
    case .showLog: Button("Show the log") { Open.log() }
    case nil: EmptyView()
    }
  }

  // Touch ID here signs the yes or no for this item on that box, which checks it against this Mac's pinned key.
  private func approve(_ item: String, on mac: String?, me: String, yes: Bool) {
    let action = yes ? "approve" : "deny"
    var req: [String: Any] = ["op": "command", "event": ["type": action, "id": item]]
    if let mac { req["on"] = mac }
    act { await Person.ask(req, me: me, on: mac ?? me, action: action, id: item) }
  }

  private func remove(_ me: String) {
    act { await Person.ask(["op": "command", "event": ["type": "remove"]], me: me, on: me, action: "remove", id: me) }
  }

  private func act(_ send: @escaping @MainActor () async -> Reply) {
    note = nil
    Task { @MainActor in
      let r = await send()
      if !r.ok { note = r.why ?? "taskbox refused, without a reason: a bug to report" }
    }
  }

  private func show(_ id: String, _ value: String? = nil) {
    if let value { openWindow(id: id, value: value) } else { openWindow(id: id) }
    NSApp.activate()
  }
}

let setupSteps: Set<String> = ["installer", "offers", "account", "checks", "tailscale", "tools", "agent", "github", "permissions", "pair"]

struct MacRow: View {
  let name: String
  let here: Bool
  let headline: Headline?
  let items: [ItemRow]
  let services: [ServiceRow]
  let generation: Int?
  let act: (@escaping @MainActor () async -> Reply) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        Circle().fill(headline?.color ?? .gray).frame(width: 8, height: 8)
        Text(name).font(.headline)
        if here { Text("this Mac").font(.caption).foregroundStyle(.secondary) }
        Spacer()
        control
      }
      TimelineView(.periodic(from: .now, by: 5)) { t in
        Text(headline?.line(t.date) ?? "not paired").font(.callout).foregroundStyle(headline?.grey == true ? .secondary : .primary)
      }
      ForEach(items.filter(\.live)) { i in
        Text("\(i.shape == "workspace" ? "Workspace" : "Job") \(i.id): \(i.kind), \(i.state)\(i.from == name ? "" : ", from \(i.from)")")
          .font(.caption).foregroundStyle(.secondary)
      }
      ForEach(services.filter(\.open)) { sv in ServiceLine(service: sv, on: here ? nil : name, act: act) }
    }
  }

  @ViewBuilder private var control: some View {
    let on = here ? nil : name
    if let h = headline, h.grey != true {
      if h.word == "Paused", let g = generation {
        Button("Resume") { act { await Agent.send(["type": "resume", "generation": g], on: on) } }.controlSize(.small)
      } else if ["Ready", "Running", "Needs you"].contains(h.word) {
        Button("Pause") { act { await Agent.send(["type": "pause"], on: on) } }.controlSize(.small)
      }
    }
  }
}

// A service: its URL (click to open), the time it has left, and Close and Extend (one hour more).
struct ServiceLine: View {
  let service: ServiceRow
  let on: String?
  let act: (@escaping @MainActor () async -> Reply) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text("Service \(service.id)").font(.caption)
        TimelineView(.periodic(from: .now, by: 30)) { t in
          Text(left(t.date)).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        Button("Extend") { act { await Agent.send(["type": "extend", "id": service.id, "forMs": 3_600_000], on: on) } }.controlSize(.small)
          .help("Keep it open one hour longer")
        Button("Close") { act { await Agent.send(["type": "close", "id": service.id], on: on) } }.controlSize(.small)
      }
      if let u = service.url, let url = URL(string: u) {
        Link(u, destination: url).font(.caption)
      } else {
        Text("Starting: the URL shows once it answers from outside").font(.caption).foregroundStyle(.secondary)
      }
    }
  }

  private func left(_ now: Date) -> String {
    guard let until = service.until else { return "" }
    let mins = Int(((until / 1000) - now.timeIntervalSince1970) / 60)
    if mins < 1 { return "closing" }
    return mins < 60 ? "\(mins) min left" : "\(mins / 60) h \(mins % 60) min left"
  }
}

struct PairingRow: View {
  let pairing: PairingCode
  let me: String
  let act: (@escaping @MainActor () async -> Reply) -> Void
  @State private var theirs = ""

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text("Pairing with \(pairing.peer). This Mac's code: \(pairing.code)").font(.callout)
      HStack {
        TextField("The code \(pairing.peer) shows", text: $theirs).textFieldStyle(.roundedBorder)
        Button("Confirm") {
          let code = theirs.filter(\.isNumber)
          act { await Person.ask(["op": "confirm", "peer": pairing.peer, "code": code], me: me, on: me, action: "confirm-code", id: pairing.peer) }
        }.disabled(theirs.filter(\.isNumber).count != 6)
      }
    }
  }
}

extension Headline {
  func line(_ now: Date) -> String {
    let clock = Date.FormatStyle().hour().minute()
    var tail = detail.isEmpty ? [] : [detail]
    if let since { tail.append("since \(Date(timeIntervalSince1970: since / 1000).formatted(clock))") }
    if grey == true, let asOf { tail.append("as of \(max(0, Int(now.timeIntervalSince1970 - asOf / 1000))) s ago") }
    return tail.isEmpty ? word : "\(word): \(tail.joined(separator: ", "))"
  }

  var color: Color {
    if grey == true { return .gray }
    switch word {
    case "Ready": return .green
    case "Running": return .blue
    case "Needs you": return .orange
    case "Paused": return .yellow
    case "Offline", "Waiting for login": return .gray
    default: return .purple
    }
  }
}
