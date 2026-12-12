// What a button does outside the engine: a person's yes (Touch ID or the password), and opening the Mac's own apps
// and Settings panes. taskbox changes no macOS setting; it only opens the pane where the person can.
import AppKit
import ServiceManagement

enum Person {
  // One Touch ID sheet at a time for each action (OneAsk): a second ask for the same yes takes the first one's
  // answer; the same request sent twice goes once, and both get its reply.
  @MainActor private static let proofs = OneAsk<Result<[String: Any], PersonKey.Failure>>()
  @MainActor private static let asks = OneAsk<Reply>()

  // A person's proof for the engine (src/shell/person.ts): Touch ID or the Mac's password, then this Mac's person
  // key (PersonKey.swift) signs what the person said yes to, here.
  // reason: what macOS's Touch ID or password sheet says is being approved, when not the action and id alone.
  @MainActor static func proof(me: String, on: String, action: String, id: String, reason: String? = nil) async -> Result<[String: Any], PersonKey.Failure> {
    await proofs.run("\(action) \(on)", id: id) { await sign(me: me, on: on, action: action, id: id, reason: reason) }
  }

  private static func sign(me: String, on: String, action: String, id: String, reason: String?) async -> Result<[String: Any], PersonKey.Failure> {
    let at = Int64(Date().timeIntervalSince1970 * 1000)
    let text = "taskbox-person v1\n\(me)\n\(on)\n\(action)\n\(id)\n\(at)\n"
    let reason = reason ?? [
      "approve": Copy.appSheetApprove(id: id, mac: on), "deny": Copy.appSheetDeny(id: id, mac: on), "confirm-code": Copy.appSheetPair(mac: id),
      "set-up-again": Copy.appSheetSetUpAgain(mac: on), "remove": Copy.appSheetRemove(mac: on), "set-offers": Copy.appSheetSetOffers(mac: on),
    ][action] ?? "\(action) \(on)"
    let signed = await Task.detached { () -> Result<String, PersonKey.Failure> in
      do { return .success(try PersonKey.sign(text, reason: reason)) } catch let f as PersonKey.Failure { return .failure(f) } catch {
        return .failure(PersonKey.Failure(why: error.localizedDescription))
      }
    }.value
    return signed.map { ["mac": me, "on": on, "action": action, "id": id, "at": at, "sig": $0] }
  }

  // This Mac's approval key isn't the one pinned for it: the person accepts it with Touch ID or the password, and
  // the agent reads it again at once (PersonKey.accept).
  @MainActor static func acceptKey() async -> Reply {
    await asks.run("accept-key") { await accepted() }
  }

  private static func accepted() async -> Reply {
    let why = await Task.detached { () -> String? in
      do {
        try PersonKey.accept(reason: Copy.appPersonAcceptKey)
        return nil
      } catch {
        return (error as? PersonKey.Failure)?.why ?? error.localizedDescription
      }
    }.value
    guard let why else {
      // The background process reads the key again now, rather than at its next minute's read.
      _ = await Agent.ask(["op": "recheck"])
      var done = Reply(why: "")
      (done.ok, done.why) = (true, nil)
      return done
    }
    return Reply(why: why)
  }

  // The old approval key hands over to the new one (PersonKey.handOver): Touch ID or the password, once.
  @MainActor static func handOver() async -> Reply {
    await asks.run("hand-over") { await handedOver() }
  }

  private static func handedOver() async -> Reply {
    let why = await Task.detached { () -> String? in
      do {
        try PersonKey.handOver(reason: Copy.appPersonHandOver)
        return nil
      } catch {
        return (error as? PersonKey.Failure)?.why ?? error.localizedDescription
      }
    }.value
    guard let why else {
      // The background process reads the key again now, rather than at its next minute's read.
      _ = await Agent.ask(["op": "recheck"])
      var done = Reply(why: "")
      (done.ok, done.why) = (true, nil)
      return done
    }
    return Reply(why: why)
  }

  // The settings a set-offers yes names, as the agent reads them (offersId in src/shell/person.ts).
  static let offerKeys = ["vm", "host", "github", "noSecrets", "ask", "private", "storage"]
  // What a storage-close yes and a bucket-set yes name (storageCloseId and bucketSetId in src/shell/person.ts).
  static func storageCloseId(_ box: String, now: Bool, keep: Bool) -> String { "\(box);\(now ? "now" : "later");\(keep ? "keep" : "delete")" }
  static func bucketSetId(_ b: Asking.Bucket) -> String { "\(b.name);\(b.id);\(b.historyDays);\(b.expireDays.map { String($0) } ?? "none")" }

