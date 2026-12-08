// A release runs only from /Applications/Taskbox.app, as the engine does (src/shell/placement.ts): the pkg puts
// Softnet and the CLI link beside that copy, and macOS keeps one background item per bundle ID, so a copy
// elsewhere would take it over without them. A build signed ad hoc (dev, the tests) runs anywhere.
import Foundation
import Security

enum Placement {
  static let installed = "/Applications/Taskbox.app"

  // team: the team that signed this app, "" when ad hoc, nil when it can't be read (then it counts as a release).
  static func runs(team: String?, bundle: String) -> Bool {
    bundle == installed || team == ""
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
