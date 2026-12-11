// One person ask at a time for each action: a second ask for the same action while one is on screen (two clicks on
// Remove, or the menu's Remove while a refresh asks for the same yes) waits for it and takes its answer rather than
// raise a second Touch ID sheet. An ask for the same action about something else waits for the one on screen to
// end, then asks for itself. Nothing here knows about Touch ID: ask is whatever asks the person.
@MainActor
final class OneAsk<T> {
  // The answer of an ask, once it ends, for every caller that waited on it.
  @MainActor private final class Pending {
    let id: String
    var answer: T?
    var waiting: [CheckedContinuation<Void, Never>] = []
    init(id: String) { self.id = id }
  }

  private var live: [String: Pending] = [:]

  func run(_ action: String, id: String = "", _ ask: @MainActor () async -> T) async -> T {
    while let p = live[action] {
      await withCheckedContinuation { p.waiting.append($0) }
      if p.id == id, let answer = p.answer { return answer }
    }
    let p = Pending(id: id)
    live[action] = p
    let answer = await ask()
    p.answer = answer
    live[action] = nil
    for w in p.waiting { w.resume() }
    return answer
  }
}
