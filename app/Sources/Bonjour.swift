// Taskbox --bonjour NAME PORT INTERFACE...: Bonjour for the background process (src/shell/bonjour.ts), which runs
// it only while Add a Mac is open. It advertises this Mac as NAME, a _taskbox._tcp service on PORT (the direct
// listener's), on the LAN interfaces named only, so a job's VM bridge never carries it; browses for the others;
// resolves each to its IPv4 addresses; and writes one JSON line per event. It never listens or connects itself.
// It quits when its input closes (the background process ended) or after a lifetime at most.
// Apple's APIs, as their headers in the SDK document them: dns_sd (dns_sd.h) to advertise a port this process
// doesn't own (DNSServiceRegister) and to resolve (DNSServiceResolve, then DNSServiceGetAddrInfo for IPv4), and
// Network.framework's NWBrowser to browse. Local Network denied shows as kDNSServiceErr_PolicyDenied (TN3179).
import Dispatch
import Foundation
import Network
import dnssd

// The lines, as the background process reads them (bonjour.ts eventOf). Pure: what the tests check.
enum BonjourLine {
  static let service = "_taskbox._tcp"
  // The TXT record: a version and nothing else (RFC 6763 §6.7), so an advert says no more than that taskbox is here.
  static let txt: [UInt8] = [3] + Array("v=1".utf8)

  static func found(_ name: String, _ addresses: [String], _ port: Int) -> String {
    json(["found": name, "addresses": addresses, "port": port])
  }
  static func lost(_ name: String) -> String { json(["lost": name]) }
  static let denied = json(["denied": true])
  static func failed(_ why: String) -> String { json(["failed": why]) }

  // NAME PORT INTERFACE... after --bonjour; nil when any is missing or wrong.
  static func args(_ argv: [String]) -> (name: String, port: UInt16, interfaces: [String])? {
    guard let i = argv.firstIndex(of: BonjourHelper.arg), argv.count > i + 3 else { return nil }
    let name = argv[i + 1]
    guard isLabel(name), let port = UInt16(argv[i + 2]), port > 0 else { return nil }
    return (name, port, Array(argv[(i + 3)...]))
  }

  // An IPv4 socket address as dotted text; nil for any other family.
  static func ipv4(_ sa: UnsafePointer<sockaddr>) -> String? {
    guard sa.pointee.sa_family == sa_family_t(AF_INET) else { return nil }
    return sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { s in
      var a = s.pointee.sin_addr
      var buf = [UInt8](repeating: 0, count: Int(INET_ADDRSTRLEN))
      let ok = buf.withUnsafeMutableBufferPointer { b in
        b.baseAddress!.withMemoryRebound(to: CChar.self, capacity: b.count) { inet_ntop(AF_INET, &a, $0, socklen_t(INET_ADDRSTRLEN)) != nil }
      }
      guard ok else { return nil }
      return String(decoding: buf.prefix { $0 != 0 }, as: UTF8.self)
    }
  }

  static func isDenied(_ code: DNSServiceErrorType) -> Bool { Int(code) == kDNSServiceErr_PolicyDenied }

  // A name taskbox advertises: a Mac's LocalHostName, one DNS label of ASCII letters, digits and hyphens, or one
  // macOS renamed on a conflict, "name (2)" (bonjour.ts isInstanceName). Any other is a look-alike, never listed.
  static func isName(_ s: String) -> Bool {
    guard let open = s.range(of: " (", options: .backwards), s.hasSuffix(")") else { return isLabel(s) }
    let n = s[open.upperBound..<s.index(before: s.endIndex)]
    guard (1...3).contains(n.count), n.first != "0", n != "1", n.allSatisfy({ $0.isASCII && $0.isNumber }) else { return false }
    return isLabel(String(s[..<open.lowerBound]))
  }

  static func isLabel(_ s: String) -> Bool {
    let u = Array(s.utf8)
    guard (1...63).contains(u.count), u.first != UInt8(ascii: "-"), u.last != UInt8(ascii: "-") else { return false }
    return u.allSatisfy { (0x30...0x39).contains($0) || (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) || $0 == UInt8(ascii: "-") }
  }

  private static func json(_ v: [String: Any]) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys]), let s = String(data: d, encoding: .utf8) else { return "{}" }
    return s
  }
}

// What dns_sd's callbacks reach: a resolve by a number, never by a pointer to it. A callback dns_sd had already
// queued on the main queue when its resolve was cancelled finds no resolve and does nothing, so nothing is used
// after it is freed, whenever the deallocation runs (dns_sd.h promises no callback after DNSServiceRefDeallocate
// returns, not before it is called).
@MainActor
enum BonjourLive {
  private static var next = 0
  private static var live: [Int: AnyObject] = [:]
  static func add(_ o: AnyObject) -> UnsafeMutableRawPointer {
    next += 1
    live[next] = o
    return UnsafeMutableRawPointer(bitPattern: next)!
  }
  static func get<T: AnyObject>(_ ctx: UnsafeMutableRawPointer?) -> T? {
    guard let ctx else { return nil }
    return live[Int(bitPattern: ctx)] as? T
  }
  static func remove(_ ctx: UnsafeMutableRawPointer) { live[Int(bitPattern: ctx)] = nil }
  static var count: Int { live.count }
}

