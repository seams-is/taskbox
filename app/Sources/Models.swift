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

struct ViewData: Decodable {
  let me: Headline
  let peers: [PeerView]
  let needsYou: [NeedsYou]
  let alarms: [Alarm]
  let banner: String?
  enum CodingKeys: String, CodingKey { case me = "self", peers, needsYou, alarms, banner }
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

  struct Ask: Decodable { let account: String?; let offers: Bool? }
  struct Hello: Decodable {
    let name: String?
    let install: String?
    let setup: Progress?
    struct Progress: Decodable { let n: Int; let of: Int; let waiting: String? }
  }

  init(why: String) { self.why = why }
}
