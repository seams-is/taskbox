// The app's Copy command button (app/Sources/AdminCommand.swift): it finds the one sudo command in the notice an
// admin-waiting Mac sends, word for word as src/engine/view.ts words it, and nothing in text that has none.
import { describe, expect, test } from "bun:test";
import { say } from "../src/copy/copy.ts";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

const command = say("check.admin-old-command", { version: "4.0.0-rc.6", account: "builder" });
const notice = say("check.admin-old", { version: "4.0.0-rc.6", account: "builder", mac: "the-box", command });

const main = `import Foundation
let text = CommandLine.arguments[1]
print(AdminCommand.find(in: text) ?? "none")
`;

describe.skipIf(!SWIFTC)("Copy command", () => {
  test("finds the command in the notice, and none where there is none", async () => {
    const { bin, warnings } = await buildSwift({ dir: tmp("admin-command-"), name: "admin-command", sources: [source("AdminCommand.swift")], main });
    expect(warnings).toBe("");
    expect((await run([bin, notice], { timeoutMs: 30_000 })).stdout.trim()).toBe(command);
    expect((await run([bin, "Nothing to run here"], { timeoutMs: 30_000 })).stdout.trim()).toBe("none");
  }, 120_000);
});