// One service found on one interface: resolved to its host and port, then that host to its IPv4 addresses there.
// The resolve ends at its first answer, as dns_sd.h asks of DNSServiceResolve; the address query stays, so an
// address change still shows. Its dns_sd references live on the main queue, as DNSServiceSetDispatchQueue
// requires, and are deallocated there.
@MainActor
final class BonjourResolve {
  let name: String
  let interface: UInt32
  private var resolveRef: DNSServiceRef?
  private var addrRef: DNSServiceRef?
  private var port = 0
  private var addresses: [String] = []
  private var ctx: UnsafeMutableRawPointer?

  init?(name: String, type: String, domain: String, interface: UInt32) {
    self.name = name
    self.interface = interface
    let ctx = BonjourLive.add(self)
    self.ctx = ctx
    let err = DNSServiceResolve(&resolveRef, 0, interface, name, type, domain, { _, _, index, code, _, host, port, _, _, ctx in
      guard let host else { return }
      let h = String(cString: host)
      let p = Int(UInt16(bigEndian: port))
      MainActor.assumeIsolated { (BonjourLive.get(ctx) as BonjourResolve?)?.resolved(code: code, host: h, port: p, index: index) }
    }, ctx)
    guard err == kDNSServiceErr_NoError, let r = resolveRef else {
      BonjourLive.remove(ctx)
      return nil
    }
    DNSServiceSetDispatchQueue(r, DispatchQueue.main)
  }

  private func resolved(code: DNSServiceErrorType, host: String, port: Int, index: UInt32) {
    guard code == kDNSServiceErr_NoError else { return BonjourHelper.say(BonjourHelper.problem(code)) }
    guard addrRef == nil, let ctx else { return }
    self.port = port
    // The desired result is here: the resolve ends, once this callback has returned.
    if let r = resolveRef { DispatchQueue.main.async { DNSServiceRefDeallocate(r) } }
    resolveRef = nil
    let err = DNSServiceGetAddrInfo(&addrRef, 0, index, DNSServiceProtocol(kDNSServiceProtocol_IPv4), host, { _, flags, _, code, _, address, _, ctx in
      let ip = code == kDNSServiceErr_NoError ? address.flatMap(BonjourLine.ipv4) : nil
      let more = flags & DNSServiceFlags(kDNSServiceFlagsMoreComing) != 0
      let added = flags & DNSServiceFlags(kDNSServiceFlagsAdd) != 0
      MainActor.assumeIsolated { (BonjourLive.get(ctx) as BonjourResolve?)?.address(ip, added: added, more: more) }
    }, ctx)
    guard err == kDNSServiceErr_NoError, let a = addrRef else {
      addrRef = nil
      return BonjourHelper.say(BonjourHelper.problem(err))
    }
    DNSServiceSetDispatchQueue(a, DispatchQueue.main)
  }

  private func address(_ ip: String?, added: Bool, more: Bool) {
    if let ip {
      if added, !addresses.contains(ip) { addresses.append(ip) }
      if !added { addresses.removeAll { $0 == ip } }
    }
    guard !more else { return }
    BonjourHelper.update(name, interface, addresses: addresses, port: port)
  }

  // On the main queue, never from this resolve's own callback (NWBrowser's handler calls it): its references end
  // now, and a callback already queued finds nothing (BonjourLive).
  func cancel() {
    if let ctx { BonjourLive.remove(ctx) }
    ctx = nil
    if let a = addrRef { DNSServiceRefDeallocate(a) }
    if let r = resolveRef { DNSServiceRefDeallocate(r) }
    addrRef = nil
    resolveRef = nil
  }
}

@MainActor
enum BonjourHelper {
  nonisolated static let arg = "--bonjour"
  static let lifetime: Double = 600 // at most; the background process starts it again while it is wanted
  static let most = 128 // adverts resolved at once (bonjour.ts BONJOUR_HELD): when full, the oldest goes for the newest

  private static var adverts: [DNSServiceRef] = []
  private static var browser: NWBrowser?
  // Each Mac by name, then by the interface it was seen on: kept while any interface still sees it.
  private static var found: [String: [UInt32: BonjourResolve]] = [:]
  private static var order: [String] = [] // names in found, oldest first
  private static var heard: [String: [UInt32: (addresses: [String], port: Int)]] = [:]
  private static var said: [String: String] = [:]
  private static var input: DispatchSourceRead?
  private static var deniedSaid = false

  // One line; never an empty one.
  static func say(_ line: String) {
    guard !line.isEmpty else { return }
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }

  // "" once Local Network's refusal is said: it is said once.
  static func problem(_ code: DNSServiceErrorType) -> String {
    if BonjourLine.isDenied(code) {
      if deniedSaid { return "" }
      deniedSaid = true
      return BonjourLine.denied
    }
    return BonjourLine.failed("dns_sd \(code)")
  }

