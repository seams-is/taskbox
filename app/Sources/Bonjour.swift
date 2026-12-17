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
    guard !name.isEmpty, name.utf8.count <= 63, let port = UInt16(argv[i + 2]), port > 0 else { return nil }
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

  private static func json(_ v: [String: Any]) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys]), let s = String(data: d, encoding: .utf8) else { return "{}" }
    return s
  }
}

// One service found: resolved to its host and port, then that host to its IPv4 addresses on the interface it was
// found on. Its dns_sd references live on the main queue, as DNSServiceSetDispatchQueue requires, until it goes.
@MainActor
final class BonjourResolve {
  let name: String
  let interface: UInt32
  private var resolveRef: DNSServiceRef?
  private var addrRef: DNSServiceRef?
  private var port = 0
  private var addresses: [String] = []
  private var said = ""

  init?(name: String, type: String, domain: String, interface: UInt32) {
    self.name = name
    self.interface = interface
    let ctx = Unmanaged.passUnretained(self).toOpaque()
    let err = DNSServiceResolve(&resolveRef, 0, interface, name, type, domain, { _, _, index, code, _, host, port, _, _, ctx in
      guard let ctx, let host else { return }
      let me = Unmanaged<BonjourResolve>.fromOpaque(ctx).takeUnretainedValue()
      let h = String(cString: host)
      MainActor.assumeIsolated { me.resolved(code: code, host: h, port: Int(UInt16(bigEndian: port)), index: index) }
    }, ctx)
    guard err == kDNSServiceErr_NoError, let r = resolveRef else { return nil }
    DNSServiceSetDispatchQueue(r, DispatchQueue.main)
  }

  private func resolved(code: DNSServiceErrorType, host: String, port: Int, index: UInt32) {
    guard code == kDNSServiceErr_NoError else { return BonjourHelper.say(BonjourHelper.problem(code)) }
    self.port = port
    if let a = addrRef { DNSServiceRefDeallocate(a) }
    addrRef = nil
    addresses = []
    let ctx = Unmanaged.passUnretained(self).toOpaque()
    let err = DNSServiceGetAddrInfo(&addrRef, 0, index, DNSServiceProtocol(kDNSServiceProtocol_IPv4), host, { _, flags, _, code, _, address, _, ctx in
      guard let ctx else { return }
      let me = Unmanaged<BonjourResolve>.fromOpaque(ctx).takeUnretainedValue()
      let ip = code == kDNSServiceErr_NoError ? address.flatMap(BonjourLine.ipv4) : nil
      let more = flags & DNSServiceFlags(kDNSServiceFlagsMoreComing) != 0
      let added = flags & DNSServiceFlags(kDNSServiceFlagsAdd) != 0
      MainActor.assumeIsolated { me.address(ip, added: added, more: more) }
    }, ctx)
    guard err == kDNSServiceErr_NoError, let a = addrRef else { return BonjourHelper.say(BonjourHelper.problem(err)) }
    DNSServiceSetDispatchQueue(a, DispatchQueue.main)
  }

  private func address(_ ip: String?, added: Bool, more: Bool) {
    if let ip {
      if added, !addresses.contains(ip) { addresses.append(ip) }
      if !added { addresses.removeAll { $0 == ip } }
    }
    guard !more else { return }
    let line = addresses.isEmpty ? BonjourLine.lost(name) : BonjourLine.found(name, addresses, port)
    if line != said { said = line; BonjourHelper.say(line) }
  }

  func cancel() {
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

  private static var adverts: [DNSServiceRef] = []
  private static var browser: NWBrowser?
  private static var found: [String: BonjourResolve] = [:]
  private static var input: DispatchSourceRead?
  private static var deniedSaid = false

  static func say(_ line: String) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }

  static func problem(_ code: DNSServiceErrorType) -> String {
    if BonjourLine.isDenied(code) {
      if deniedSaid { return "" }
      deniedSaid = true
      return BonjourLine.denied
    }
    return BonjourLine.failed("dns_sd \(code)")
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
          MainActor.assumeIsolated { let l = BonjourHelper.problem(code); if !l.isEmpty { BonjourHelper.say(l) } }
        }, nil)
      }
      guard err == kDNSServiceErr_NoError, let r = ref else {
        let l = problem(err)
        if !l.isEmpty { say(l) }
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
          if case let .dns(code) = e { let l = problem(code); if !l.isEmpty { say(l) } } else { say(BonjourLine.failed(e.debugDescription)) }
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

  // A result by its service name, resolved on the interface it was seen on. A Mac on Wi-Fi and Ethernet shows on
  // both: the last one seen is kept, and it is lost only when that one goes.
  private static func add(_ r: NWBrowser.Result) {
    guard case let .service(name, type, domain, _) = r.endpoint else { return }
    let index = indexOf(r)
    found[name]?.cancel()
    found[name] = BonjourResolve(name: name, type: type, domain: domain, interface: index)
  }

  private static func remove(_ r: NWBrowser.Result) {
    guard case let .service(name, _, _, _) = r.endpoint, let f = found[name], f.interface == indexOf(r) else { return }
    found[name] = nil
    f.cancel()
    say(BonjourLine.lost(name))
  }

  private static func indexOf(_ r: NWBrowser.Result) -> UInt32 {
    guard case let .service(_, _, _, interface) = r.endpoint else { return 0 }
    return UInt32(interface?.index ?? r.interfaces.first?.index ?? 0)
  }
}
