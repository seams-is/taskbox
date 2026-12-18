// Cancelling the task that waits on Agent.ask closes its socket (app/Sources/Agent.swift Cut), so the background
// process sees the close and stops what it was doing for it: Add a Mac's Local Network wait ends when its view
// is cancelled. A fake background process takes the request and says nothing; it must see the socket close.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { forceRemove, tmp } from "./tmpclean.ts";

const main = `import Foundation
import Darwin

let path = Agent.socketPath
unlink(path)
let server = socket(AF_UNIX, SOCK_STREAM, 0)
var addr = sockaddr_un()
addr.sun_family = sa_family_t(AF_UNIX)
withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: Array(path.utf8)) }
_ = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
listen(server, 1)

nonisolated(unsafe) var closed = false
Thread.detachNewThread {
  let fd = accept(server, nil, nil)
  var one = [UInt8](repeating: 0, count: 1)
  while read(fd, &one, 1) == 1, one[0] != 0x0A {}
  // Then nothing is said, until the other end closes: read returns 0.
  while read(fd, &one, 1) > 0 {}
  print("server saw the socket close")
  closed = true
}

let task = Task { @MainActor in await Agent.ask(["op": "pair-wait"]) }
try? await Task.sleep(nanoseconds: 300_000_000)
task.cancel()
let r = await task.value
print("ask ended", r.ok == true ? "ok" : "not ok")
for _ in 0..<100 where !closed { try? await Task.sleep(nanoseconds: 100_000_000) }
print(closed ? "closed" : "still open")
`;

describe.skipIf(!SWIFTC)("Agent.ask", () => {
  test("cancelling its task closes the socket at once, not at the 120 s timeout", async () => {
    const { bin, warnings } = await buildSwift({
      dir: tmp("agent-cancel-"),
      name: "agent-cancel",
      sources: ["Agent.swift", "Plain.swift", "Placement.swift", "Models.swift", "Copy.swift"].map(source),
      main,
    });
    expect(warnings).toBe("");
    const short = mkdtempSync("/tmp/tb-cancel-"); // short: the socket's path has a length limit
    const r = await run([bin], { env: { ...process.env, TASKBOX_SOCKET: join(short, "s") }, timeoutMs: 60_000 }).finally(() => forceRemove(short));
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n").sort()).toEqual(["ask ended not ok", "closed", "server saw the socket close"]);
  }, 120_000);
});
