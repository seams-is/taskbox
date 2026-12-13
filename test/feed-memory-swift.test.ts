// The app's watch (Feed.follow) reads the background process's answers for the app's whole life, on a thread of
// its own that never returns. Each answer goes through Plain.line (Foundation's JSON and regex), which leaves
// autoreleased objects behind; a thread's own pool drains only when the thread ends, so unless each answer is read
// in a pool of its own, every answer stays in memory. Here a fake background process sends the same answer
// many times to Agent.exchange on such a thread, and the heap must stay flat.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { forceRemove, tmp } from "./tmpclean.ts";

const main = `import Foundation
import Darwin

func inUse() -> Int {
  var s = malloc_statistics_t()
  malloc_zone_statistics(nil, &s)
  return s.size_in_use
}

// An answer the size of a busy Mac's snapshot: many small strings, as the view has.
let rows = (0..<400).map { ["id": "job-\\($0)", "text": "step \\($0): building the thing on mac-\\($0 % 7)", "state": "running"] }
let answer = try! JSONSerialization.data(withJSONObject: ["view": ["items": rows], "name": "mac-a"]) + [0x0A]
let lines = Int(CommandLine.arguments[1])!

// The fake background process: takes the request, then writes the same answer again and again.
let path = Agent.socketPath
unlink(path)
let server = socket(AF_UNIX, SOCK_STREAM, 0)
var addr = sockaddr_un()
addr.sun_family = sa_family_t(AF_UNIX)
withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: Array(path.utf8)) }
_ = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
listen(server, 1)
Thread.detachNewThread {
  let fd = accept(server, nil, nil)
  var one = [UInt8](repeating: 0, count: 1)
  while read(fd, &one, 1) == 1, one[0] != 0x0A {}
  answer.withUnsafeBytes { raw in
    for _ in 0..<lines {
      var sent = 0
      while sent < raw.count { sent += write(fd, raw.baseAddress! + sent, raw.count - sent) }
    }
  }
  close(fd)
}

// The app's watch: a thread that never ends while it reads.
let done = DispatchSemaphore(value: 0)
nonisolated(unsafe) var before = 0
nonisolated(unsafe) var after = 0
nonisolated(unsafe) var seen = 0
Thread.detachNewThread {
  try! Agent.exchange(try! JSONSerialization.data(withJSONObject: ["op": "watch"])) { line in
    seen += 1
    if seen == 20 { before = inUse() }
    return true
  }
  after = inUse()
  done.signal()
  Thread.sleep(forTimeInterval: 3600)
}
done.wait()
print(seen, (after - before) / 1_000_000)
`;

describe.skipIf(!SWIFTC)("the app's watch", () => {
  test("reading answer after answer on a thread that never ends keeps the heap flat", async () => {
    const dir = tmp("feed-mem-");
    const { bin, warnings } = await buildSwift({
      dir,
      name: "feed-memory",
      sources: ["Agent.swift", "Plain.swift", "Placement.swift", "Models.swift", "Copy.swift"].map(source),
      main,
    });
    expect(warnings).toBe("");
    const short = mkdtempSync("/tmp/wk-feed-"); // short: the socket's path has a length limit
    const r = await run([bin, "1000"], { env: { ...process.env, WORKSHOP_SOCKET: join(short, "s") }, timeoutMs: 60_000 }).finally(() => forceRemove(short));
    expect(r.code).toBe(0);
    const [seen, grewMB] = r.stdout.trim().split(" ").map(Number);
    expect(seen).toBe(1000);
    // About 40 KB an answer: kept, 1,000 answers would be well over 100 MB.
    expect(grewMB).toBeLessThan(10);
  }, 120_000);
});
