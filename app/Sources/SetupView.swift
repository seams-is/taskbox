// Setup, one guided flow over the engine's setup machine: what this Mac offers, the account, the account for
// whole-Mac work, then every step live. The engine judges each step; this only asks the person's questions and
// shows the rest.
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
  @State private var wholePick: String? // the whole-Mac account, picked with the offers so one yes covers both

  private var installed: Bool { SetupShows.setUp(feed.snapshot?.install) || reply?.installed == true }
  private var steps: [Step] { feed.snapshot?.steps ?? reply?.steps ?? [] }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(Copy.appSetupTitle).font(.title2.bold())
      if feed.snapshot == nil {
        Text(feed.problem?.text ?? Copy.appStarting).foregroundStyle(.secondary)
      } else if installed {
        Text(Copy.cliSetupDone)
        // Each service's own setup goes on by itself, and never holds this Mac's.
        ForEach(feed.snapshot?.view.offered ?? []) { o in OfferedLine(row: o) }
        HStack {
          Button(Copy.appAddMac) { openWindow(id: "add"); NSApp.activate() }
          Spacer()
          Button(Copy.appDone) { dismiss() }.keyboardShortcut(.defaultAction)
        }
      } else if reply?.ask?.offers == true {
        offerForm
      } else if let account = reply?.ask?.account {
        accountForm(account)
      } else if let whole = reply?.ask?.wholeMac {
        wholeMacForm(whole.accounts)
      } else {
        stepList
      }
      if let why = SetupShows.problem(setUp: installed, ok: reply?.ok ?? true, why: reply?.why) { Text(why).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    }
    .padding(20)
    .frame(width: 480)
    .disabled(busy)
    .task(id: feed.snapshot != nil) { if feed.snapshot != nil, !installed { await pass() } }
    // A pass the background process didn't answer (it was restarting, say) gives way to its next answer.
    .onChange(of: feed.at) {
      guard feed.snapshot != nil else { return }
      switch SetupShows.next(setUp: installed, unreachable: reply?.unreachable == true, busy: busy) {
      case .keep: break
      case .clear: reply = nil
      case .again: Task { await pass() }
      }
    }
  }

  private func pass(_ answers: [String: Any] = [:]) async {
    busy = true
    reply = await Agent.ask(answers.merging(["op": "setup"]) { a, _ in a })
    // A yes only the person here gives: Touch ID or the password, then the same pass again. For the whole-Mac account
    // it names the account; offers with the account picked, both on one yes; with offers chosen, it is for them (what this Mac offers lowers safety from nothing
    // offered); otherwise setting up again for a new account.
    if let r = reply, !r.ok, r.code == "needs-person", let me = feed.snapshot?.name {
      let req = answers.merging(["op": "setup"]) { a, _ in a }
      if r.person == "set-offers-whole-mac", let offers = answers["offers"] as? [String: Bool], let name = answers["wholeMac"] as? String {
        reply = await Person.ask(req, me: me, on: me, action: "set-offers-whole-mac", id: Person.offersId(offers, caps: nil) + "|" + name,
                                 reason: Copy.appPersonBoth(offers: Person.offersReason(me: me, offers: offers, caps: nil), name: name))
      } else if r.person == "set-whole-mac", let name = answers["wholeMac"] as? String {
        reply = await Person.ask(req, me: me, on: me, action: "set-whole-mac", id: name, reason: Copy.appPersonWholeMac(mac: me, name: name))
      } else if let offers = answers["offers"] as? [String: Bool] {
        reply = await Person.ask(req, me: me, on: me, action: "set-offers", id: Person.offersId(offers, caps: nil), reason: Person.offersReason(me: me, offers: offers, caps: nil))
      } else {
        reply = await Person.ask(req, me: me, on: me, action: "set-up-again", id: me)
      }
    }
    busy = false
  }

  private var offerForm: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(Copy.appSetupOffersAsk)
        .fixedSize(horizontal: false, vertical: true)
      Toggle(Copy.appSetupOfferVm, isOn: bind("vm"))
      Toggle(Copy.appSetupOfferHost, isOn: bind("host"))
      // Host jobs need the whole-Mac account: picked here, it is approved with the offers in one Touch ID.
      if offers["host"] == true, let accounts = reply?.ask?.wholeMac?.accounts, !accounts.isEmpty {
        Picker(Copy.appSetupWholeMacPick, selection: $wholePick) {
          Text(Copy.appSetupWholeMacLater).tag(String?.none)
          ForEach(accounts, id: \.self) { Text($0).tag(Optional($0)) }
        }
      }
      Toggle(Copy.appSetupOfferGithub, isOn: bind("github"))
      Toggle(Copy.appSetupOfferNoSecrets, isOn: bind("noSecrets"))
      Toggle("\(SettingsSection.ask.title): \(SettingsSection.ask.help)", isOn: bind("ask"))
      HStack {
        Spacer()
        Button(Copy.appSetupContinue) {
          var answers: [String: Any] = ["offers": offers]
          if offers["host"] == true, let name = wholePick { answers["wholeMac"] = name }
          Task { await pass(answers) }
        }.keyboardShortcut(.defaultAction)
      }
    }
  }

  private func bind(_ k: String) -> Binding<Bool> { .init(get: { offers[k] ?? false }, set: { offers[k] = $0 }) }

  private func accountForm(_ name: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      // Markdown, for the name in bold: the name's own marks are escaped, so it shows as it is.
      Text(LocalizedStringKey(Copy.appSetupAccountAsk(name: name.reduce(into: "") { s, c in s += "\\*_`[]".contains(c) ? "\\\(c)" : "\(c)" })))
        .fixedSize(horizontal: false, vertical: true)
      if wrongAccount {
        Text(Copy.appSetupAccountWrong).foregroundStyle(.orange)
      }
      HStack {
        Button(Copy.appSetupAccountNot) { wrongAccount = true }
        Spacer()
        Button(Copy.appUseAccount(name: name)) { Task { await pass(["account": true]) } }.keyboardShortcut(.defaultAction)
      }
    }
  }

  // Whole-Mac work runs in a separate account: one of this Mac's, or one the person adds in System Settings
  // (macOS asks an admin there). taskbox only lists them; it never makes or changes one.
  private func wholeMacForm(_ accounts: [String]) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(Copy.appWholeMacAsk).fixedSize(horizontal: false, vertical: true)
      if accounts.isEmpty { Text(Copy.appWholeMacNone).foregroundStyle(.secondary) }
      ForEach(accounts, id: \.self) { name in
        Button(Copy.appUseAccount(name: name)) { Task { await pass(["wholeMac": name]) } }
      }
      if let d = steps.first(where: { $0.step == "whole-mac" })?.detail { Text(d).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      HStack {
        Spacer()
        Button(Copy.appWholeMacAdd) { Task { await pass(["addUser": true]) } }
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
            // Tailscale, offered: Set up Tailscale opens what it needs (the agent ticks this off once Tailscale is
            // up); Without Tailscale pairs directly.
            if s.step == "tailscale", s.state == "waiting-on-you" {
              HStack {
                Button(Copy.appSetupTailscale) { Task { await pass(["tailscale": "install"]) } }
                Button(Copy.appSetupWithoutTailscale) { Task { await pass(["tailscale": "later"]) } }
              }.controlSize(.small)
            }
          }
        }
      }
      // A step not done yet is judged again on the agent's turn and ticks off here by itself.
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
  "installer": Copy.setupStepInstaller,
  "offers": Copy.setupStepOffers,
  "account": Copy.setupStepAccount,
  "whole-mac": Copy.setupStepWholeMac,
  "checks": Copy.setupStepChecks,
  "tailscale": Copy.setupStepTailscale,
  "agent": Copy.setupStepAgent,
  "pair": Copy.setupStepPair,
]

