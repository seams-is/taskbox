// What the background process answers (src/shell/service.ts localHandler, src/engine/view.ts). Read only;
// every field the app can do without is optional, so a newer agent's extra fields change nothing.
import Foundation

struct Headline: Decodable, Equatable {
  let word: String
  let detail: String
  let action: String?
  let since: Double?
  let asOf: Double?
  let grey: Bool?
}

struct PeerView: Decodable, Identifiable {
  let name: String
  let reach: String?
  let headline: Headline?
  let lostContact: [String]
  var id: String { name }
}

struct NeedsYou: Decodable, Identifiable {
  let mac: String
  let text: String
  let action: String
  let item: String?
  var id: String { "\(mac)|\(item ?? text)" }
  enum CodingKeys: String, CodingKey { case mac, text, action, item = "id" }
}

struct Alarm: Decodable, Identifiable {
  let kind: String
  let text: String
  let peer: String?
  let item: String?
  var id: String { "\(kind)|\(peer ?? "")|\(item ?? text)" }
  enum CodingKeys: String, CodingKey { case kind, text, peer, item = "id" }
}

// A service this Mac offers (VM work, host work, GitHub jobs) in its state: Waiting for setup, Active, Error
// or Paused, with what it waits for and its one action ("" when taskbox does it by itself).
struct OfferedRow: Decodable, Identifiable {
  let type: String
  let state: String
  let name: String?
  let word: String?
  let detail: String
  let action: String
  var id: String { type }
}

struct ViewData: Decodable {
  let me: Headline
  let offered: [OfferedRow]?
  let peers: [PeerView]
  let needsYou: [NeedsYou]
  let alarms: [Alarm]
  let banner: String?
  enum CodingKeys: String, CodingKey { case me = "self", offered, peers, needsYou, alarms, banner }
}

struct ItemRow: Decodable, Identifiable {
  let id: String
  let state: String
  let kind: String
  let from: String
  let shape: String?
  let reason: String?
  var live: Bool { !["done", "failed", "cancelled", "denied"].contains(state) }
}

// A short-lived server with a public URL. until: when it closes, in ms since 1970.
struct ServiceRow: Decodable, Identifiable {
  let id: String
  let state: String
  let url: String?
  let until: Double?
  var open: Bool { state == "starting" || state == "live" }
}

struct Step: Decodable, Identifiable {
  let step: String
  let state: String
  let detail: String?
  var id: String { step }
}

// Something the person should see (src/shell/agent.ts notice): at is ms since 1970.
struct Notice: Decodable, Identifiable {
  let id: String
  let at: Double
  let text: String
}

struct PairingCode: Decodable, Identifiable {
  let peer: String
  let code: String
  var id: String { peer }
}

// The answer to view and watch.
struct Snapshot: Decodable {
  let name: String
  let view: ViewData
  let install: String
  let generation: Int?
  let generations: [String: Int]?
  let pairing: [PairingCode]?
  let items: [ItemRow]?
  let peerItems: [String: [ItemRow]]?
  let services: [ServiceRow]?
  let peerServices: [String: [ServiceRow]]?
  let steps: [Step]?
  let notices: [Notice]?
  let offers: [String: Bool]? // what this Mac offers: vm, host, github, noSecrets
  let agent: String? // the version of the background process that answered (none before 4.0.0-rc.4)
}

// Any other answer: a command's, setup's, hello's or pairing's.
struct Reply: Decodable {
  var ok = false
  var why: String?
  var steps: [Step]?
  var installed: Bool?
  var ask: Ask?
  var peer: String?
  var code: String?
  var hello: Hello?
  // update's answers: nothing newer, a release downloaded and checked, or the version it's updating to.
  var none: String?
  var ready: String?
  var version: String?

  struct Ask: Decodable { let account: String?; let offers: Bool? }
  struct Hello: Decodable {
    let name: String?
    let install: String?
    let setup: Progress?
    struct Progress: Decodable { let n: Int; let of: Int; let waiting: String? }
  }

  init(why: String) { self.why = why }
}
