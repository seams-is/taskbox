// Setup, one guided flow over the engine's setup machine: what this Mac offers, the account, then every step
// live. The engine judges each step; this only asks the person's two questions and shows the rest.
import AppKit
import SwiftUI

struct SetupView: View {
  let feed: Feed
  @Environment(\.openWindow) private var openWindow
  @Environment(\.dismiss) private var dismiss
  @State private var reply: Reply?
  @State private var busy = false
  @State private var offers: [String: Bool] = ["vm": false, "host": false, "github": false, "noSecrets": false, "ask": false]
  @State private var wrongAccount = false

  private var installed: Bool { feed.snapshot?.install == "installed" || reply?.installed == true }
  private var steps: [Step] { feed.snapshot?.steps ?? reply?.steps ?? [] }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Set up taskbox").font(.title2.bold())
      if feed.snapshot == nil {
        Text(feed.problem?.text ?? "Starting taskbox…").foregroundStyle(.secondary)
      } else if installed {
        Text("taskbox is set up on this Mac.")
        // Each service's own setup goes on by itself, and never holds this Mac's.
        ForEach(feed.snapshot?.view.offered ?? []) { o in OfferedLine(row: o) }
        HStack {
          Button("Add a Mac…") { openWindow(id: "add"); NSApp.activate() }
          Spacer()
          Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
        }
      } else if reply?.ask?.offers == true {
        offerForm
      } else if let account = reply?.ask?.account {
        accountForm(account)
      } else {
        stepList
      }
      if let r = reply, !r.ok, let why = r.why { Text(why).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    }
    .padding(20)
    .frame(width: 480)
    .disabled(busy)
    .task(id: feed.snapshot != nil) { if feed.snapshot != nil, !installed { await pass() } }
  }

  private func pass(_ answers: [String: Any] = [:]) async {
    busy = true
    reply = await Agent.ask(answers.merging(["op": "setup"]) { a, _ in a })
    // Setting up again for a new account needs a person here: Touch ID or the password, then the same pass again.
    if let r = reply, !r.ok, r.why?.hasPrefix("Setting up again needs a person") == true, let me = feed.snapshot?.name {
      reply = await Person.ask(answers.merging(["op": "setup"]) { a, _ in a }, me: me, on: me, action: "set-up-again", id: me)
    }
    busy = false
  }

  private var offerForm: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("What does this Mac share with your other Macs? Nothing is ticked; choose none for a Mac that only manages others.")
        .fixedSize(horizontal: false, vertical: true)
      Toggle("VM work: Linux and macOS VMs that reach the internet, never this Mac or your network", isOn: bind("vm"))
      Toggle("Host work: commands and whole-Mac workspaces in this account", isOn: bind("host"))
      Toggle("GitHub jobs, in VMs", isOn: bind("github"))
      Toggle("No secrets: work here never receives secret values", isOn: bind("noSecrets"))
      Toggle("\(SettingsSection.ask.title): \(SettingsSection.ask.help)", isOn: bind("ask"))
      HStack {
        Spacer()
        Button("Continue") {
          Task { await pass(["offers": offers]) }
        }.keyboardShortcut(.defaultAction)
      }
    }
  }

  private func bind(_ k: String) -> Binding<Bool> { .init(get: { offers[k] ?? false }, set: { offers[k] = $0 }) }

  private func accountForm(_ name: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("taskbox will run work as **\(name)**. Other Macs will run host work in this account's files. Use this account?")
        .fixedSize(horizontal: false, vertical: true)
      if wrongAccount {
        Text("Log in as the account taskbox should use, and open Taskbox there.").foregroundStyle(.orange)
      }
      HStack {
        Button("Not this account") { wrongAccount = true }
        Spacer()
        Button("Use \(name)") { Task { await pass(["account": true]) } }.keyboardShortcut(.defaultAction)
      }
    }
  }

  private var stepList: some View {
    VStack(alignment: .leading, spacing: 8) {
      ForEach(steps) { s in
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          icon(s.state).frame(width: 16)
          VStack(alignment: .leading, spacing: 2) {
            Text(stepNames[s.step] ?? s.step)
            if let d = s.detail { Text(d).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            // The agent opened Tailscale's installer and ticks this off once Tailscale is up.
            if s.step == "tailscale", s.state == "waiting-on-you" {
              HStack {
                Button("Open the installer again") { Task { await pass(["tailscale": "install"]) } }
                Button("Later") { Task { await pass(["tailscale": "later"]) } }
              }.controlSize(.small)
            }
          }
        }
      }
      if steps.contains(where: { ($0.state == "waiting-on-you" && $0.step != "tailscale") || $0.state == "failed" }) {
        HStack {
          Spacer()
          Button("Check again") { Task { await pass() } }.keyboardShortcut(.defaultAction)
        }
      }
    }
  }

  @ViewBuilder private func icon(_ state: String) -> some View {
    switch state {
    case "done": Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
    case "doing": ProgressView().controlSize(.mini)
    case "waiting-on-you": Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
    case "failed": Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
    case "skipped": Image(systemName: "minus.circle").foregroundStyle(.secondary)
    default: Image(systemName: "circle").foregroundStyle(.secondary)
    }
  }
}

