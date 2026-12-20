// What a person reads when a Mac doesn't answer, why a job ended, and a paired Mac on another version: a sentence
// and what to do, never fetch's own words, taskbox's bare reason codes or "a check failed".
import { describe, expect, test } from "bun:test";
import { reasonText, view } from "../src/engine/index.ts";
import { show } from "../src/shell/main.ts";
import { unreachedWhy } from "../src/shell/peer.ts";
import { confirm, FakeClock, installed, mac, Net, settle, id } from "./shell-kit.ts";

describe("why nothing came back", () => {
  test("a timeout, a refusal and anything else each say what to do, without the transport's words", () => {
    const timeout = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    expect(unreachedWhy("box", timeout)).toBe("box didn't answer in time: it may be asleep, or the network slow. taskbox status shows when it last answered; try again once it does");
    const refused = Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
    expect(unreachedWhy("box", refused)).toMatch(/^box is on the network, but taskbox there didn't answer: .*open Taskbox there, then try again$/);
    const reset = Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
    expect(unreachedWhy("box", reset)).toBe(unreachedWhy("box", refused));
    const other = new TypeError("fetch failed");
    expect(unreachedWhy("box", other)).toMatch(/^box couldn't be reached: it may be asleep, offline or on another network/);
    for (const x of [timeout, refused, reset, other, undefined]) expect(unreachedWhy("box", x)).not.toMatch(/fetch failed|Unable to connect|operation timed out/);
  });
});

describe("pairing with a Mac that doesn't answer", () => {
  test("says what to do, without the transport's words", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("the-box", { clock, net });
    for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
    net.down.add("the-box");
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair("the-box");
    expect(r.ok).toBe(false);
    const why = r.ok ? "" : r.why;
    expect(why).toMatch(/^the-box is on the network, but taskbox there didn't answer: .*then try again$/);
    expect(why).not.toMatch(/connection refused|fetch failed/);
  });
});

describe("why a job ended", () => {
  test("each word taskbox ends work with becomes a sentence with a next step; exit codes and people's words stay", () => {
    expect(reasonText("interrupted", "box", "box")).toBe("taskbox on box restarted while it ran (a restart, an update or the Mac starting up), and taskbox never runs work twice by itself: run it again");
    expect(reasonText("timed-out", "box", "box")).toMatch(/: run it again, and taskbox log box says which$/);
    expect(reasonText("prestart", "this Mac")).toMatch(/^this Mac couldn't get it started .*taskbox log says why$/);
    for (const r of ["disk", "memory", "lost: vm", "lost: runner", "lost: process", "lost: server", "lost: tunnel"]) expect(reasonText(r, "box", "box")).toMatch(/: (run|free|re-run|start) /);
    expect(reasonText("timed-out; taskbox restarted before its cleanup finished", "box", "box")).toMatch(/says which; taskbox restarted before its cleanup finished$/);
    for (const r of ["exit 3", "cancelled by mac-a", "some words of a job's own"]) expect(reasonText(r, "box", "box")).toBe(r);
  });
});

describe("a paired Mac on another version", () => {
  async function paired() {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("the-box", { clock, net });
    for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair("the-box");
    if (!r.ok) throw new Error(r.why);
    await confirm(a, "the-box", b.agent.pairing()[0]!.code);
    await confirm(b, "mac-a", r.code);
    await settle();
    await a.agent.readPeers();
    return a;
  }

  // The same protocol, so the two still talk, but versions apart: said plainly, with which one to update.
  test("is said plainly, with which Mac to update; the same version says nothing", async () => {
    const a = await paired();
    const read = a.agent.model.machines[id("the-box")]!.read!;
    const peer = () => view(a.agent.model, a.agent.now).peers.find((p) => p.name === "the-box")!;
    expect(peer().skew).toBeUndefined();
    a.agent.model.install.version = "4.0.0-rc.6";
    read.status.version = "4.0.0-rc.5";
    expect(peer().skew).toBe("the-box runs taskbox 4.0.0-rc.5; this Mac runs 4.0.0-rc.6: taskbox update the-box brings it up to date");
    read.status.version = "4.0.0";
    expect(peer().skew).toBe("the-box runs taskbox 4.0.0; this Mac runs 4.0.0-rc.6: taskbox update brings this Mac up to date");
    read.status.version = "a-dev-build";
    expect(peer().skew).toBe("the-box runs taskbox a-dev-build; this Mac runs 4.0.0-rc.6");
    expect(show({ ok: true, name: "mac-a", view: view(a.agent.model, a.agent.now) }, a.agent.now)).toContainEqual("  the-box runs taskbox a-dev-build; this Mac runs 4.0.0-rc.6");
  });

  // v4.0.0-rc.5's updater raises check "admin" for its hop to rc.6, which this version doesn't have.
  test("its rc.5 'an admin must approve' is a needs-you with what to do, not 'a check failed'; another unknown check names itself", async () => {
    const a = await paired();
    const read = a.agent.model.machines[id("the-box")]!.read!;
    const status = read.status;
    Object.assign(status, { health: "needs-you", failing: ["admin"] });
    read.at = a.agent.now; // a fresh read
    const needs = () => view(a.agent.model, a.agent.now).needsYou.filter((n) => n.mac === "the-box");
    status.account = "builder";
    expect(needs()).toEqual([{
      mac: "the-box",
      text: "Taskbox v4.0.0-rc.6 is ready on the-box, and waits for an admin to approve it, once. It updates the VM network filter, which macOS protects. As an admin, at the-box or over ssh, run: sudo installer -pkg ~builder/\"Library/Application Support/taskbox/app/.pkg-v4.0.0-rc.6/Taskbox-v4.0.0-rc.6.pkg\" -target / Then, if builder isn't logged in at the-box's screen, log in as builder once (Screen Sharing works) so Taskbox opens again",
      action: "Install as an admin",
    }]);
    // An account name a shell would read as more never reaches the command.
    status.account = "x; rm -rf ~";
    expect(needs()[0]!.text).toContain("sudo installer -pkg ~ACCOUNT/\"Library");
    expect(needs()[0]!.text).not.toContain("rm -rf");
    status.failing = ["something-new"];
    expect(needs()).toEqual([{ mac: "the-box", text: expect.stringMatching(/^the-box says its check "something-new" fails, which this Mac's taskbox doesn't know: update both/), action: "Update" }]);
  });
});