  static func offersId(_ offers: [String: Bool], caps: [String: Int]?) -> String {
    let on = offerKeys.filter { offers[$0] == true }.joined(separator: "+")
    let tail = caps.map { ";\($0["macos"] ?? 0),\($0["linux"] ?? 0),\($0["host"] ?? 0)" } ?? ""
    return (on.isEmpty ? "none" : on) + tail
  }

  // What macOS's sheet says for a change of settings: every setting the yes names, from what is signed, so the
  // person sees exactly what they say yes to.
  static func offersReason(me: String, offers: [String: Bool], caps: [String: Int]?) -> String {
    let titles = Dictionary(uniqueKeysWithValues: SettingsSection.rows.map { ($0.key, $0.title) })
    var on = offerKeys.filter { offers[$0] == true }.map { titles[$0] ?? $0 }
    if let n = caps?["host"] { on.append(Copy.cliHostJobsNow(n: String(n))) }
    return Copy.appPersonOffers(mac: me, offers: on.isEmpty ? Copy.appOffersNone : on.joined(separator: ", "))
  }

  // A change of this Mac's settings: sent as it is, and when the engine says it lowers safety (needs-person),
  // again with the person's yes.
  @MainActor static func setOffers(_ offers: [String: Bool], caps: [String: Int]? = nil) async -> Reply {
    var event: [String: Any] = ["type": "set-offers", "offers": offers]
    if let caps { event["caps"] = caps }
    let r = await Agent.send(event)
    guard !r.ok, r.code == "needs-person", let me = Feed.shared.snapshot?.name else { return r }
    return await ask(["op": "command", "event": event], me: me, on: me, action: "set-offers", id: offersId(offers, caps: caps),
                     reason: offersReason(me: me, offers: offers, caps: caps))
  }

  // A request that needs a person: with this Mac's proof added, or why not.
  // Two asks for the same yes at once (two clicks on Remove) send it once: the second waits and takes the same reply.
  @MainActor static func ask(_ request: [String: Any], me: String, on: String, action: String, id: String, reason: String? = nil) async -> Reply {
    await asks.run("\(action) \(on)", id: id) {
      var req = request
      switch await proof(me: me, on: on, action: action, id: id, reason: reason) {
      case let .success(p): req["proof"] = p
      case let .failure(f): return Reply(why: f.why)
      }
      return await Agent.ask(req)
    }
  }
}

// After the update to rc.6, while paired Macs still trust the old approval key, the app asks for the handover
// once by itself (Touch ID or the password); Hand over key in the menu asks again.
@MainActor enum PersonHandover {
  private static var asked = false

  static func update(_ s: Snapshot) {
    guard !asked, s.view.needsYou.contains(where: { $0.mac == s.name && $0.action == Copy.appHandOverKey }) else { return }
    asked = true
    Task { @MainActor in
      NSApp.activate()
      _ = await Person.handOver()
    }
  }
}

// A change asked for at this Mac's command line that only its person may make (taskbox offer, or the whole-Mac
// account in taskbox setup): macOS's own sheet asks for Touch ID or the password at once, naming every setting it would set, and the answer goes back to the
// background process, which makes the change with the yes, or tells the command line why not. Once per ask.
@MainActor
enum PersonAsks {
  private static var answered = Set<String>()

