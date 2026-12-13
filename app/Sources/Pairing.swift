// Pairing by pop-up: whichever Mac starts it (Add a Mac…, or workshop pair), Workshop pops up on both with the
// same six digits. The person compares them and approves on each Mac with Touch ID or the password, or denies.
// The code is over both Macs' keys and nonces (src/shell/wire.ts), so a Mac in the middle shows each a different one.
import AppKit
import SwiftUI

// What Approve and Deny do, from the pop-up or the menu.
@MainActor
enum PairActions {
  // The code sent is the one this Mac showed; the engine pairs only if it is still this pairing's.
  static func approve(_ peer: String, _ code: String) async -> Reply {
    guard let me = Feed.shared.snapshot?.name else { return Reply(why: Copy.appNotAnsweringYet) }
    return await Person.ask(["op": "confirm", "peer": peer, "code": code], me: me, on: me, action: "confirm-code", id: peer,
                            reason: Copy.appSheetPairCode(mac: peer, code: spacedCode(code)))
  }

  static func deny(_ peer: String) async -> Reply { await Agent.send(["type": "cancel-pairing", "peer": peer]) }
}

// One window per pairing, popped up once for each new code. Closing it leaves the pairing in the menu until it
// is approved, denied or 5 minutes pass.
@MainActor
enum PairPopups {
  private static var windows: [String: NSWindow] = [:] // by peer
  private static var shown = Set<String>() // "peer|code" popped up already

  static func update(_ s: Snapshot) {
    let now = s.pairing ?? []
    shown.formIntersection(now.map { "\($0.peer)|\($0.code)" })
    for p in now where !shown.contains("\(p.peer)|\(p.code)") {
      shown.insert("\(p.peer)|\(p.code)")
      open(p)
    }
  }

  private static func open(_ p: PairingCode) {
    let w = windows[p.peer] ?? {
      let w = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
      w.isReleasedWhenClosed = false
      w.level = .floating
      windows[p.peer] = w
      return w
    }()
    w.title = Copy.appPairTitle(mac: p.peer)
    w.contentViewController = NSHostingController(rootView: PairPrompt(feed: Feed.shared, peer: p.peer, code: p.code, asked: p.asked == true))
    w.center()
    NSApp.activate()
    w.makeKeyAndOrderFront(nil)
  }

  static func close(_ peer: String) { windows[peer]?.close() }
}

// The pop-up: who, the code, what pairing grants, Approve and Deny; then what happened.
struct PairPrompt: View {
  let feed: Feed
  let peer: String
  let code: String
  let asked: Bool
  @State private var approved = false
  @State private var busy = false
  @State private var why: String?

  private var pairing: PairingCode? { feed.snapshot?.pairing?.first { $0.peer == peer && $0.code == code } }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(asked ? Copy.appPairAsked(mac: peer) : Copy.appPairTitle(mac: peer)).font(.title2.bold())
      Text(spacedCode(code)).font(.system(size: 34, weight: .semibold, design: .monospaced))
      if approved {
        Text(Copy.appPairApproved(mac: peer)).fixedSize(horizontal: false, vertical: true)
        HStack { Spacer(); Button(Copy.appDone) { PairPopups.close(peer) }.keyboardShortcut(.defaultAction) }
      } else if let p = pairing {
        Text(Copy.appPairCompare(mac: peer))
          .fixedSize(horizontal: false, vertical: true)
        if let t = p.tailnet { Text(t).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        if let g = p.grants { Text(g).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        if let why { Text(why).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
        HStack {
          Button(Copy.appDeny) { run(close: true) { await PairActions.deny(peer) } }.keyboardShortcut(.cancelAction).disabled(busy)
          Spacer()
          Button(Copy.appApprove) { run(close: false) { await PairActions.approve(peer, code) } }.keyboardShortcut(.defaultAction).disabled(busy)
        }
      } else {
        Text(Copy.appPairEnded).fixedSize(horizontal: false, vertical: true)
        HStack { Spacer(); Button(Copy.appDone) { PairPopups.close(peer) }.keyboardShortcut(.defaultAction) }
      }
    }
    .padding(20)
    .frame(width: 420)
  }

  private func run(close: Bool, _ send: @escaping @MainActor () async -> Reply) {
    busy = true
    Task { @MainActor in
      let r = await send()
      busy = false
      if !r.ok { why = r.why ?? Copy.appRefusedNoReason; return }
      if close { PairPopups.close(peer) } else { approved = true }
    }
  }
}

// A pairing waiting in the menu: the same Approve and Deny as the pop-up.
struct PairingRow: View {
  let pairing: PairingCode
  let me: String
  let act: (@escaping @MainActor () async -> Reply) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(pairing.asked == true ? Copy.appPairRowAsked(mac: pairing.peer, code: spacedCode(pairing.code)) : Copy.appPairRow(mac: pairing.peer, code: spacedCode(pairing.code))).font(.callout)
      Text(Copy.appPairRowCompare(mac: pairing.peer)).font(.caption).foregroundStyle(.secondary)
      if let t = pairing.tailnet { Text(t).font(.caption).foregroundStyle(.secondary) }
      if let g = pairing.grants { Text(g).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      HStack {
        Button(Copy.appDeny) { act { await PairActions.deny(pairing.peer) } }
        Button(Copy.appApprove) { act { await PairActions.approve(pairing.peer, pairing.code) } }
      }
    }
  }
}
