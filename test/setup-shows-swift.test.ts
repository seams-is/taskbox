// The setup window beside the live feed (app/Sources/SetupShows.swift, SetupView.swift): a setup pass the
// background process didn't answer never shows under "Workshop is set up on this Mac", and gives way to the feed's
// next answer. And what that failure says (Agent.ask): which process didn't answer and what to do, not macOS's
// "No such file or directory".
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { say } from "../src/copy/copy.ts";
import { appSources, buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const short = mkdtempSync("/tmp/wk-setup-"); // short: the socket's path has a length limit
afterAll(() => rmSync(short, { recursive: true, force: true }));

describe.skipIf(!SWIFTC)("the setup window's problem line", () => {
  test("shows a failed pass only while this Mac isn't set up; a fresh answer clears or asks again", async () => {
    const { bin, warnings } = await buildSwift({
      dir: tmp("setup-shows-"),
      name: "shows",
      sources: [source("SetupShows.swift")],
      main: `for i in ["installed", "updating", "setting-up", "not-installed"] { print(i, SetupShows.setUp(i)) }
print("nil", SetupShows.setUp(nil))
print(SetupShows.problem(setUp: true, ok: false, why: "down") ?? "-")
print(SetupShows.problem(setUp: false, ok: false, why: "down") ?? "-")
print(SetupShows.problem(setUp: false, ok: true, why: nil) ?? "-")
for (s, u, b) in [(true, true, false), (false, true, false), (false, true, true), (true, false, false), (false, false, false)] {
  print(SetupShows.next(setUp: s, unreachable: u, busy: b))
}
`,
    });
    expect(warnings).toBe("");
    const r = await run([bin]);
    expect(r.stdout.trim().split("\n")).toEqual([
      "installed true",
      "updating true",
      "setting-up false",
      "not-installed false",
      "nil false",
      "-",
      "down",
      "-",
      "clear",
      "again",
      "keep",
      "keep",
      "keep",
    ]);
  }, 120_000);

  test("a background process that isn't there: says so, with what to do, and marks the answer unreachable", async () => {
    const dir = tmp("setup-ask-");
    const { bin } = await buildSwift({
      dir,
      name: "ask",
      app: true,
      sources: appSources(),
      main: `import Foundation
@main struct Harness {
  @MainActor static func main() async {
    let r = await Agent.ask(["op": "setup"])
    print(r.ok, r.unreachable ?? false)
    print(r.why ?? "-")
  }
}
`,
    });
    const socket = join(short, "none.sock");
    const r = await run([bin], { env: { ...process.env, WORKSHOP_SOCKET: socket }, timeoutMs: 30_000 });
    expect(r.stdout.trim().split("\n")).toEqual(["false true", say("app.agent.not-answering", { why: say("app.feed.not-running"), path: r.stdout.match(/its log is (.*)\.$/m)?.[1] ?? "?" })]);
    expect(r.stdout).not.toContain("No such file or directory");
  }, 240_000);
});