  static func update(_ s: Snapshot) {
    guard let a = s.asking, !answered.contains(a.id) else { return }
    // What the yes names: the settings (taskbox offer), or the whole-Mac account (taskbox setup).
    let yes: (action: String, id: String, reason: String)
    if a.event.type == "set-offers", let offers = a.event.offers, let name = a.wholeMac?.name {
      let both = Copy.appPersonBoth(offers: Person.offersReason(me: s.name, offers: offers, caps: a.event.caps), name: name)
      yes = ("set-offers-whole-mac", Person.offersId(offers, caps: a.event.caps) + "|" + name, Copy.appPersonAskedSetup(reason: both))
    } else if a.event.type == "set-offers", let offers = a.event.offers {
      yes = ("set-offers", Person.offersId(offers, caps: a.event.caps), Copy.appPersonAsked(reason: Person.offersReason(me: s.name, offers: offers, caps: a.event.caps)))
    } else if a.event.type == "set-whole-mac", let name = a.event.account?.name {
      yes = ("set-whole-mac", name, Copy.appPersonAskedSetup(reason: Copy.appPersonWholeMac(mac: s.name, name: name)))
    } else if a.event.type == "storage-close" {
      let now = a.event.now ?? false, keep = a.event.keep ?? true
      yes = ("storage-close", Person.storageCloseId(s.name, now: now, keep: keep),
             Copy.appPersonAskedStorage(reason: keep ? Copy.appPersonStorageClose(mac: s.name) : Copy.appPersonStorageCloseDelete(mac: s.name)))
    } else if a.event.type == "bucket-remove", let name = a.event.name {
      yes = ("bucket-remove", name, Copy.appPersonAskedBucket(reason: Copy.appPersonBucketRemove(name: name, mac: a.on ?? s.name)))
    } else if a.event.type == "bucket-set", let b = a.event.bucket {
      let expire = b.expireDays.map { Copy.appPersonExpireDays(days: String($0)) } ?? Copy.appPersonExpireNever
      yes = ("bucket-set", Person.bucketSetId(b), Copy.appPersonAskedBucket(reason: Copy.appPersonBucketSet(name: b.name, mac: a.on ?? s.name, history: String(b.historyDays), expire: expire)))
    } else if a.event.type == "storage-delete" {
      yes = ("storage-delete", s.name, Copy.appPersonAskedStorage(reason: Copy.appPersonStorageDelete(mac: s.name)))
    } else {
      return
    }
    answered.insert(a.id)
    Task { @MainActor in
      NSApp.activate()
      switch await Person.proof(me: s.name, on: a.on ?? s.name, action: yes.action, id: yes.id, reason: yes.reason) {
      case let .success(p): _ = await Agent.ask(["op": "answer-ask", "id": a.id, "proof": p])
      case let .failure(f): _ = await Agent.ask(["op": "answer-ask", "id": a.id, "why": f.why])
      }
    }
  }
}

@MainActor
enum Open {
  // Tailscale's own app, standalone or App Store; its download page if neither is here.
  static func tailscale() {
    let ids = ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"]
    if let app = ids.lazy.compactMap({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }).first {
      NSWorkspace.shared.openApplication(at: app, configuration: .init())
    } else {
      NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!)
    }
  }

  static func log() {
    let url = URL(fileURLWithPath: Agent.logPath)
    if FileManager.default.fileExists(atPath: url.path) {
      NSWorkspace.shared.activateFileViewerSelecting([url])
    } else {
      NSWorkspace.shared.open(url.deletingLastPathComponent())
    }
  }

  static func loginItems() { SMAppService.openSystemSettingsLoginItems() }

  private static let panes: [String: (pane: String, path: String)] = [
    "Open Software Update": ("com.apple.Software-Update-Settings.extension", Copy.appFixSoftwareUpdate),
    "Open Date & Time": ("com.apple.Date-Time-Settings.extension", Copy.appFixDateTime),
    "Open Privacy settings": ("com.apple.settings.PrivacySecurity.extension", Copy.appFixPrivacy),
    "Free space": ("com.apple.settings.Storage", Copy.appFixStorage),
  ]

  // A paired Mac's Update: the steps to take there, as Update here is done here.
  static let updateThere = "update-there"

  // The fix a check or headline names: done here when it's this Mac's and can be, else the exact steps to take,
  // on the Mac it's about. nil: done.
  static func fix(_ action: String, mac: String, here: Bool) -> String? {
    if here, let p = panes[action] {
      NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:\(p.pane)")!)
      return nil
    }
    switch action {
    case _ where panes[action] != nil:
      return Copy.appFixOpenPane(mac: mac, pane: panes[action]!.path)
    case "Open Tailscale":
      if here { tailscale(); return nil }
      return Copy.appFixTailscale(mac: mac)
    case "Report a bug":
      NSWorkspace.shared.open(URL(string: Report.issues)!)
      if here { log(); return Copy.appFixReportHere(log: Report.log) }
      return Copy.appFixReportThere(mac: mac, log: Report.log)
    case "Open installer":
      NSWorkspace.shared.open(URL(string: "https://github.com/seams-is/taskbox/releases/latest")!)
      return here ? Copy.appFixInstallerHere : Copy.appFixInstallerThere(mac: mac)
    // A paired Mac on v4.0.0-rc.5 waits for an admin (src/engine/view.ts): its notice holds the command to run there.
    case "Install as an admin":
      return Copy.appFixInstallAsAdmin(mac: mac)
    case "Connect GitHub", "Reconnect GitHub":
      return Copy.appFixConnectGithub(mac: mac)
    case "Retry download":
      return Copy.appFixRetryDownload(mac: mac)
    case "Stop it":
      return Copy.appFixStopVm(mac: mac)
    case updateThere:
      return Copy.appFixUpdate(mac: mac)
    default:
      return Copy.appFixOther(mac: mac, action: action)
    }
  }
}
