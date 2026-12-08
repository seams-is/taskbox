// Setup opens once at launch on a Mac that isn't set up (app/Sources/OfferSetup.swift), whichever comes first: the
// agent's first answer or the menu bar icon drawn. Never on a Mac that is set up, and never a second time.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "offer-setup-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Each case: the install state before the view is drawn, then the ones the agent sends after, each once settled.
const harness = `import AppKit
import Observation
import SwiftUI

@MainActor @Observable final class Model { var install: String? = nil }

struct Icon: View {
  let model: Model
  let opened: () -> Void
  var body: some View { Image(systemName: "shippingbox").modifier(OfferSetup(install: model.install, open: opened)) }
}

@MainActor func run(_ cases: [(String, String?, [String?])]) {
  guard let (name, before, after) = cases.first else { exit(0) }
  OfferSetup.offered = false
  let model = Model()
  model.install = before
  var opens = 0
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 40, height: 40), styleMask: [.borderless], backing: .buffered, defer: false)
  window.contentView = NSHostingView(rootView: Icon(model: model) { opens += 1 })
  window.orderFrontRegardless()
  func next(_ rest: [String?]) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
      guard let v = rest.first else {
        print(name, opens)
        window.orderOut(nil)
        run(Array(cases.dropFirst()))
        return
      }
      model.install = v
      next(Array(rest.dropFirst()))
    }
  }
  next(after)
}

@main struct Harness {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    setvbuf(stdout, nil, _IOLBF, 0)
    DispatchQueue.global().asyncAfter(deadline: .now() + 60) { print("gave up after 60 s"); exit(3) }
    DispatchQueue.main.async {
      run([
        ("answer-first", "fresh", []),
        ("icon-first", nil, ["fresh"]),
        ("set-up", "installed", []),
        ("set-up-later", nil, ["installed"]),
        ("once", "fresh", ["setting-up", "fresh"]),
        ("after-set-up", nil, ["installed", "fresh"]),
      ])
    }
    app.run()
  }
}
`;

describe.skipIf(!swiftc)("setup at launch", () => {
  test("opens once on a Mac that isn't set up, whether the agent answers before the icon is drawn or after", () => {
    writeFileSync(join(dir, "main.swift"), harness);
    const bin = join(dir, "offer");
    const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-parse-as-library", "-swift-version", "6", "-target", "arm64-apple-macos26.0", "-o", bin, join(import.meta.dir, "..", "app", "Sources", "OfferSetup.swift"), join(dir, "main.swift")]);
    expect(built.stderr.toString()).not.toContain("error:");
    const run = Bun.spawnSync([bin], { timeout: 90_000 });
    expect(run.stdout.toString().trim().split("\n")).toEqual(["answer-first 1", "icon-first 1", "set-up 0", "set-up-later 0", "once 1", "after-set-up 0"]);
  }, 120_000);
});