// Adding a Mac: pick it from the Macs on this tailnet (Tailscale's own list, refreshed while this is open) or
// type its name or address (without Tailscale the list is empty and the address is how: the direct path); wait for
// taskbox's setup on it, then pair. Once the pairing starts this closes, and both
// Macs pop up with one code to compare and approve (Pairing.swift). Either Mac can add the other: once paired,
// the two are equal peers.
struct AddMacView: View {
  let feed: Feed
  @State var host: String
  @Environment(\.dismiss) private var dismiss
  @State private var phase = Phase.pick
  @State private var status = ""
  @State private var why: String?
  @State private var waiting: Task<Void, Never>?
  @State private var list: Reply?
  @State private var chosen: String?

  enum Phase: Equatable { case pick, waiting(name: String) }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(Copy.appAddTitle).font(.title2.bold())
      switch phase {
      case .pick: picker
      case let .waiting(name):
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("\(name): \(status)")
        }
        // Dialling a Mac on this network may bring up macOS's Local Network alert: why, just before it shows.
        if let l = list?.lan, let t = target, AddMacView.onLan(t.address) { lanLine(l) }
      }
      if let why { Text(why).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
      HStack {
        Button(Copy.appCancel, action: cancel).keyboardShortcut(.cancelAction)
        Spacer()
        switch phase {
        case .pick: Button(Copy.appAddPair, action: pairChosen).keyboardShortcut(.defaultAction).disabled(target == nil)
        case .waiting: EmptyView()
        }
      }
    }
    .padding(20)
    .frame(width: 440)
    .task(id: phase == .pick) {
      while phase == .pick && !Task.isCancelled {
        list = await Agent.ask(["op": "macs", "opener": "app"])
        try? await Task.sleep(for: .seconds(5))
      }
    }
    .onDisappear {
      waiting?.cancel()
      // Bonjour stops with the window (src/shell/service.ts macs-closed).
      Task { _ = await Agent.ask(["op": "macs-closed", "opener": "app"]) }
    }
  }

  @ViewBuilder private var picker: some View {
    if let list, list.ok, let macs = list.macs {
      if macs.isEmpty, list.local == true {
        // Found nearby: the other Mac shows here once Add a Mac is open there too.
        Text(Copy.appAddEmptyNearby).fixedSize(horizontal: false, vertical: true)
      } else if macs.isEmpty {
        Text(Copy.appAddEmpty).fixedSize(horizontal: false, vertical: true)
        Button(Copy.appOpenTailscale) { Open.tailscale() }
      } else {
        Text(list.local == true ? Copy.appAddListNearby : Copy.appAddList).font(.headline)
        ScrollView {
          VStack(spacing: 2) { ForEach(macs) { m in TailnetMacRow(mac: m, local: list.local == true, chosen: $chosen, typed: $host) } }
        }
        .frame(maxHeight: 240)
        .fixedSize(horizontal: false, vertical: true)
      }
    } else if let list, let w = list.why {
      Text(w).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      Button(Copy.appOpenTailscale) { Open.tailscale() }
    } else {
      HStack(spacing: 8) { ProgressView().controlSize(.small); Text(Copy.appAddReading).foregroundStyle(.secondary) }
    }
    TextField(Copy.appAddType, text: $host).textFieldStyle(.roundedBorder)
      .onChange(of: host) { if !host.isEmpty { chosen = nil } }
      .onSubmit(pairChosen)
    if let h = list?.here {
      Text(Copy.appAddHere(address: h)).foregroundStyle(.secondary).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }
    // Looking for Macs on this network (Bonjour) may bring up macOS's Local Network alert: why, as it starts.
    if let l = list?.lan, list?.local == true { lanLine(l) }
  }

  private func lanLine(_ l: String) -> some View {
    Label(l, systemImage: "network").font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
  }

  // An IPv4 address (with or without a port) outside Tailscale's 100.64.0.0/10, or a .local name: dialled on the
  // direct path.
  static func onLan(_ address: String) -> Bool {
    let host = address.split(separator: ":").first.map(String.init) ?? address
    if host.lowercased().hasSuffix(".local") || host.lowercased().hasSuffix(".local.") { return true }
    let o = host.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
    guard o.count == 4 else { return false }
    return !(o[0] == 100 && (64...127).contains(o[1]))
  }

  // What Pair goes to: the row picked (its tailnet address), else the name or address typed.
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
      if let m = list?.macs?.first(where: { $0.name.lowercased() == typed.lowercased() }), let w = m.why { why = Copy.appAddCantPick(mac: m.name, why: w) }
      return
    }
    why = nil
    status = Copy.appAddLooking
    phase = .waiting(name: name)
    waiting = Task { @MainActor in
      while !Task.isCancelled {
        let r = await Agent.ask(["op": "hello", "address": address])
        let h = r.hello
        switch (r.ok, h?.install) {
        case (true, "installed"):
          let p = await Agent.ask(["op": "pair", "address": address])
          // Started: the pop-up on each Mac takes it from here.
          if p.ok { dismiss() } else { why = p.why; phase = .pick }
          return
        case (true, "setting-up"):
          let s = h?.setup
          status = Copy.appAddSettingUp(n: String(s?.n ?? 1), of: String(s?.of ?? 7), waiting: s?.waiting.map { Copy.cliPairWaitingFor(what: $0) } ?? "")
        case (true, _): status = Copy.appAddNotSetUp
        default:
          status = Copy.appAddNotAnswering
          // Local Network refused: what to do; the loop goes on, so turning it on is enough.
          if r.code == "local-network" { why = r.why }
        }
        if r.ok { why = nil }
        try? await Task.sleep(for: .seconds(5))
      }
    }
  }

  private func cancel() {
    waiting?.cancel()
    dismiss()
  }

}

// A pairing's six digits as "123 456".
func spacedCode(_ code: String) -> String { code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code }

// One Mac on the tailnet: its name, online or when last seen, and what its taskbox says. One that can't be
// picked is greyed with why.
struct TailnetMacRow: View {
  let mac: TailnetMac
  var local = false // found nearby: its address shows, as a name on a shared network proves nothing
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
          Text(local && mac.address != nil ? "\(mac.detail) · \(mac.address!)" : mac.detail).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        if mac.paired { Text(Copy.appAddPaired).font(.caption).foregroundStyle(.secondary) }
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
