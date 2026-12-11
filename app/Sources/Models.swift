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
  let offers: String? // what it offers, from its last read (peerOffers in src/engine/view.ts); none from an older Mac
  let skew: String? // another version of taskbox than this Mac's, said plainly (versionSkew in src/engine/view.ts)
  var id: String { name }
}

struct NeedsYou: Decodable, Identifiable {
  let mac: String
  let text: String
  let action: String
  let item: String?
  let command: String? // a host job asking here: the exact command it would run
  var id: String { "\(mac)|\(item ?? text)" }
  enum CodingKeys: String, CodingKey { case mac, text, action, item = "id", command }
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
  let checked: Double? // GitHub jobs: when GitHub was last read (ms since 1970)
  var id: String { type }
}

struct ViewData: Decodable {
  let me: Headline
  let offered: [OfferedRow]?
  let peers: [PeerView]
  let needsYou: [NeedsYou]
  let alarms: [Alarm]
  let banner: String?
  let storage: [StorageRow]? // each Mac's storage this one can use, this Mac's first (none before 4.0.0-rc.7)
  enum CodingKeys: String, CodingKey { case me = "self", offered, peers, needsYou, alarms, banner, storage }
}

// A Mac's storage and its buckets, as taskbox storage shows them (StorageStatus in src/engine/types.ts).
struct StorageRow: Decodable, Identifiable {
  let mac: String
  let state: String // on, winding-down, closing, off-kept
  let until: Double? // winding down: when it closes; kept: when the data goes
  let up: Bool?
  let why: String?
  let buckets: [BucketRow]
  var id: String { mac }
}

struct BucketRow: Decodable, Identifiable {
  let name: String
  let owner: String
  let level: String
  let readers: [String]?
  let live: Double?
  let history: Double?
  let historyDays: Int
  var id: String { name }
}

struct ItemRow: Decodable, Identifiable {
  let id: String
  let state: String
  let kind: String
  let from: String
  let shape: String?
  let reason: String?
  // Its checklist, as the box tells it (engine/view.ts progressOf): the open step's name and number, a percentage.
  let step: String?
  let n: Int?
  let percent: Int?
  let text: String?
  let `private`: Bool? // only the Mac that sent it sees its steps, log and outputs
  var live: Bool { !["done", "failed", "cancelled", "denied"].contains(state) }
  // ". Step 3: Test, 62%": what it reports of itself while it runs. A starting item's reason says what it does.
  var progress: String {
    guard state == "running" else { return "" }
    let step = n.map { n in self.step.map { Copy.appItemStepNamed(n: String(n), name: $0) } ?? Copy.appItemStep(n: String(n)) }
    let percent = percent.map { "\($0)%\(text.map { ", \($0)" } ?? "")" }
    let said = [step, percent].compactMap { $0 }.joined(separator: ", ")
    return said.isEmpty ? "" : ". \(said)"
  }
}

// A short-lived server with a public URL. until: when it closes, in ms since 1970.
struct ServiceRow: Decodable, Identifiable {
  let id: String
  let state: String
  let url: String?
  let until: Double?
  let reason: String?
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
  let grants: String? // what pairing lets peer do on this Mac (pairingGrant in src/engine/view.ts)
  let asked: Bool? // the other Mac asked: "MAC wants to pair" (none before 4.0.0-rc.5)
  let tailnet: String? // who Tailscale says asked: its name and account (src/shell/peer.ts)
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
  let caps: [String: Int]? // how many of each kind run here at once: macos, linux, host (none before 4.0.0-rc.6)
  let asking: Asking? // a change the command line asked for that needs the person here (PersonAsks)
  let agent: String? // the version of the background process that answered (none before 4.0.0-rc.4)
  let restartDue: String? // the app was replaced: the background process restarts on this version once no work runs
  let quitting: Bool? // Quit, from this menu or taskbox quit: the app closes too
  let github: Github? // GitHub's connection as the engine has it: what the GitHub jobs row says comes from view
  struct Github: Decodable { let state: String; let org: String? }
}

