// One person ask at a time for each action (app/Sources/OneAsk.swift): two asks for the same yes at once raise
// one Touch ID sheet and both take its answer; an ask for the same action about something else waits for the
// sheet on screen, then asks; another action asks at once. The ask here is a stand-in that counts and waits.
import { describe, expect, test } from "bun:test";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const main = `import Foundation

@MainActor final class Sheets {
  var shown = 0
  var open = 0
  var most = 0
  // A sheet on screen until the person answers, a moment later; its answer names which ask it was.
  func ask(_ answer: String) async -> String {
    shown += 1
    open += 1
    most = max(most, open)
    try? await Task.sleep(nanoseconds: 150_000_000)
    open -= 1
    return answer
  }
}

@MainActor func scenario(_ name: String, _ asks: [(action: String, id: String)]) async {
  let one = OneAsk<String>()
  let sheets = Sheets()
  var tasks: [Task<String, Never>] = []
  for i in asks.indices {
    let action = asks[i].action
    let id = asks[i].id
    tasks.append(Task { @MainActor in
      try? await Task.sleep(nanoseconds: UInt64(i) * 10_000_000)
      return await one.run(action, id: id) { await sheets.ask("\\(action)/\\(id)#\\(i)") }
    })
  }
  var answers: [String] = []
  for t in tasks { answers.append(await t.value) }
  print(name, "shown=\\(sheets.shown)", "atOnce=\\(sheets.most)", answers.sorted().joined(separator: ","))
}

await scenario("same", [("remove mac-a", "mac-a"), ("remove mac-a", "mac-a"), ("remove mac-a", "mac-a")])
await scenario("other-id", [("remove mac-a", "mac-a"), ("remove mac-a", "mac-a;everything")])
await scenario("other-action", [("remove mac-a", "mac-a"), ("hand-over", "")])
// Once an ask has ended, the next is a new one.
let one = OneAsk<Int>()
var n = 0
for _ in 0..<2 { _ = await one.run("remove mac-a", id: "mac-a") { n += 1; return n } }
print("after", n)
`;

describe.skipIf(!SWIFTC)("one person ask at a time", () => {
  test("the same yes asks once and both take its answer; something else waits its turn; another action doesn't wait", async () => {
    const dir = tmp("one-ask-");
    const { bin, warnings } = await buildSwift({ dir, name: "one-ask", sources: [source("OneAsk.swift")], main });
    expect(warnings).toBe("");
    const out = (await run([bin], { timeoutMs: 30_000 })).stdout.trim().split("\n");
    expect(out).toEqual([
      "same shown=1 atOnce=1 remove mac-a/mac-a#0,remove mac-a/mac-a#0,remove mac-a/mac-a#0",
      "other-id shown=2 atOnce=1 remove mac-a/mac-a#0,remove mac-a/mac-a;everything#1",
      "other-action shown=2 atOnce=2 hand-over/#1,remove mac-a/mac-a#0",
      "after 2",
    ]);
  }, 120_000);
});
