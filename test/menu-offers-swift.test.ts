// The menu's offer switches (app/Sources/MenuContent.swift SettingsSection), drawn by SwiftUI at the menu's
// real width: each switch at the same place on the right, whatever the length of its help; a click on each
// sends set-offers with that one offer changed, through the agent's local socket; and a refusal shows under
// its switch, in red, with the switch back where the engine holds it.
import { afterAll, expect, test } from "bun:test";
import { describeOnScreen } from "./ui-gate.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { listen } from "../src/shell/socket.ts";
import { appSources, buildSwift } from "./swift-kit.ts";
import { offersId } from "../src/shell/person.ts";

const dir = mkdtempSync("/tmp/tb-menu-"); // short: the socket's path has a length limit
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// switch's knob is the brightest grey on the right. It prints the knobs' boxes, clicks each, and prints them again with
// switch's knob is the only pure white. It prints the knobs' boxes, clicks each, and prints them again with
// the bands of red text.
const harness = `import AppKit
import SwiftUI

typealias Box = (y0: Int, y1: Int, x0: Int, x1: Int)
func bands(_ rep: NSBitmapImageRep, _ scale: Double, from: Int = 0, _ hit: (NSColor) -> Bool) -> [Box] {
  var out: [Box] = []
  var cur: Box? = nil
  for y in 0..<rep.pixelsHigh {
    var lo = Int.max, hi = -1
    for x in from..<rep.pixelsWide {
      if let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB), c.alphaComponent > 0.98, hit(c) { lo = min(lo, x); hi = max(hi, x) }
    }
    if hi >= 0 { cur = cur.map { ($0.y0, y, min($0.x0, lo), max($0.x1, hi)) } ?? (y, y, lo, hi) }
    else if let c = cur { out.append(c); cur = nil }
  }
  if let c = cur { out.append(c) }
  return out.map { (Int(Double($0.y0) / scale), Int(Double($0.y1) / scale), Int(Double($0.x0) / scale), Int(Double($0.x1) / scale)) }
}
func json(_ bs: [Box]) -> String { "[" + bs.map { "[\\($0.y0),\\($0.y1),\\($0.x0),\\($0.x1)]" }.joined(separator: ",") + "]" }
// The switches' knobs: the brightest grey in the right quarter, where only switches are (pure white on a Mac at
// its screen, a little less drawn with no screen, as on CI). Red: a refusal's text.
func grey(_ c: NSColor) -> Double? {
  abs(c.redComponent - c.greenComponent) < 0.03 && abs(c.greenComponent - c.blueComponent) < 0.03 ? Double(c.redComponent + c.greenComponent + c.blueComponent) / 3 : nil
}
func knobs(_ rep: NSBitmapImageRep, _ scale: Double) -> [Box] {
  let from = rep.pixelsWide * 3 / 4
  var top = 0.0
  for y in 0..<rep.pixelsHigh { for x in from..<rep.pixelsWide { if let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB), let g = grey(c) { top = max(top, g) } } }
  return bands(rep, scale, from: from) { (grey($0) ?? 0) >= top - 0.02 }.filter { $0.y1 - $0.y0 >= 8 }
}
func red(_ c: NSColor) -> Bool { c.redComponent - max(c.greenComponent, c.blueComponent) > 0.3 }

@MainActor func draw(_ view: NSView, _ png: String?) -> NSBitmapImageRep {
  view.frame.size = view.fittingSize
  view.layoutSubtreeIfNeeded()
  let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
  view.cacheDisplay(in: view.bounds, to: rep)
  if let png { try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: png)) }
  return rep
}

// Draws until every switch is back in the column it began in (each answer is in, and a refusal's line is drawn),
// not for a time: how long an answer takes is the runner's. Gives up after 30 s, and the test's checks say what it saw.
@MainActor func settled(_ view: NSView, _ scale: Double, _ x0: Int, _ x1: Int, _ count: Int) -> NSBitmapImageRep {
  let end = Date().addingTimeInterval(30)
  while true {
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    let rep = draw(view, nil)
    let ks = knobs(rep, scale)
    if ks.count == count && ks.allSatisfy({ $0.x0 == x0 && $0.x1 == x1 }) || Date() > end {
      if ks.count != count || !ks.allSatisfy({ $0.x0 == x0 && $0.x1 == x1 }) { print("not settled after 30 s: " + json(ks)) }
      return rep
    }
  }
}

@main struct Harness {
  @MainActor static func main() {
    NSApplication.shared.setActivationPolicy(.accessory)
    // The settings a set-offers yes names, as the app signs them: the agent's offersId must say the same.
    print("ids " + [Person.offersId([:], caps: nil), Person.offersId(["vm": true, "noSecrets": true, "host": false], caps: nil),
                    Person.offersId(["diagnostics": true, "private": true, "ask": true, "github": true, "host": true, "vm": true, "noSecrets": true], caps: ["macos": 2, "linux": 3, "host": 4])].joined(separator: " "))
    // Never hangs a test: what it saw so far is printed as it goes.
    DispatchQueue.global().asyncAfter(deadline: .now() + 90) { print("gave up after 90 s"); exit(3) }
    setvbuf(stdout, nil, _IOLBF, 0)
    let offers = ["vm": false, "host": false, "github": false, "noSecrets": false, "ask": false, "private": false, "diagnostics": false]
    let root = VStack(alignment: .leading) { SettingsSection(offers: offers, open: true) }.padding(14).frame(width: 360)
    let view = NSHostingView(rootView: root.background(Color(nsColor: .windowBackgroundColor)))
    view.frame.size = view.fittingSize
    let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.appearance = NSAppearance(named: .darkAqua)
    window.contentView = view
    window.setFrameOrigin(NSPoint(x: -10000, y: -10000)) // on no screen: drawn and clicked, never seen
    window.orderFrontRegardless()
    var rep = draw(view, nil)
    let scale = Double(rep.pixelsWide) / view.bounds.width
    let found = knobs(rep, scale)
    print("drawn \\(rep.pixelsWide)x\\(rep.pixelsHigh) at \\(view.bounds.size), middle \\(rep.colorAt(x: rep.pixelsWide / 2, y: rep.pixelsHigh / 2)?.description ?? "none")")
    // For a failure's message: the brightest colour in the switches' column, row by row.
    var col: [String] = []
    for y in stride(from: 0, to: rep.pixelsHigh, by: max(1, rep.pixelsHigh / 40)) {
      var best: NSColor? = nil
      for x in Int(Double(rep.pixelsWide) * 0.75)..<rep.pixelsWide {
        if let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB), c.redComponent + c.greenComponent + c.blueComponent > (best.map { $0.redComponent + $0.greenComponent + $0.blueComponent } ?? -1) { best = c }
      }
      col.append(best.map { String(format: "%d:%.2f,%.2f,%.2f", y, $0.redComponent, $0.greenComponent, $0.blueComponent) } ?? "\\(y):none")
    }
    print("column " + col.joined(separator: " "))
    print("before " + json(found))
    // A click on nothing first: on CI the window's first click only brings it forward.
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: 4, y: 4), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!)
    }
    RunLoop.main.run(until: Date().addingTimeInterval(0.3))
    for i in found.indices {
      // Measured again before each click: a refusal's line moves the rows under it down.
      let k = knobs(draw(view, nil), scale)[i]
      print("click \\(i) at \\(k)")
      let p = NSPoint(x: CGFloat(k.x0 + k.x1) / 2, y: view.bounds.height - CGFloat(k.y0 + k.y1) / 2)
      let event = { (type: NSEvent.EventType) in NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)! }
      // Where the down starts a tracking loop (on CI, with no mouse), it waits for an up from the queue: one is
      // posted there from another thread. Where it doesn't, the up is sent straight after.
      let up = event(.leftMouseUp)
      nonisolated(unsafe) let queued = up
      Thread.detachNewThread { Thread.sleep(forTimeInterval: 0.2); NSApp.postEvent(queued, atStart: false) }
      window.sendEvent(event(.leftMouseDown))
      window.sendEvent(up)
      RunLoop.main.run(until: Date().addingTimeInterval(1.5))
    }
    _ = settled(view, scale, found[0].x0, found[0].x1, found.count)
    rep = draw(view, CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : nil)
    print("after " + json(knobs(rep, scale)))
    print("red " + json(bands(rep, scale, red)))
  }
}
`;