// A change asked for at this Mac's command line (taskbox offer) that only its person may make.
struct Asking: Decodable {
  let id: String
  let event: Event
  let wholeMac: Account? // asked with set-offers: the whole-Mac account, on the same yes
  // set-offers names the settings; set-whole-mac the account whole-Mac work would run in.
  let on: String? // a bucket's change: the Mac it goes to, which the yes names (this Mac when nil)
  struct Event: Decodable {
    let type: String; let offers: [String: Bool]?; let caps: [String: Int]?; let account: Account?
    // Storage and buckets: storage-close's how, bucket-remove's name, bucket-set's settings.
    let now: Bool?; let keep: Bool?; let name: String?; let bucket: Bucket?
  }
  struct Bucket: Decodable { let name: String; let id: String; let historyDays: Int; let expireDays: Int? }
  struct Account: Decodable { let name: String }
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
  var person: String? // needs-person: the yes it needs (set-whole-mac, set-up-again, ...), when the agent says
  var hello: Hello?
  var macs: [TailnetMac]? // the tailnet's Macs, for Add a Mac (src/shell/macs.ts)
  // quit's answer while work runs: what quitting ends, for the person to confirm (Quit.swift).
  var confirm: Bool?
  var ends: [String]?
  // remove-plan's answer: taskbox's VMs and images, and what else is in ~/.tart (src/shell/remove-data.ts).
  var ours: [TartData]?
  var notOurs: [TartData]?
  var unread: String?
  // Set by the app, never sent: the background process didn't answer (Agent.ask), so the next answer it gives
  // stands in for this one.
  var unreachable: Bool?

  struct Ask: Decodable {
    let account: String?
    let offers: Bool?
    let wholeMac: WholeMac?  // the accounts whole-Mac work may use: never the person's own
    struct WholeMac: Decodable { let accounts: [String] }
  }
  struct Hello: Decodable {
    let name: String?
    let install: String?
    let setup: Progress?
    struct Progress: Decodable { let n: Int; let of: Int; let waiting: String? }
  }

  init(why: String) { self.why = why }
}

// One VM or image in ~/.tart (src/shell/remove-data.ts Entry), and what Remove did with them (Report).
struct TartData: Decodable {
  let name: String
  let path: String
  let bytes: Double?
  let why: String?
  var size: String { bytes.map(TartData.text) ?? "?" }
  static func text(_ bytes: Double) -> String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }
  static func total(_ es: [TartData]) -> Double { es.reduce(0) { $0 + ($1.bytes ?? 0) } }
}

struct RemovedData: Decodable {
  let everything: Bool
  let ours: [TartData]
  let notOurs: [TartData]
  let deleted: [TartData]
  let left: [TartData]
  let freed: Double?
  let unread: String?
}

// A Mac on this tailnet, as Tailscale lists it (src/shell/macs.ts). Two with one name are two rows.
struct TailnetMac: Decodable, Identifiable, Equatable {
  let name: String
  let address: String?
  let online: Bool
  let lastSeen: Double?
  let paired: Bool
  let taskbox: String?
  let why: String?
  var id: String { "\(name) \(address ?? "")" }
  var pickable: Bool { why == nil && address != nil }

  // "Online, taskbox set up", "Offline, last seen 3 hours ago", "Already paired with this Mac".
  var detail: String {
    if paired { return sentence(Copy.macsPaired) }
    var where_ = online ? Copy.macsOnline : Copy.macsOfflineRow
    if !online, let t = lastSeen {
      where_ = Copy.macsLastSeen(when: RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: t / 1000), relativeTo: Date()))
    }
    let tb: String? = switch taskbox {
    case "installed": Copy.macsSetUp
    case "setting-up": Copy.macsSettingUp
    case "not-set-up": Copy.macsNotSetUp
    default: online ? Copy.macsNotAnswering : nil
    }
    return sentence([where_, tb].compactMap { $0 }.joined(separator: ", "))
  }
  // The shared words (Copy.macs*) are lower case, as the CLI prints them; the row starts a capital.
  private func sentence(_ s: String) -> String { s.prefix(1).uppercased() + s.dropFirst() }
}
