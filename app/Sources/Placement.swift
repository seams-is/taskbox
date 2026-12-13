// A release runs only from Workshop.app in ~/Applications or /Applications, as the engine does
// (src/shell/placement.ts): the pkg puts Softnet and the CLI link beside that copy, and macOS keeps one background item per bundle ID, so a copy
// elsewhere would take it over without them. A dev build (its own bundle ID, Identity) and a build signed ad hoc
// (the tests) run anywhere.
import Foundation
import Security

// A dev build (app/build.sh's default) is its own app, as src/shell/dev.ts: bundle ID is.seams.workshop.dev, its
// own agent and folders named workshop-dev, so it never registers over the installed app or shares its state.
enum Identity {
  static let dev = (Bundle.main.bundleIdentifier ?? "").hasSuffix(".dev")
  // The folder name under Application Support and Logs.
  static let name = dev ? "workshop-dev" : "workshop"
}

// What the app does when macOS says the background process is on but nothing answers.
enum Heal {
  // How long nothing answers before the app registers the background process again: well past a start.
  static let after: TimeInterval = 60

  enum Step: Equatable { case wait, reregister, report }

  // downFor: seconds nothing has answered while macOS says it's on. ownCopy: this app may register it (the
  // installed copy, or a dev build). Once per outage: if registering again didn't bring it back, it reports.
  static func step(downFor: TimeInterval, tried: Bool, ownCopy: Bool) -> Step {
    if downFor < after { return .wait }
    return ownCopy && !tried ? .reregister : .report
  }
}

enum Placement {
  // The two places a release runs from (src/shell/update/app.ts). Sparkle replaces an app with no admin only
  // when the account may write the app's folder too, so the pkg puts it in ~/Applications for a standard account
  // (or one that keeps Workshop there already), else in /Applications.
  static let system = "/Applications/Workshop.app"
  static func home(_ dir: String = NSHomeDirectory()) -> String { dir + "/Applications/Workshop.app" }
  static var places: [String] { [home(), system] }

  // team: the team that signed this app, "" when ad hoc, nil when it can't be read (then it counts as a release).
  static func runs(team: String?, bundle: String, dev: Bool = Identity.dev, places: [String] = places) -> Bool {
    dev || places.contains(bundle) || team == ""
  }

  // Where a copy outside both places goes, by the pkg's rule: over the installed one, else /Applications when
  // this account may write it, else ~/Applications.
  static func destination(installed: String?, canWriteSystem: Bool, home: String) -> String {
    installed ?? (canWriteSystem ? system : home)
  }

  enum Offer: Equatable { case move, openInstalled, neither }

  // What a copy outside Applications offers: to move there when nothing is installed or the installed one is
  // older and Applications can be written; else to open the installed one; else neither (install the pkg).
  static func offer(mine: String, installed: String?, canWrite: Bool) -> Offer {
    if canWrite, installed.map({ older($0, than: mine) }) ?? true { return .move }
    return installed == nil ? .neither : .openInstalled
  }

  // Whether version a is older than b, by semver; false when either can't be read, so nothing is replaced on a guess.
  static func older(_ a: String, than b: String) -> Bool {
    guard let x = parse(a), let y = parse(b) else { return false }
    if x.core != y.core { return x.core.lexicographicallyPrecedes(y.core) }
    switch (x.pre, y.pre) {
    case (nil, _): return false
    case (_, nil): return true
    case let (p?, q?):
      for (i, j) in zip(p, q) where i != j {
        switch (Int(i), Int(j)) {
        case let (m?, n?): return m < n
        case (_?, nil): return true
        case (nil, _?): return false
        case (nil, nil): return i < j
        }
      }
      return p.count < q.count
    }
  }

  private static func parse(_ v: String) -> (core: [Int], pre: [Substring]?)? {
    let parts = v.split(separator: "-", maxSplits: 1)
    guard let first = parts.first else { return nil }
    let core = first.split(separator: ".", omittingEmptySubsequences: false).compactMap { Int($0) }
    guard core.count == 3, first.split(separator: ".", omittingEmptySubsequences: false).count == 3 else { return nil }
    return (core, parts.count == 2 ? parts[1].split(separator: ".") : nil)
  }

  // The team that signed this running app: "" when ad hoc, nil when the signature can't be read.
  static func ownTeam() -> String? {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
    var file: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file else { return nil }
    var info: CFDictionary?
    guard SecCodeCopySigningInformation(file, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
      let dict = info as? [String: Any]
    else { return nil }
    return dict[kSecCodeInfoTeamIdentifier as String] as? String ?? ""
  }
}
