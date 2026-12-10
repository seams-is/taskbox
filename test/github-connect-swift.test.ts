// The menu's Connect GitHub (app/Sources/MenuContent.swift GithubConnect): its button, pressed with the org given,
// sends the same connect-github command taskbox connect github sends, through the agent's local socket, for this
// Mac only; with no org it sends nothing; and the engine's refusal comes back as the answer the menu shows.
import { afterAll, expect, test } from "bun:test";
import { describeOnScreen } from "./ui-gate.ts";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listen } from "../src/shell/socket.ts";

const dir = mkdtempSync("/tmp/tb-gh-"); // short: the socket's path has a length limit
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Draws GithubConnect in a window on no screen, clicks its button,
// once with an org and once with none, then sends a refused org straight through, printing what came back.
const harness = `import AppKit
import SwiftUI

@MainActor func field(_ v: NSView) -> NSTextField? {
  if let t = v as? NSTextField, t.isEditable { return t }
  for c in v.subviews { if let t = field(c) { return t } }
  return nil
}

// The button sits just right of the org's field: clicked there as a person would, with a mouse down and up.
@MainActor func press(org: String) -> Bool {
  let row = HStack { GithubConnect(action: "Connect GitHub", org: org, act: { send in Task { @MainActor in _ = await send() } }); Spacer() }
    .padding(14).frame(width: 360)
  let view = NSHostingView(rootView: row)
  view.frame.size = view.fittingSize
  let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
  window.contentView = view
  window.setFrameOrigin(NSPoint(x: -10000, y: -10000)) // on no screen: drawn and clicked, never seen
  window.orderFrontRegardless()
  view.layoutSubtreeIfNeeded()
  RunLoop.main.run(until: Date().addingTimeInterval(0.5))
  guard let tf = field(view) else { return false }
  let f = tf.convert(tf.bounds, to: nil)
  let event = { (type: NSEvent.EventType, p: NSPoint) in NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)! }
  // A click on nothing first: on CI the window's first click only brings it forward.
  for t in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { window.sendEvent(event(t, NSPoint(x: 2, y: 2))) }
  RunLoop.main.run(until: Date().addingTimeInterval(0.3))
  let p = NSPoint(x: f.maxX + 30, y: f.midY)
  let up = event(.leftMouseUp, p)
  nonisolated(unsafe) let queued = up
  Thread.detachNewThread { Thread.sleep(forTimeInterval: 0.2); NSApp.postEvent(queued, atStart: false) }
  window.sendEvent(event(.leftMouseDown, p))
  window.sendEvent(up)
  RunLoop.main.run(until: Date().addingTimeInterval(1.5))
  window.orderOut(nil)
  return true
}

@main struct Harness {
  @MainActor static func main() {
    DispatchQueue.global().asyncAfter(deadline: .now() + 60) { print("gave up after 60 s"); exit(3) }
    setvbuf(stdout, nil, _IOLBF, 0)
    NSApplication.shared.setActivationPolicy(.accessory)
    print("with-org \\(press(org: " an-org "))")
    print("no-org \\(press(org: "  "))")
    Task { @MainActor in
      let r = await GithubConnect.send(org: "refused-org")
      print("refused \\(r.ok) \\(r.why ?? "")")
    }
    RunLoop.main.run(until: Date().addingTimeInterval(2))
  }
}
`;

describeOnScreen("the menu's Connect GitHub", () => {
  test("sends connect-github with the org, here; sends nothing with none; a refusal comes back", async () => {
    const app = join(import.meta.dir, "..", "app", "Sources");
    const sources = readdirSync(app).filter((f) => f.endsWith(".swift") && f !== "App.swift" && f !== "Updates.swift").map((f) => join(app, f));
    writeFileSync(join(dir, "main.swift"), harness);
    const bin = join(dir, "connect");
    const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-parse-as-library", "-swift-version", "6", "-target", "arm64-apple-macos26.0", "-o", bin, ...sources, join(dir, "main.swift")]);
    expect(built.stderr.toString()).not.toContain("error:");
    expect(built.exitCode).toBe(0);

    // The agent's socket, as the engine answers: refused-org refused with its reason, the rest taken.
    const asked: Record<string, unknown>[] = [];
    const socket = join(dir, "s", "agent.sock");
    const server = listen(socket, process.getuid!(), async (req, write, end) => {
      asked.push(req);
      const org = (req.event as { org?: string }).org;
      write(org === "refused-org" ? { ok: false, why: "refused here for this test" } : { ok: true });
      end();
    }, () => {});
    const run = Bun.spawn([bin], { env: { ...process.env, TASKBOX_SOCKET: socket }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    const code = await run.exited;
    server.stop(true);
    if (code !== 0) throw new Error(`the harness ended with ${code}:\n${out}\n${err}`);

    const line = (k: string) => out.split("\n").find((l) => l.startsWith(`${k} `))?.slice(k.length + 1);
    if (line("with-org") !== "true") throw new Error(`the harness found no org field:\n${out}\n${err}`);
    // One press with an org sends it, trimmed, for this Mac; the press with none sends nothing; then the refusal.
    expect(asked).toEqual([
      { op: "command", event: { type: "connect-github", org: "an-org" } },
      { op: "command", event: { type: "connect-github", org: "refused-org" } },
    ]);
    expect(line("refused")).toBe("false refused here for this test");
  }, 300_000);
});