describeOnScreen("the menu's offer switches", () => {
  test("line up on the right, each sends its one change, and a refusal shows under its switch, which goes back", async () => {
    const { bin } = await buildSwift({ dir, name: "menu", main: harness, sources: appSources(), app: true });

    // The agent's socket: Host jobs refused with a reason, the rest taken.
    const asked: Record<string, unknown>[] = [];
    const socket = join(dir, "s", "agent.sock");
    const server = listen(socket, process.getuid!(), async (req, write, end) => {
      asked.push(req);
      const offers = (req.event as { offers: Record<string, boolean> }).offers;
      write(offers.host ? { ok: false, why: "host jobs refused here for this test" } : { ok: true });
      end();
    }, () => {});
    const run = Bun.spawn([bin, process.env.MENU_PNG ?? ""], { env: { ...process.env, TASKBOX_SOCKET: socket }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    const code = await run.exited;
    if (code !== 0) throw new Error(`the harness ended with ${code}:\n${out}\n${err}`);
    server.stop(true);
    // The app names a change of settings as the agent checks it.
    const ids = out.split("\n").find((l) => l.startsWith("ids "))?.slice(4).split(" ");
    expect(ids).toEqual([
      offersId({ vm: false, host: false, github: false, noSecrets: false, ask: false }),
      offersId({ vm: true, host: false, github: false, noSecrets: true, ask: false }),
      offersId({ vm: true, host: true, github: true, noSecrets: true, ask: true, private: true, diagnostics: true }, { macos: 2, linux: 3, host: 4 }),
    ]);
    const got = Object.fromEntries(out.trim().split("\n").filter((l) => /^(before|after|red) /.test(l)).map((l) => [l.split(" ")[0], JSON.parse(l.slice(l.indexOf(" ") + 1)) as number[][]]));

    // Seven switches, one under another, each knob at the same x, inside the menu's 14-point margin.
    const before = got.before!;
    expect({ before, out }).toMatchObject({ before: expect.any(Array) });
    if (before.length !== 7) throw new Error(`the harness saw ${before.length} switches, not 7:\n${out}\n${err}`);
    for (const k of before) expect([k[2], k[3]]).toEqual([before[0]![2], before[0]![3]]);
    expect(before[0]![3]!).toBeLessThanOrEqual(360 - 14);

    // A click on each sends set-offers with only that offer turned on.
    const sent = asked.map((r) => (r.event as { type: string; offers: Record<string, boolean> }));
    if (sent.length !== 7) throw new Error(`7 clicks sent ${sent.length} changes: ${JSON.stringify(sent)}\n${out}`);
    expect(sent.map((e) => e.type)).toEqual(Array(7).fill("set-offers"));
    expect(sent.map((e) => Object.keys(e.offers).filter((k) => e.offers[k]))).toEqual([["vm"], ["host"], ["github"], ["noSecrets"], ["ask"], ["private"], ["diagnostics"]]);
    expect(asked.every((r) => r.op === "command" && r.on === undefined)).toBe(true);

    // The refusal: red text between Host jobs and GitHub jobs, and every switch back off (the engine holds
    // them off here), so the knobs are where they were, in the same column.
    const after = got.after!;
    expect(after).toHaveLength(7);
    for (const k of after) expect([k[2], k[3]]).toEqual([before[0]![2], before[0]![3]]);
    const red = got.red!;
    expect(red.length).toBeGreaterThan(0);
    for (const b of red) {
      expect(b[0]!).toBeGreaterThan(after[1]![1]!);
      expect(b[1]!).toBeLessThan(after[2]![0]!);
    }
  }, 300_000);
});
