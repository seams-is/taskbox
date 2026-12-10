// The menu: this Mac and each paired Mac with its word, its live work, what needs you, and the alarms.
// Every button sends one event to the engine; what changes comes back through the feed.
import AppKit
import SwiftUI

struct MenuContent: View {
  let feed: Feed
  @Environment(\.openWindow) private var openWindow
  @State private var note: String?
  @State private var noteIsSteps = false // the steps for a fix, not a refusal
  @State private var removing = false

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let skew = feed.skew {
        Text(skew).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
      if let s = feed.snapshot {
        content(s)
      } else if let p = feed.problem {
        problem(p)
      } else {
        Text("Connecting to taskbox…").foregroundStyle(.secondary)
      }
      if let note {
        Text(note).font(.caption).foregroundStyle(noteIsSteps ? Color.primary : Color.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
      if let s = feed.snapshot, s.install == "installed", let offers = s.offers {
        Divider()
        SettingsSection(offers: offers, caps: s.caps)
      }
      Divider()
      HStack {
        Button("Add a Mac…") { show("add") }
        if let s = feed.snapshot, s.install != "installed" { Button("Set up…") { show("setup") } }
        if let s = feed.snapshot, s.install == "installed" { Button("Update…") { update() } }
        Spacer()
        if let s = feed.snapshot, s.install == "installed" {
          Button("Remove…") { removing = true }
            .confirmationDialog("Remove taskbox from \(s.name)?", isPresented: $removing) {
              Button("Remove taskbox", role: .destructive) { remove(s.name) }
            } message: { Text("Its work stops being offered, its VMs are deleted, and paired Macs are told. Touch ID or the Mac's password confirms it.") }
        }
        Button("Quit") { Task { await Quitter.quit() } }
      }
    }
    .padding(14)
    .frame(width: 360)
    // The person looks: GitHub is read again now; what it says comes back through the feed.
    .onAppear { Task { _ = await Agent.ask(["op": "recheck"]) } }
  }

  @ViewBuilder private func content(_ s: Snapshot) -> some View {
    if let banner = s.view.banner { Label(banner, systemImage: "wifi.slash").foregroundStyle(.orange) }
    MacRow(name: s.name, here: true, headline: s.view.me, items: s.items ?? [], services: s.services ?? [], generation: s.generation, act: act, about: { about(s.name, on: nil) })
    ForEach(s.view.offered ?? []) { o in OfferedLine(row: o) }
    ForEach(s.view.peers) { p in
      MacRow(name: p.name, here: false, headline: p.headline, offers: p.offers, items: s.peerItems?[p.name] ?? [], services: s.peerServices?[p.name] ?? [], generation: s.generations?[p.name], act: act, about: { about(p.name, on: p.name) })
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
    let recent = (s.notices ?? []).filter { Date().timeIntervalSince1970 * 1000 - $0.at < 3_600_000 }.suffix(3)
    if !recent.isEmpty {
      Divider()
      ForEach(recent.reversed()) { n in
        Text("\(Date(timeIntervalSince1970: n.at / 1000).formatted(Date.FormatStyle().hour().minute()))  \(n.text)")
          .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  @ViewBuilder private func needs(_ n: NeedsYou, _ s: Snapshot) -> some View {
    let on = n.mac == s.name ? nil : n.mac
    VStack(alignment: .leading, spacing: 4) {
      Text(n.mac == s.name ? n.text : "\(n.mac): \(n.text)").fixedSize(horizontal: false, vertical: true)
      if let c = n.command { Text(Copy.approvalRuns(command: c)).font(.system(.caption, design: .monospaced)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
      HStack {
        if let item = n.item {
          Button("Approve") { act { await Approvals.answer(item, on: n.mac, yes: true) } }.buttonStyle(.borderedProminent)
          Button("Deny") { act { await Approvals.answer(item, on: n.mac, yes: false) } }
        } else if n.action == "Resume" {
          Button("Resume") { act { await Agent.send(["type": "resume", "generation": (on.flatMap { s.generations?[$0] } ?? s.generation) ?? 0], on: on) } }
        } else if n.action == Copy.appAcceptKey && on == nil {
          Button(Copy.appAcceptKey) { act { await Person.acceptKey() } }
        } else if n.action == Copy.appHandOverKey && on == nil {
          Button(Copy.appHandOverKey) { act { await Person.handOver() } }
        } else if n.action == "Pair again" {
          Button("Pair again") { show("add", n.mac) }
        } else if setupSteps.contains(n.action) || (n.action == "Set up" && on == nil) {
          Button("Open setup") { show("setup") }
        } else if n.action == "Update" && on == nil {
          Button("Update") { update() }
        } else if !n.action.isEmpty {
          Button(n.action) { steps(Open.fix(n.action == "Update" ? "Update on" : n.action, mac: n.mac, here: on == nil)) }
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

  private func steps(_ text: String?) {
    note = text
    noteIsSteps = text != nil
  }

  // taskbox update: Sparkle checks now, and installs a newer release at once (Updates.swift). The background
  // process restarts on it once no work runs.
  private func update() {
    note = "Looking for a newer release…"
    noteIsSteps = true
    Task { @MainActor in
      let r = await Agent.ask(["op": "update"])
      if !r.ok { note = r.why ?? Copy.appRefusedNoReason; noteIsSteps = false; return }
      note = "Looking for a newer release. A newer one installs by itself, and taskbox restarts on it once no work runs."
    }
  }

  // taskbox about for one Mac, here or paired, in its own window (Diagnose.swift).
  private func about(_ name: String, on: String?) {
    Diagnose.show(.about, name: name, on: on)
  }

  private func remove(_ me: String) {
    act { await Person.ask(["op": "command", "event": ["type": "remove"]], me: me, on: me, action: "remove", id: me) }
  }

  private func act(_ send: @escaping @MainActor () async -> Reply) {
    note = nil
    Task { @MainActor in
      let r = await send()
      if !r.ok { note = r.why ?? Copy.appRefusedNoReason; noteIsSteps = false }
    }
  }

  private func show(_ id: String, _ value: String? = nil) {
    if let value { openWindow(id: id, value: value) } else { openWindow(id: id) }
    NSApp.activate()
  }
}

let setupSteps: Set<String> = ["installer", "offers", "account", "checks", "tailscale", "agent", "pair"]

// What this Mac offers its paired Macs, as switches. Only this Mac changes its own (the engine refuses a peer).
// Each row: the title with its help wrapping under it, the switch at the right edge. A refusal shows under its
// switch, which goes back to what the engine holds.
struct SettingsSection: View {
  let offers: [String: Bool]
  var caps: [String: Int]? = nil // nil from a background process too old to say: no Host jobs at once then
  @State private var open: Bool
  @State private var asked: [String: Bool] = [:] // a switch moved, its answer not back yet
  @State private var refused: [String: String] = [:]
  static let rows: [(key: String, title: String, help: String)] = [
    ("vm", "VM jobs", "macOS and Linux jobs in fresh Tart VMs, deleted afterwards"),
    ("host", "Host jobs", "jobs and whole-Mac workspaces on this Mac itself, as this account"),
    ("github", "GitHub jobs", "GitHub Actions jobs, each in a fresh VM"),
    ("noSecrets", "No secrets", "never take work that holds secrets: for untrusted code, such as pull requests from forks"),
    ask,
    // The same words as run --private's (USAGE in src/shell/main.ts).
    ("private", "Private", "only the Mac that sent a job sees its steps, log and outputs; every Mac still sees that it runs, its size and who sent it. Not a sandbox: you could still look at its files here"),
  ]
  // The same words as the CLI's (ASK_HELP in src/shell/main.ts) and setup's.
  static let ask = (key: "ask", title: "Ask first", help: "a person here approves host and whole-Mac work from other Macs; without it, pairing is the consent")

  init(offers: [String: Bool], caps: [String: Int]? = nil, open: Bool = false) {
    self.offers = offers
    self.caps = caps
    _open = State(initialValue: open)
  }

  var body: some View {
    DisclosureGroup("Settings: what this Mac offers", isExpanded: $open) {
      ForEach(Self.rows, id: \.key) { row in
        VStack(alignment: .leading, spacing: 2) {
          HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
              Text(row.title)
              Text(row.help).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Toggle(row.title, isOn: Binding(get: { asked[row.key] ?? offers[row.key] ?? false }, set: { set(row.key, $0) }))
              .labelsHidden().toggleStyle(.switch).controlSize(.small).fixedSize()
          }
          if let why = refused[row.key] {
            Text(why).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          }
        }
      }
      // While this Mac offers host work: how many host jobs run at once (1 by default). More takes the person.
      if offers["host"] == true, let caps, let n = caps["host"] {
        VStack(alignment: .leading, spacing: 2) {
          HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
              Text(Copy.appHostJobs)
              Text(Copy.appHostJobsHelp).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Stepper("\(hostJobs ?? n)", value: Binding(get: { hostJobs ?? n }, set: { setHostJobs($0, caps: caps) }), in: 1...16)
              .controlSize(.small).fixedSize()
          }
          if let why = refused["hostJobs"] {
            Text(why).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          }
        }
      }
    }
  }

  @State private var hostJobs: Int? // moved, its answer not back yet

  private func setHostJobs(_ n: Int, caps: [String: Int]) {
    hostJobs = n
    refused["hostJobs"] = nil
    Task { @MainActor in
      let r = await Person.setOffers(offers, caps: caps.merging(["host": n]) { _, new in new })
      hostJobs = nil
      if !r.ok { refused["hostJobs"] = r.why ?? Copy.appRefusedNoReason }
    }
  }

  private func set(_ key: String, _ on: Bool) {
    var next = offers.merging(asked) { _, moved in moved }
    next[key] = on
    asked[key] = on
    refused[key] = nil
    Task { @MainActor in
      // A change that lowers safety (an offer on, a safety setting off) asks for Touch ID or the password.
      let r = await Person.setOffers(next)
      asked[key] = nil
      if !r.ok { refused[key] = r.why ?? Copy.appRefusedNoReason }
    }
  }
}

struct MacRow: View {
  let name: String
  let here: Bool
  let headline: Headline?
  var offers: String? = nil // another Mac's offers, read-only: only that Mac changes them
  let items: [ItemRow]
  let services: [ServiceRow]
  let generation: Int?
  let act: (@escaping @MainActor () async -> Reply) -> Void
  let about: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        Circle().fill(headline?.color ?? .gray).frame(width: 8, height: 8)
        Text(name).font(.headline)
        if here { Text("this Mac").font(.caption).foregroundStyle(.secondary) }
        Spacer()
        control
        RowActions(name: name, here: here, headline: headline, items: items, services: services, act: act, about: about)
      }
      TimelineView(.periodic(from: .now, by: 5)) { t in
        Text(headline?.line(t.date) ?? "not paired").font(.callout).foregroundStyle(headline?.grey == true ? .secondary : .primary)
      }
      if let offers { Text(offers).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      ForEach(items.filter(\.live)) { i in
        // A waiting item says what it waits for; a starting one, what it is doing (its image's download).
        let why = i.state == "waiting" || i.state == "starting" ? i.reason.map { ": \($0)" } ?? "" : ""
        Text("\(i.private == true ? "Private " : "")\(i.shape == "workspace" ? (i.private == true ? "workspace" : "Workspace") : (i.private == true ? "job" : "Job")) \(i.id): \(i.kind), \(i.state)\(i.from == name ? "" : ", from \(i.from)")\(why)\(i.progress)")
          .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        // A thin bar when the job says how far it is.
        if i.state == "running", let p = i.percent { ProgressView(value: Double(min(max(p, 0), 100)), total: 100).controlSize(.mini) }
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

// A Mac row's other actions, in one small menu: About this Mac, Log, Make a report, Pause now (when something runs) and, for a
// paired Mac, Unpair. The last two ask first, naming what they end; neither needs a person's yes (docs/engine.md rule 1).
struct RowActions: View {
  let name: String
  let here: Bool
  let headline: Headline?
  let items: [ItemRow]
  let services: [ServiceRow]
  let act: (@escaping @MainActor () async -> Reply) -> Void
  let about: () -> Void
  @State private var asking: Ask?

  enum Ask: Identifiable { case pauseNow, unpair; var id: Self { self } }

  // What Pause now cancels (A2/A3: starting and running items, open services); waiting work stays queued.
  private var running: [String] {
    items.filter { $0.state == "starting" || $0.state == "running" }.map { "\($0.shape == "workspace" ? "workspace" : "job") \($0.id)\($0.from == name ? "" : " from \($0.from)")" }
      + services.filter(\.open).map { "service \($0.id)" }
  }

  // As taskbox unpair: a Mac whose key changed can't be told, so it is forgotten here instead.
  private func unpair() async -> Reply {
    let r = await Agent.send(["type": "unpair", "peer": name])
    if r.ok { return r }
    let f = await Agent.send(["type": "forget", "peer": name])
    return f.ok ? f : r
  }

  var body: some View {
    let live = headline.map { $0.grey != true } ?? false
    Menu {
      Button("About this Mac") { about() }
      Button("Log") { Diagnose.show(.log, name: name, on: here ? nil : name) }
      Button("Make a report") { Diagnose.show(.report, name: name, on: here ? nil : name) }
      if live && !running.isEmpty { Button("Pause now…") { asking = .pauseNow } }
      if !here { Button("Unpair…") { asking = .unpair } }
    } label: { Image(systemName: "ellipsis.circle") }
      .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
      .confirmationDialog(asking == .unpair ? "Unpair \(name)?" : "Pause \(name) now?", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }), presenting: asking) { a in
        switch a {
        case .pauseNow: Button("Pause now", role: .destructive) { act { await Agent.send(["type": "pause-now"], on: here ? nil : name) } }
        case .unpair: Button("Unpair", role: .destructive) { act { await unpair() } }
        }
      } message: { a in
        switch a {
        case .pauseNow: Text("This cancels \(running.joined(separator: ", ")). Work waiting stays queued; Resume starts it again.")
        // The same words as taskbox unpair (unpairEnds in src/engine/view.ts).
        case .unpair: Text("Neither Mac can run work on the other or pause it any more, and \(name) forgets this Mac when it next reaches it. Work already running between them carries on to its end: cancel it first to stop it.")
        }
      }
  }
}

// A service this Mac offers, in its state: "GitHub jobs: Waiting for setup, GitHub isn't connected yet".
// What needs a person is also under Needs you, with its button.
struct OfferedLine: View {
  let row: OfferedRow
  private static let hhmm = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()

  var body: some View {
    let at = row.checked.map { "checked " + OfferedLine.hhmm.string(from: Date(timeIntervalSince1970: $0 / 1000)) } ?? "" // as the CLI says it
    let text = [row.word ?? row.state, row.detail, at].filter { !$0.isEmpty }.joined(separator: ", ")
    Text("\(row.name ?? row.type): \(text)").font(.caption)
      .foregroundStyle(row.state == "active" ? Color.secondary : row.state == "error" ? Color.red : Color.orange)
      .fixedSize(horizontal: false, vertical: true)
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
      if let u = service.url, let url = URL(string: u), url.scheme == "https" {
        Link(u, destination: url).font(.caption)
      } else {
        Text(service.reason.map { "Starting: \($0)" } ?? "Starting: the URL shows once it answers from outside").font(.caption).foregroundStyle(.secondary)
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
    case "Offline", "Waiting for login", "Stopped": return .gray
    default: return .purple
    }
  }
}
