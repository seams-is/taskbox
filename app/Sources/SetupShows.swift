// What the setup window shows beside the live feed: the feed's word on whether this Mac is set up wins over the
// last setup pass's answer, so the window never says "set up" and "isn't answering" at once.
enum SetupShows {
  // Set up: installed, or a background process on v4.0.0-rc.5 or earlier swapping in a new version ("updating"),
  // which setup has nothing to do on.
  static func setUp(_ install: String?) -> Bool { install == "installed" || install == "updating" }

  // The last pass's failure, while it still stands: never once this Mac is set up.
  static func problem(setUp: Bool, ok: Bool, why: String?) -> String? { setUp || ok ? nil : why }

  enum Next: Equatable { case keep, clear, again }
  // On a fresh answer from the feed: a pass the background process didn't answer is cleared once this Mac is set
  // up, and asked again otherwise. Any other answer stands until the person acts.
  static func next(setUp: Bool, unreachable: Bool, busy: Bool) -> Next {
    guard unreachable, !busy else { return .keep }
    return setUp ? .clear : .again
  }
}