let stepNames = [
  "installer": "taskbox installed",
  "offers": "What this Mac shares",
  "account": "The account work runs as",
  "checks": "Checks: shown, never changed",
  "tailscale": "Tailscale",
  "agent": "taskbox in the background",
  "pair": "Your other Macs",
]

// Adding a Mac: pick it from the Macs on this tailnet (Tailscale's own list, refreshed while this is open) or
// type its tailnet name; wait for taskbox's setup on it, then pair: both Macs show one code, typed on each to confirm.
// Either Mac can add the other: once paired, the two are equal peers.
struct AddMacView: View {
  let feed: Feed
  @State var host: String
  @Environment(\.dismiss) private var dismiss
  @State private var phase = Phase.pick
  @State private var status = ""
  @State private var why: String?
  @State private var theirs = ""
  @State private var waiting: Task<Void, Never>?
  @State private var list: Reply?
  @State private var chosen: String?

  enum Phase: Equatable { case pick, waiting(name: String), code(peer: String, mine: String), done(peer: String, mine: String) }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Add a Mac").font(.title2.bold())
      switch phase {
      case .pick: picker
      case let .waiting(name):
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("\(name): \(status)")
        }
      case let .code(peer, mine):
        Text("Pairing with \(peer)")
        Text(spacedCode(mine)).font(.system(size: 34, weight: .semibold, design: .monospaced))
        Text("The same code shows on \(peer). Type it to confirm.").fixedSize(horizontal: false, vertical: true)
        if let g = feed.snapshot?.pairing?.first(where: { $0.peer == peer })?.grants { Text(g).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        TextField("Code", text: $theirs).textFieldStyle(.roundedBorder).onSubmit { if ready { confirm(peer, mine) } }
      case let .done(peer, mine):
        Text("Confirmed here. To finish, type the same code in Taskbox's menu on \(peer): \(spacedCode(mine)).").fixedSize(horizontal: false, vertical: true)
      }
      if let why { Text(why).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
      HStack {
        if case .done = phase {} else { Button("Cancel", action: cancel).keyboardShortcut(.cancelAction) }
        Spacer()
        switch phase {
        case .pick: Button("Pair", action: pairChosen).keyboardShortcut(.defaultAction).disabled(target == nil)
        case let .code(peer, mine): Button("Confirm") { confirm(peer, mine) }.keyboardShortcut(.defaultAction).disabled(!ready)
        case .done: Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
        case .waiting: EmptyView()
        }
      }
    }
    .padding(20)
    .frame(width: 440)
    .task(id: phase == .pick) {
      while phase == .pick && !Task.isCancelled {
        list = await Agent.ask(["op": "macs"])
        try? await Task.sleep(for: .seconds(5))
      }
    }
    .onDisappear { waiting?.cancel() }
  }

  @ViewBuilder private var picker: some View {
    if let list, list.ok, let macs = list.macs {
      if macs.isEmpty {
        Text(TailnetMac.emptyHint).fixedSize(horizontal: false, vertical: true)
        Button("Open Tailscale") { Open.tailscale() }
      } else {
        Text("Macs on this tailnet").font(.headline)
        ScrollView {
          VStack(spacing: 2) { ForEach(macs) { m in TailnetMacRow(mac: m, chosen: $chosen, typed: $host) } }
        }
        .frame(maxHeight: 240)
        .fixedSize(horizontal: false, vertical: true)
      }
    } else if let list, let w = list.why {
      Text(w).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      Button("Open Tailscale") { Open.tailscale() }
    } else {
      HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Reading Tailscale's list of Macs…").foregroundStyle(.secondary) }
    }
    TextField("Or type its tailnet name", text: $host).textFieldStyle(.roundedBorder)
      .onChange(of: host) { if !host.isEmpty { chosen = nil } }
      .onSubmit(pairChosen)
  }

  private var ready: Bool { theirs.filter(\.isNumber).count == 6 }

  // What Pair goes to: the row picked (its tailnet address), else the name typed.
  private var target: (address: String, name: String)? {
    if let c = chosen, let m = list?.macs?.first(where: { $0.id == c && $0.pickable }), let a = m.address { return (a, m.name) }
    let typed = host.trimmingCharacters(in: .whitespaces)
    guard !typed.isEmpty else { return nil }
    if let m = list?.macs?.first(where: { $0.name.lowercased() == typed.lowercased() }) {
      guard m.pickable, let a = m.address else { return nil }
      return (a, m.name)
    }
    return (typed, typed)
  }

  private func pairChosen() {
    guard let (address, name) = target else {
      let typed = host.trimmingCharacters(in: .whitespaces)
      if let m = list?.macs?.first(where: { $0.name.lowercased() == typed.lowercased() }), let w = m.why { why = "\(m.name) is \(w)." }
      return
    }
    why = nil
    status = "looking for it"
    phase = .waiting(name: name)
    waiting = Task { @MainActor in
      while !Task.isCancelled {
        let r = await Agent.ask(["op": "hello", "address": address])
        let h = r.hello
        switch (r.ok, h?.install) {
        case (true, "installed"):
          let p = await Agent.ask(["op": "pair", "address": address])
          if p.ok, let peer = p.peer, let code = p.code { phase = .code(peer: peer, mine: code) } else { why = p.why; phase = .pick }
          return
        case (true, "setting-up"):
          let s = h?.setup
          status = "setting up, step \(s?.n ?? 1) of \(s?.of ?? 6)\(s?.waiting.map { ", waiting for \($0)" } ?? "")"
        case (true, _): status = "taskbox isn't set up there yet"
        default: status = "not answering yet: install taskbox there and open it"
        }
        try? await Task.sleep(for: .seconds(5))
      }
    }
  }

  private func confirm(_ peer: String, _ mine: String) {
    let code = theirs.filter(\.isNumber)
    Task { @MainActor in
      guard let me = feed.snapshot?.name else { why = "taskbox isn't answering on this Mac yet: try again in a moment."; return }
      let r = await Person.ask(["op": "confirm", "peer": peer, "code": code], me: me, on: me, action: "confirm-code", id: peer)
      if r.ok { why = nil; phase = .done(peer: peer, mine: mine) } else { why = r.why }
    }
  }

  private func cancel() {
    waiting?.cancel()
    if case let .code(peer, _) = phase { Task { _ = await Agent.send(["type": "cancel-pairing", "peer": peer]) } }
    dismiss()
  }

}

// A pairing's six digits as "123 456".
func spacedCode(_ code: String) -> String { code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code }

// One Mac on the tailnet: its name, online or when last seen, and what its taskbox says. One that can't be
// picked is greyed with why.
struct TailnetMacRow: View {
  let mac: TailnetMac
  @Binding var chosen: String?
  @Binding var typed: String

  var body: some View {
    let on = chosen == mac.id
    Button {
      chosen = mac.id
      typed = ""
    } label: {
      HStack(spacing: 8) {
        Circle().fill(mac.online ? Color.green : Color.secondary.opacity(0.5)).frame(width: 8, height: 8)
        VStack(alignment: .leading, spacing: 1) {
          Text(mac.name).font(.body.weight(.medium))
          Text(mac.detail).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        if mac.paired { Text("Paired").font(.caption).foregroundStyle(.secondary) }
      }
      .padding(.horizontal, 8).padding(.vertical, 5)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(on ? Color.accentColor.opacity(0.18) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(!mac.pickable)
    .opacity(mac.pickable ? 1 : 0.55)
  }
}
