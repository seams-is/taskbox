// Quit stops Workshop on this Mac, not just this menu: the background process too, as workshop quit does
// (src/shell/service.ts). With work running it asks first, naming what ends, with Cancel the default; with
// nothing running it just quits. The background process exits 0, which launchd leaves stopped (the plist's
// KeepAlive restarts only a crash) until Workshop opens again or the next login.
import AppKit

@MainActor
enum Quitter {
  static func quit() async {
    var r = await Agent.ask(["op": "quit"])
    if !r.ok, r.confirm == true {
      let a = NSAlert()
      a.alertStyle = .warning
      a.messageText = Copy.appQuitAsk
      a.informativeText = ([r.why ?? ""] + (r.ends ?? []).map { "• \($0)" }).joined(separator: "\n")
      a.addButton(withTitle: Copy.appCancel) // the first button: Return picks it
      a.addButton(withTitle: Copy.appQuitEndWork).hasDestructiveAction = true
      NSApp.activate()
      guard a.runModal() == .alertSecondButtonReturn else { return }
      r = await Agent.ask(["op": "quit", "force": true])
    }
    // Not answering, or a background process from before Quit stopped it: launchd's SIGTERM stops it the way a
    // logout does, and it exits 0, so it stays stopped. Whatever ran is put right at its next start.
    if !r.ok { Background.stop() }
    // Loaded as it was before Quit existed, launchd would start it again: once it has finished and closed its
    // socket (at most 60 s), it's taken out of launchd. Next login, or opening Workshop, loads it as it is now.
    if Background.alwaysRestarts() {
      await Task.detached { Background.unloadOnceGone() }.value
    }
    NSApp.terminate(nil)
  }
}