  // What one interface's resolve heard: the Mac's line, from every interface that sees it, when it changes.
  static func update(_ name: String, _ interface: UInt32, addresses: [String], port: Int) {
    heard[name, default: [:]][interface] = (addresses, port)
    tell(name)
  }

  private static func tell(_ name: String) {
    let all = (heard[name] ?? [:]).sorted { $0.key < $1.key }.map(\.value)
    let addresses = all.flatMap(\.addresses).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
    let line = addresses.isEmpty ? BonjourLine.lost(name) : BonjourLine.found(name, addresses, all.first { !$0.addresses.isEmpty }?.port ?? 0)
    if said[name] == line { return }
    if addresses.isEmpty && said[name] == nil { return }
    said[name] = addresses.isEmpty ? nil : line
    say(line)
  }

  static func run(_ argv: [String]) -> Never {
    guard let a = BonjourLine.args(argv) else { exit(2) }
    signal(SIGPIPE, SIG_DFL)
    // Ends with the background process: its end of the pipe closes, and the read sees nothing.
    let src = DispatchSource.makeReadSource(fileDescriptor: 0, queue: .main)
    src.setEventHandler {
      var b = [UInt8](repeating: 0, count: 256)
      if read(0, &b, b.count) <= 0 { exit(0) }
    }
    src.resume()
    input = src
    DispatchQueue.main.asyncAfter(deadline: .now() + lifetime) { exit(0) }
    advertise(a.name, a.port, a.interfaces)
    browse()
    dispatchMain()
  }

  private static func advertise(_ name: String, _ port: UInt16, _ interfaces: [String]) {
    let indexes = interfaces.map { if_nametoindex($0) }.filter { $0 != 0 }
    guard !indexes.isEmpty else { return say(BonjourLine.failed("no interface")) }
    for index in indexes {
      var ref: DNSServiceRef?
      let err = BonjourLine.txt.withUnsafeBytes { txt in
        DNSServiceRegister(&ref, 0, index, name, BonjourLine.service, nil, nil, port.bigEndian, UInt16(txt.count), txt.baseAddress, { _, _, code, _, _, _, _ in
          guard code != kDNSServiceErr_NoError else { return }
          MainActor.assumeIsolated { BonjourHelper.say(BonjourHelper.problem(code)) }
        }, nil)
      }
      guard err == kDNSServiceErr_NoError, let r = ref else {
        say(problem(err))
        continue
      }
      DNSServiceSetDispatchQueue(r, DispatchQueue.main)
      adverts.append(r)
    }
  }

  private static func browse() {
    let b = NWBrowser(for: .bonjour(type: BonjourLine.service, domain: "local."), using: .tcp)
    b.stateUpdateHandler = { state in
      MainActor.assumeIsolated {
        switch state {
        case let .waiting(e), let .failed(e):
          if case let .dns(code) = e { say(problem(code)) } else { say(BonjourLine.failed(e.debugDescription)) }
        default: break
        }
      }
    }
    b.browseResultsChangedHandler = { _, changes in
      MainActor.assumeIsolated {
        for c in changes {
          switch c {
          case let .added(r): add(r)
          case let .removed(r): remove(r)
          case let .changed(old, new, _): remove(old); add(new)
          default: break
          }
        }
      }
    }
    b.start(queue: .main)
    browser = b
  }

  // A result by its service name and the interface it was seen on. A name that isn't one taskbox advertises
  // (BonjourLine.isName) is never resolved, nor one past the most held.
  private static func add(_ r: NWBrowser.Result) {
    guard case let .service(name, type, domain, _) = r.endpoint, BonjourLine.isName(name) else { return }
    let index = indexOf(r)
    if found[name] == nil, found.count >= most, let oldest = order.first { drop(oldest) }
    found[name]?[index]?.cancel()
    if found[name] == nil { order.append(name) }
    found[name, default: [:]][index] = BonjourResolve(name: name, type: type, domain: domain, interface: index)
    if found[name]?.isEmpty == true { found[name] = nil; order.removeAll { $0 == name } }
  }

  // Every interface's resolve of name ends, and the background process hears it is lost.
  private static func drop(_ name: String) {
    for r in (found[name] ?? [:]).values { r.cancel() }
    found[name] = nil
    heard[name] = nil
    order.removeAll { $0 == name }
    tell(name)
  }

  // Gone from one interface: lost only once no interface sees it.
  private static func remove(_ r: NWBrowser.Result) {
    guard case let .service(name, _, _, _) = r.endpoint else { return }
    let index = indexOf(r)
    found[name]?.removeValue(forKey: index)?.cancel()
    heard[name]?.removeValue(forKey: index)
    if found[name]?.isEmpty == true { found[name] = nil; heard[name] = nil; order.removeAll { $0 == name } }
    tell(name)
  }

  private static func indexOf(_ r: NWBrowser.Result) -> UInt32 {
    guard case let .service(_, _, _, interface) = r.endpoint else { return 0 }
    return UInt32(interface?.index ?? r.interfaces.first?.index ?? 0)
  }
}
