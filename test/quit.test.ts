// Quit stops taskbox on this Mac: the app's Quit and taskbox quit are one action. With work running it asks
// first, naming what ends; then the work ends, paired Macs show this Mac Stopped, and the CLI says so plainly.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { QUIT_SAYS, quitEnds, view } from "../src/engine/index.ts";
import { type Io, main, NOT_RUNNING } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import { type FakeClock, FakeClock as Clock, installed, type Mac, mac, Net, settle, id } from "./shell-kit.ts";
import { tmp } from "./tmpclean.ts";

// The CLI against one Mac's agent, as bin.ts joins them: once Quit has run, nothing answers, as with the socket gone.
function cli(m: Mac, clock: FakeClock, o: { tty?: boolean; answers?: string[] } = {}) {
  const dir = tmp("quit-");
  let gone = false;
  let quitting: Promise<void> | undefined;
  const handle = localHandler(m.agent, {} as never, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0", undefined, () => {
    quitting = m.agent.quit().then(() => void (m.agent.stop(), (gone = true)));
  });
  const out: string[] = [];
  const answers = [...(o.answers ?? [])];
  const call = async (req: Record<string, unknown>) => {
    if (gone) return { ok: false, stopped: true, why: NOT_RUNNING };
    let got: Record<string, unknown> = {};
    await handle(req, (v) => void (got = v as Record<string, unknown>), () => {}, () => {});
    return got;
  };
  const io: Io = {
    call,
    stream: async (req, onLine) => void onLine(await call(req)),
    out: (l) => void out.push(l),
    tty: o.tty ?? true,
    prompt: async () => answers.shift() ?? "",
    // The CLI waits for the agent to go; meanwhile its clock moves, so cleanup and the goodbye go through.
    sleep: async () => {
      await clock.advance(1000);
      await quitting;
    },
  };
  return { out, go: (...argv: string[]) => main(argv, io, () => m.agent.now), gone: () => gone };
}

async function twoMacs() {
  const clock = new Clock();
  const net = new Net();
  const box = mac("box", { clock, net });
  const b = mac("mac-b", { clock, net });
  for (const m of [box, b]) await m.agent.start({ loop: false }), installed(m.agent);
  box.agent.peers.openToPairing(); // its person has Add a Mac open
  const r = await b.agent.pair("box");
  if (!r.ok) throw new Error(r.why);
  const { confirm } = await import("./shell-kit.ts");
  await confirm(b, "box", box.agent.pairing()[0]!.code);
  await confirm(box, "mac-b", r.code);
  await settle();
  return { clock, net, box, b };
}

describe("Quit", () => {
  test("with nothing running it just quits; then every command says taskbox isn't running, and status shows Stopped", async () => {
    const clock = new Clock();
    const box = mac("box", { clock });
    await box.agent.start({ loop: false });
    installed(box.agent);
    const c = cli(box, clock, { tty: false });
    expect(await c.go("quit", "mac-b")).toBe(1);
    expect(c.out.at(-1)).toBe("taskbox quit acts on this Mac only: run it on mac-b, or use Taskbox's menu there.");
    expect(await c.go("start")).toBe(0);
    expect(c.out.at(-1)).toBe("taskbox is already running on this Mac.");
    expect(await c.go("quit")).toBe(0);
    expect(c.gone()).toBe(true);
    expect(c.out.at(-1)).toBe("taskbox has quit on this Mac. Open Taskbox or run taskbox start to start it again.");
    expect(await c.go("pause")).toBe(1);
    expect(c.out.at(-1)).toBe(NOT_RUNNING);
    expect(await c.go("status")).toBe(0);
    expect(c.out.at(-1)).toBe(`This Mac: Stopped. ${NOT_RUNNING}`);
    expect(await c.go("status", "--json")).toBe(0);
    expect(JSON.parse(c.out.at(-1)!)).toEqual({ ok: true, stopped: true, why: NOT_RUNNING });
    expect(await c.go("quit")).toBe(0);
    expect(c.out.at(-1)).toMatch(/isn't running on this Mac, so there's nothing to quit/);
    // A start reads the state saved at the quit as a clean stop, not a crash.
    expect(box.agent.shell.running).toBe(false);
  });

  test("with work running it names what ends and asks first; --yes ends it, and the paired Mac shows Stopped", async () => {
    const { clock, box, b } = await twoMacs();
    const placed = await b.agent.remote(id("box"), { type: "submit", item: { id: "j1", kind: "linux", shape: "job", memoryGB: 4 } });
    expect(placed.ok).toBe(true);
    await box.agent.turn();
    await settle();
    expect(box.agent.model.items.j1!.state).toBe("running");

    // Work this Mac sent elsewhere counts too: it goes on there, out of this Mac's sight.
    await b.agent.readPeers();
    expect(quitEnds(b.agent.model)).toEqual(["leaves j1 running on box: its log and outputs reach this Mac again when taskbox starts"]);

    const script = cli(box, clock, { tty: false });
    expect(await script.go("quit")).toBe(1);
    expect(script.out).toEqual([QUIT_SAYS, "  - cancels job j1 from mac-b", "Nothing was stopped. To quit anyway: taskbox quit --yes"]);
    expect(box.agent.model.items.j1!.state).toBe("running");

    const person = cli(box, clock, { answers: ["no"] });
    expect(await person.go("quit")).toBe(1);
    expect(person.out.at(-1)).toBe("taskbox is still running; nothing was stopped.");

    expect(await script.go("quit", "--yes")).toBe(0);
    expect(script.gone()).toBe(true);
    expect(box.agent.model.items.j1!.state).toBe("cancelled");
    expect(box.agent.model.items.j1!.reason).toBe("taskbox was quit on box");
    const seen = view(b.agent.model, b.agent.now).peers.find((p) => p.name === "box")!.headline;
    expect(seen).toMatchObject({ word: "Stopped", detail: "taskbox was quit on box: open Taskbox there to start it" });
    // Facts aren't stored: the next start takes work again.
    await box.agent.start({ loop: false });
    expect(box.agent.model.facts.quitting).toBeUndefined();
  });
});
