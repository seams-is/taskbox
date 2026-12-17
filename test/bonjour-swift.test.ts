// The app's Bonjour helper (app/Sources/Bonjour.swift), its pure part only: the lines it writes are the ones the
// background process reads (src/shell/bonjour.ts eventOf), never an empty one; its arguments, the names it takes,
// its TXT record and IPv4 text. Nothing here
// advertises, browses or resolves: no Bonjour and no Local Network on this Mac.
import { describe, expect, test } from "bun:test";
import { eventOf } from "../src/shell/bonjour.ts";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const MAIN = `import Foundation
import Network
import dnssd

// say() writes straight to the pipe: print() too, so the lines come in order.
setvbuf(stdout, nil, _IONBF, 0)
print(BonjourLine.found("mac-b", ["192.168.1.30", "10.0.0.9"], 47821))
print(BonjourLine.lost("mac-b"))
print(BonjourLine.denied)
print(BonjourLine.failed("dns_sd -65537"))
print(BonjourLine.isDenied(DNSServiceErrorType(kDNSServiceErr_PolicyDenied)), BonjourLine.isDenied(0))
print(BonjourLine.txt.map(String.init).joined(separator: ","))
for argv in [["Taskbox", "--bonjour", "mac-a", "47821", "en0", "en1"], ["Taskbox", "--bonjour", "mac-a", "47821"], ["Taskbox", "--bonjour", "", "47821", "en0"], ["Taskbox", "--bonjour", "mac-a", "0", "en0"], ["Taskbox", "--bonjour", "mac-a", "99999", "en0"]] {
  if let a = BonjourLine.args(argv) { print("args", a.name, a.port, a.interfaces.joined(separator: ",")) } else { print("args nil") }
}
var v4 = sockaddr_in()
v4.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
v4.sin_family = sa_family_t(AF_INET)
inet_pton(AF_INET, "192.168.1.30", &v4.sin_addr)
var v6 = sockaddr_in6()
v6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
v6.sin6_family = sa_family_t(AF_INET6)
let a = withUnsafePointer(to: &v4) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { BonjourLine.ipv4($0) } }
let b = withUnsafePointer(to: &v6) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { BonjourLine.ipv4($0) } }
print(a ?? "nil", b ?? "nil")
print(["mac-b", "Mac-Studio", "Mac-Studio\u{200B}", "M\u{0430}c", "mac b", "-mac", String(repeating: "x", count: 64), "mac-b (2)", "mac-b (12)", "mac-b (1)", "mac-b (02)", "mac-b (2) (3)", "mac-b(2)", "mac-b (\u{0662})"].map { BonjourLine.isName($0) ? "y" : "n" }.joined())
// No empty line: a problem already said comes back "", and say() writes nothing for it.
MainActor.assumeIsolated {
  BonjourHelper.say("")
  BonjourHelper.say(BonjourHelper.problem(DNSServiceErrorType(kDNSServiceErr_PolicyDenied)))
  BonjourHelper.say(BonjourHelper.problem(DNSServiceErrorType(kDNSServiceErr_PolicyDenied)))
}
// A callback dns_sd had queued before its resolve was cancelled finds nothing: the resolve is reached by number.
final class Probe { var hits = 0 }
MainActor.assumeIsolated {
  let p = Probe()
  let ctx = BonjourLive.add(p)
  print((BonjourLive.get(ctx) as Probe?) === p, BonjourLive.count)
  DispatchQueue.main.async {
    MainActor.assumeIsolated {
      (BonjourLive.get(ctx) as Probe?)?.hits += 1
      print("queued", p.hits, BonjourLive.count)
      print("end")
      exit(0)
    }
  }
  BonjourLive.remove(ctx) // cancel, before the queued callback runs
}
dispatchMain()
`;

describe.skipIf(!SWIFTC)("the app's Bonjour helper, its lines", () => {
  test("writes what the background process reads; takes only a name, a port and interfaces; IPv4 only", async () => {
    const { bin, warnings } = await buildSwift({ dir: tmp("bonjour-swift-"), name: "bonjour", main: MAIN, sources: [source("Bonjour.swift")] });
    expect(warnings).not.toContain("Bonjour.swift");
    const r = await run([bin], { timeoutMs: 20_000 });
    expect(r.code).toBe(0);
    const raw = r.stdout.split("\n");
    expect(raw.slice(0, -1).filter((l) => l === "")).toEqual([]);
    const lines = raw.slice(0, -1);
    expect(lines.slice(0, 4).map(eventOf)).toEqual([{ found: "mac-b", addresses: ["192.168.1.30", "10.0.0.9"], port: 47821 }, { lost: "mac-b" }, { denied: true }, { failed: "dns_sd -65537" }]);
    expect(lines.slice(4)).toEqual(["true false", "3,118,61,49", "args mac-a 47821 en0,en1", "args nil", "args nil", "args nil", "args nil", "192.168.1.30 nil", "yynnnnnyynnnnn", '{"denied":true}', "true 1", "queued 0 0", "end"]);
  }, 120_000);
});
