// A Mac that isn't set up opens setup once, at launch: whether the agent's first answer comes before the menu bar
// icon is drawn or after.
import SwiftUI

struct OfferSetup: ViewModifier {
  // The engine's install state: nil until it first answers.
  let install: String?
  let open: () -> Void
  // Once in the app's life, even if SwiftUI makes the icon's view again.
  @MainActor static var offered = false

  func body(content: Content) -> some View {
    content.onChange(of: install, initial: true) { _, install in
      guard let install, !Self.offered else { return }
      Self.offered = true
      if !SetupShows.setUp(install) { open() }
    }
  }
}
