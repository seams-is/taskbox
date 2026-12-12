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
  @State private var data: [TartData] = [] // taskbox's VMs and images, for Remove's choice (remove-plan)

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let skew = feed.skew {
        Text(skew).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        if feed.snapshot?.view.needsYou.contains(where: { $0.item != nil }) == true {
          Text(Copy.appSkewApprovalsWait).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
      }
      if let s = feed.snapshot {
        content(s)
      } else if let p = feed.problem {
        problem(p)
      } else {
        Text(Copy.appMenuConnecting).foregroundStyle(.secondary)
      }
      if let note {
        Text(note).font(.caption).foregroundStyle(noteIsSteps ? Color.primary : Color.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
      if let s = feed.snapshot, let rows = s.view.storage, !rows.isEmpty {
        Divider()
        StorageSection(me: s.name, rows: rows)
      }
      if let s = feed.snapshot, s.install == "installed", let offers = s.offers {
        Divider()
        SettingsSection(offers: offers, caps: s.caps)
      }
      Divider()
      HStack {
        Button(Copy.appAddMac) { show("add") }
        if let s = feed.snapshot, s.install != "installed" { Button(Copy.appMenuSetUp) { show("setup") } }
        CheckForUpdates()
        Spacer()
        if let s = feed.snapshot, s.install == "installed" {
          Button(Copy.appMenuRemove) { askRemove() }
            .confirmationDialog(Copy.appMenuRemoveAsk(mac: s.name), isPresented: $removing) {
              // With nothing of taskbox's in ~/.tart there is no data to keep: one choice, as before.
              if data.isEmpty {
                Button(Copy.appMenuRemoveConfirm, role: .destructive) { remove(s.name, everything: false) }
              } else {
                let size = TartData.text(TartData.total(data))
                Button(Copy.appMenuRemoveKeep(size: size), role: .destructive) { remove(s.name, everything: false) }
                Button(Copy.appMenuRemoveEverything(size: size), role: .destructive) { remove(s.name, everything: true) }
              }
            } message: { Text(data.isEmpty ? Copy.appMenuRemoveSays : Copy.appMenuRemoveDataSays(size: TartData.text(TartData.total(data)))) }
        }
        Button(Copy.appQuit) { Task { await Quitter.quit() } }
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
      MacRow(name: p.name, here: false, headline: p.headline, offers: p.offers, skew: p.skew, items: s.peerItems?[p.name] ?? [], services: s.peerServices?[p.name] ?? [], generation: s.generations?[p.name], act: act, about: { about(p.name, on: p.name) })
    }
    if !s.view.needsYou.isEmpty {
      Divider()
      Text(Copy.appMenuNeedsYou).font(.headline)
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
      // Selectable: a notice may hold a command to copy (src/engine/view.ts adminOld).
      Text(n.mac == s.name ? n.text : "\(n.mac): \(n.text)").textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      if let c = n.command { Text(Copy.approvalRuns(command: c)).font(.system(.caption, design: .monospaced)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
      HStack {
        if let item = n.item {
          // While the background process is another version than this app, it can't check this app's yes: the buttons wait.
          Button(Copy.appApprove) { act { await Approvals.answer(item, on: n.mac, yes: true) } }.buttonStyle(.borderedProminent).disabled(feed.skew != nil)
          Button(Copy.appDeny) { act { await Approvals.answer(item, on: n.mac, yes: false) } }.disabled(feed.skew != nil)
        } else if n.action == "Resume" {
          Button(Copy.appMenuResume) { act { await Agent.send(["type": "resume", "generation": (on.flatMap { s.generations?[$0] } ?? s.generation) ?? 0], on: on) } }
        } else if n.action == Copy.appAcceptKey && on == nil {
          Button(Copy.appAcceptKey) { act { await Person.acceptKey() } }
        } else if n.action == Copy.appHandOverKey && on == nil {
          Button(Copy.appHandOverKey) { act { await Person.handOver() } }
        } else if n.action == "Pair again" {
          Button(Copy.appMenuPairAgain) { show("add", n.mac) }
        } else if setupSteps.contains(n.action) || (n.action == "Set up" && on == nil) {
          Button(Copy.appMenuOpenSetup) { show("setup") }
        } else if n.action == "Update" && on == nil {
          CheckForUpdates()
        } else if GithubConnect.actions.contains(n.action) && on == nil {
          GithubConnect(action: n.action, org: s.github?.org ?? "", act: act)
        } else if !n.action.isEmpty {
          Button(n.action) { steps(Open.fix(n.action == "Update" ? Open.updateThere : n.action, mac: n.mac, here: on == nil)) }
        }
      }
    }
  }

  @ViewBuilder private func problem(_ p: Feed.Problem) -> some View {
    Text(p.text).fixedSize(horizontal: false, vertical: true)
    switch p.action {
    case .openLoginItems: Button(Copy.appMenuOpenLoginItems) { Open.loginItems() }
    case .showLog: Button(Copy.appMenuShowLog) { Open.log() }
    case nil: EmptyView()
    }
  }

  private func steps(_ text: String?) {
    note = text
    noteIsSteps = text != nil
  }

  // taskbox about for one Mac, here or paired, in its own window (Diagnose.swift).
  private func about(_ name: String, on: String?) {
    Diagnose.show(.about, name: name, on: on)
  }

  // What Remove everything would delete, read before the choice is shown; if it can't be read, the one choice.
  private func askRemove() {
    Task { @MainActor in
      let r = await Agent.ask(["op": "remove-plan"])
      data = r.ok ? r.ours ?? [] : []
      removing = true
    }
  }

  // Remove everything's yes names the data it deletes (src/shell/person.ts proofId), so the sheet says it and its size.
  private func remove(_ me: String, everything: Bool) {
    let event: [String: Any] = everything ? ["type": "remove", "everything": true] : ["type": "remove"]
    let reason = everything ? Copy.appSheetRemoveEverything(mac: me, size: TartData.text(TartData.total(data))) : nil
    act {
      let r = await Person.ask(["op": "command", "event": event], me: me, on: me, action: "remove", id: everything ? "\(me);everything" : me, reason: reason)
      // The person's yes was just given: the approval key goes now, so Remove's last part asks no second time.
      if r.ok { PersonKey.store.forget() }
      return r
    }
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

// Check for Updates…: Sparkle's own check, which shows what it finds (UpdateChoice.swift). Dimmed while Sparkle
// can't check (a check or download is running) and in a dev build, which has no updater.
struct CheckForUpdates: View {
  var choice = UpdateChoice.shared

  var body: some View {
    Button(Copy.appMenuUpdate) { choice.check() }.disabled(!choice.canCheck)
  }
}

// Install updates automatically: Sparkle's switch, kept by Sparkle (UpdateChoice.swift). Not shown in a dev build.
struct AutoInstallRow: View {
  var choice = UpdateChoice.shared

  var body: some View {
    if choice.attached {
      HStack(alignment: .top, spacing: 8) {
        VStack(alignment: .leading, spacing: 1) {
          Text(Copy.appSettingsUpdates)
          Text(Copy.appSettingsUpdatesHelp).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Toggle(Copy.appSettingsUpdates, isOn: Binding(get: { choice.autoInstall }, set: { choice.setAutoInstall($0) }))
          .labelsHidden().toggleStyle(.switch).controlSize(.small).fixedSize()
      }
    }
  }
}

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
    ("vm", Copy.appSettingsVm, Copy.appSettingsVmHelp),
    ("host", Copy.appSettingsHost, Copy.appSettingsHostHelp),
    ("github", Copy.settingGithub, Copy.appSettingsGithubHelp),
    ("noSecrets", Copy.settingNoSecrets, Copy.appSettingsNoSecretsHelp),
    ask,
    ("private", Copy.settingPrivate, Copy.appSettingsPrivateHelp),
    ("storage", Copy.settingStorage, Copy.appSettingsStorageHelp),
  ]
  // The same words as the CLI's (cli.ask-help) and setup's.
  static let ask = (key: "ask", title: Copy.settingAsk, help: Copy.cliAskHelp)

  init(offers: [String: Bool], caps: [String: Int]? = nil, open: Bool = false) {
    self.offers = offers
    self.caps = caps
    _open = State(initialValue: open)
  }

  var body: some View {
    DisclosureGroup(Copy.appSettingsTitle, isExpanded: $open) {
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
      AutoInstallRow()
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

// Storage (docs/storage.md), as taskbox storage shows it: each Mac's buckets, and for this Mac's own a wind-down's
// date, with Keep open, Close now (Touch ID) and, once closed, Delete kept data (Touch ID).
struct StorageSection: View {
  let me: String
  let rows: [StorageRow]
  @State private var refused: String?

  private static func size(_ n: Double?) -> String {
    guard let n else { return "-" }
    return ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .decimal)
  }
  private static func date(_ at: Double?) -> String {
    guard let at else { return "" }
    return String(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: at / 1000)).prefix(10))
  }

  var body: some View {
    DisclosureGroup(Copy.settingStorage) {
      ForEach(rows) { r in
        VStack(alignment: .leading, spacing: 2) {
          Text(r.state == "winding-down" ? Copy.cliStorageWindingDown(mac: r.mac, date: Self.date(r.until))
               : r.state == "off-kept" ? Copy.cliStorageKept(mac: r.mac, date: Self.date(r.until))
               : Copy.cliStorageState(mac: r.mac, state: r.state)).font(.subheadline)
          if r.up == false, let why = r.why { Text(why).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
          ForEach(r.buckets) { b in
            HStack {
              Text(b.name)
              Text(b.owner).foregroundStyle(.secondary)
              Spacer()
              Text("\(Self.size(b.live)) \(Copy.cliBucketHistory(size: Self.size(b.history), days: String(b.historyDays)))").font(.caption).foregroundStyle(.secondary)
            }.font(.caption)
          }
          if r.mac == me {
            HStack {
              if r.state == "winding-down" { Button(Copy.appStorageKeepOpen) { act(["type": "storage-cancel"]) } }
              if r.state == "on" || r.state == "winding-down" { Button(Copy.appStorageCloseNow) { act(["type": "storage-close", "now": true, "keep": true], person: ("storage-close", Person.storageCloseId(me, now: true, keep: true), Copy.appPersonStorageClose(mac: me))) } }
              if r.state == "off-kept" { Button(Copy.appStorageDelete) { act(["type": "storage-delete"], person: ("storage-delete", me, Copy.appPersonStorageDelete(mac: me))) } }
            }.controlSize(.small)
          }
        }
      }
      if let refused { Text(refused).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true).textSelection(.enabled) }
    }
  }

  // A storage command here, with the person's yes (Touch ID or the password) when it needs one.
  private func act(_ event: [String: Any], person: (action: String, id: String, reason: String)? = nil) {
    refused = nil
    Task { @MainActor in
      let r: Reply
      if let person {
        r = await Person.ask(["op": "command", "event": event], me: me, on: me, action: person.action, id: person.id, reason: person.reason)
      } else {
        r = await Agent.send(event)
      }
      if !r.ok { refused = r.why ?? Copy.appRefusedNoReason }
    }
  }
}

struct MacRow: View {
  let name: String
  let here: Bool
  let headline: Headline?
  var offers: String? = nil // another Mac's offers, read-only: only that Mac changes them
  var skew: String? = nil // another Mac's version, when it isn't this one's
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
        if here { Text(Copy.cliThisMac).font(.caption).foregroundStyle(.secondary) }
        Spacer()
        control
        RowActions(name: name, here: here, headline: headline, items: items, services: services, act: act, about: about)
      }
      TimelineView(.periodic(from: .now, by: 5)) { t in
        Text(headline?.line(t.date) ?? Copy.cliStatusNotPaired).font(.callout).foregroundStyle(headline?.grey == true ? .secondary : .primary)
      }
      if let offers { Text(offers).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      if let skew { Text(skew).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      ForEach(items.filter(\.live)) { i in
        // A waiting item says what it waits for; a starting one, what it is doing (its image's download).
        let why = i.state == "waiting" || i.state == "starting" ? i.reason.map { ": \($0)" } ?? "" : ""
        let what = i.shape == "workspace" ? (i.private == true ? Copy.appItemPrivateWorkspace : Copy.appItemWorkspace) : (i.private == true ? Copy.appItemPrivateJob : Copy.appItemJob)
        Text(Copy.appItemLine(what: what, id: i.id, kind: i.kind, state: i.state, from: i.from == name ? "" : Copy.appItemFrom(mac: i.from), why: why, progress: i.progress))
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
        Button(Copy.appMenuResume) { act { await Agent.send(["type": "resume", "generation": g], on: on) } }.controlSize(.small)
      } else if ["Ready", "Running", "Needs you"].contains(h.word) {
        Button(Copy.appMenuPause) { act { await Agent.send(["type": "pause"], on: on) } }.controlSize(.small)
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
    items.filter { $0.state == "starting" || $0.state == "running" }.map { (i) -> String in
      let ws = i.shape == "workspace"
      if i.from == name { return ws ? Copy.appRowEndsWorkspace(id: i.id) : Copy.appRowEndsJob(id: i.id) }
      return ws ? Copy.appRowEndsWorkspaceFrom(id: i.id, mac: i.from) : Copy.appRowEndsJobFrom(id: i.id, mac: i.from)
    } + services.filter(\.open).map { Copy.appRowEndsService(id: $0.id) }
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
      Button(Copy.appRowAbout) { about() }
      Button(Copy.appRowLog) { Diagnose.show(.log, name: name, on: here ? nil : name) }
      Button(Copy.appRowReport) { Diagnose.show(.report, name: name, on: here ? nil : name) }
      if live && !running.isEmpty { Button(Copy.appRowPauseNow) { asking = .pauseNow } }
      if !here { Button(Copy.appRowUnpair) { asking = .unpair } }
    } label: { Image(systemName: "ellipsis.circle") }
      .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
      .confirmationDialog(asking == .unpair ? Copy.appRowUnpairAsk(mac: name) : Copy.appRowPauseAsk(mac: name), isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }), presenting: asking) { a in
        switch a {
        case .pauseNow: Button(Copy.appRowPauseConfirm, role: .destructive) { act { await Agent.send(["type": "pause-now"], on: here ? nil : name) } }
        case .unpair: Button(Copy.appRowUnpairConfirm, role: .destructive) { act { await unpair() } }
        }
      } message: { a in
        switch a {
        case .pauseNow: Text(Copy.appRowPauseEnds(list: running.joined(separator: ", ")))
        // The same words as taskbox unpair (unpairEnds in src/engine/view.ts).
        case .unpair: Text(Copy.appRowUnpairEnds(mac: name))
        }
      }
  }
}

// Connect GitHub, here: the org, then the same connect-github command taskbox connect github sends. What follows
// (your browser, then connected, or why not with this button again) is the engine's, on the GitHub jobs row.
struct GithubConnect: View {
  static let actions: Set<String> = ["Connect GitHub", "Reconnect GitHub"]
  let action: String
  @State var org: String
  let act: (@escaping @MainActor () async -> Reply) -> Void

  var body: some View {
    TextField(Copy.appGithubOrg, text: $org).textFieldStyle(.roundedBorder).frame(width: 150)
      .help(Copy.appGithubOrgHelp).onSubmit(connect)
    Button(action, action: connect).disabled(org.trimmingCharacters(in: .whitespaces).isEmpty).help(Copy.appGithubOrgHelp)
  }

  private func connect() {
    let org = self.org.trimmingCharacters(in: .whitespaces)
    if !org.isEmpty { act { await GithubConnect.send(org: org) } }
  }

  @MainActor static func send(org: String) async -> Reply { await Agent.send(["type": "connect-github", "org": org]) }
}

// A service this Mac offers, in its state: "GitHub jobs: Waiting for setup, GitHub isn't connected yet".
// What needs a person is also under Needs you, with its button.
struct OfferedLine: View {
  let row: OfferedRow
  private static let hhmm = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()

  var body: some View {
    let at = row.checked.map { Copy.cliStatusChecked(time: OfferedLine.hhmm.string(from: Date(timeIntervalSince1970: $0 / 1000))) } ?? "" // as the CLI says it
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
        Text(Copy.appServiceName(id: service.id)).font(.caption)
        TimelineView(.periodic(from: .now, by: 30)) { t in
          Text(left(t.date)).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        Button(Copy.appServiceExtend) { act { await Agent.send(["type": "extend", "id": service.id, "forMs": 3_600_000], on: on) } }.controlSize(.small)
          .help(Copy.appServiceExtendHelp)
        Button(Copy.appServiceClose) { act { await Agent.send(["type": "close", "id": service.id], on: on) } }.controlSize(.small)
      }
      if let u = service.url, let url = URL(string: u), url.scheme == "https" {
        Link(u, destination: url).font(.caption)
      } else {
        Text(service.reason.map { Copy.appServiceStarting(why: $0) } ?? Copy.appServiceStartingUrl).font(.caption).foregroundStyle(.secondary)
      }
    }
  }

  private func left(_ now: Date) -> String {
    guard let until = service.until else { return "" }
    let mins = Int(((until / 1000) - now.timeIntervalSince1970) / 60)
    if mins < 1 { return Copy.appServiceClosing }
    return mins < 60 ? Copy.appServiceMinLeft(mins: String(mins)) : Copy.appServiceHoursLeft(hours: String(mins / 60), mins: String(mins % 60))
  }
}

extension Headline {
  func line(_ now: Date) -> String {
    let clock = Date.FormatStyle().hour().minute()
    var tail = detail.isEmpty ? [] : [detail]
    if let since { tail.append(Copy.cliStatusSince(time: Date(timeIntervalSince1970: since / 1000).formatted(clock))) }
    if grey == true, let asOf { tail.append(Copy.cliStatusAsOf(secs: String(max(0, Int(now.timeIntervalSince1970 - asOf / 1000))))) }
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
