// The CLI as a thin client of the background process, and setup as the engine's setup machine: checks shown
// and never changed, the account bound by UID and GeneratedUID, then announced to peers.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Account, machineId, type Offers, pairingGrant, peerOffers, status, type WorkKind } from "../src/engine/index.ts";
import type { SetupHost } from "../src/shell/host.ts";
import { type Io, main, offersOf, parse } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding } from "../src/shell/setup.ts";
import type { Agent } from "../src/shell/agent.ts";
import { say } from "../src/copy/copy.ts";
import { DEFAULT_IMAGES } from "../src/shell/work/order.ts";
import { ACCOUNT, confirm, FakeClock, installed, mac, Net, OFFERS, offersYes, personYes, settle, testKey, WHOLE_MAC, id } from "./shell-kit.ts";
import { BOTH, bothId } from "../src/shell/person.ts";
import { tmp } from "./tmpclean.ts";

class FakeSetupHost implements SetupHost {
  me: Account = { ...ACCOUNT };
  failed: string[] = [];
  gone = false;
  ts: "up" | "no-app" | "not-up" = "up";
  async macos() {
    return 26;
  }
  async account() {
    return { ...this.me };
  }
  // This Mac's people: the account taskbox runs as is listed too, as dscl lists it; setup leaves it out.
  people: Account[] = [{ ...ACCOUNT }, { ...WHOLE_MAC }];
  usersOpened = 0;
  async accounts() {
    return this.people.map((p) => ({ ...p }));
  }
  async openUsers() {
    this.usersOpened++;
  }
  async accountGone() {
    return this.gone;
  }
  async checks(_o: Offers) {
    return { failed: this.failed, shown: [say("check.macos-ok"), say("check.filevault")] };
  }
  async tailscale() {
    return this.ts;
  }
  async tools() {
    return { state: "done" as const, detail: "Tart here" };
  }
  async github() {
    return { state: "waiting-on-you" as const, detail: "Connect GitHub: taskbox connect github ORG" };
  }
}

function cli(a: Agent, o: { tty?: boolean; answers?: string[]; h?: FakeSetupHost; dir?: string; app?: boolean } = {}) {
  const asked: string[] = []; // each op the CLI sent
  const asks: string[] = []; // each yes Taskbox asked the person for
  const h = o.h ?? new FakeSetupHost();
  const dir = o.dir ?? tmp("cli-");
  const handle = localHandler(a, h, fileBinding(join(dir, "binding.json"), join(dir, "none")), "4.0.0");
  const out: string[] = [];
  const answers = [...(o.answers ?? [])];
  const run = (req: Record<string, unknown>, onLine: (v: Record<string, unknown>) => boolean | void) =>
    new Promise<void>((resolve) => {
      let stop: (() => void) | void;
      let done = false;
      const end = () => {
        done = true;
        stop?.();
        resolve();
      };
      void handle(req, (v) => {
        if (!done && onLine(v as Record<string, unknown>) === false) end();
      }, end, () => {}).then((s) => (stop = s));
    });
  const io: Io = {
    call: async (req) => {
      let got: Record<string, unknown> = {};
      const p = run(req, (v) => ((got = v), false));
      // Taskbox.app answers an ask with the person's yes (app: false, nobody there to give it).
      // The whole-Mac account is looked up first (an await), so the ask may come a moment later.
      for (let i = 0; req.op === "ask-person" && !a.asking && i < 50; i++) await new Promise((r) => setImmediate(r));
      const k = req.op === "ask-person" && o.app !== false ? a.asking : undefined;
      if (k) {
        const e = k.event as { type: string; offers: Offers; caps?: Record<WorkKind, number>; account?: { name: string }; endpoint?: string };
        const yes = e.type === "set-export" ? personYes(a, "set-export", e.endpoint!) : e.type === "set-whole-mac" ? personYes(a, "set-whole-mac", e.account!.name) : k.wholeMac ? personYes(a, BOTH, bothId(e.offers, k.wholeMac.name, e.caps)) : offersYes(a, e.offers, e.caps);
        asks.push(k.wholeMac ? `${e.type}+${k.wholeMac.name}` : e.type);
        await run({ op: "answer-ask", id: k.id, proof: yes }, () => false);
      }
      await p;
      asked.push(req.op as string);
      return got;
    },
    stream: (req, onLine) => run(req, onLine),
    out: (l) => void out.push(l),
    tty: o.tty ?? true,
    prompt: async () => answers.shift() ?? "",
    sleep: async () => {},
  };
  return { io, out, h, dir, asked, asks, go: (...argv: string[]) => main(argv, io, () => a.now) };
}

describe("setup from the CLI", () => {
  test("offers, the account, then every step: Installed, and the binding is by UID and GeneratedUID", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { answers: ["vm,host", "studio", "yes"] });
    expect(await c.go("setup")).toBe(0);
    // What it offers and the whole-Mac account: one yes in Taskbox, naming both.
    expect(c.asks).toEqual(["set-offers+studio"]);
    expect(a.agent.model.settings.wholeMac).toEqual(WHOLE_MAC);
    expect(a.agent.model.install.state).toBe("installed");
    expect(a.agent.model.install.account).toEqual(ACCOUNT);
    expect(a.agent.model.settings.offers).toEqual({ vm: true, host: true, github: false, noSecrets: false });
    expect(JSON.parse(readFileSync(join(c.dir, "binding.json"), "utf8"))).toEqual(ACCOUNT);
    expect(c.out.join("\n")).toContain(`done           This Mac's settings: read, never changed: macOS 26 or later; FileVault is on: after a restart this Mac waits at the login screen and takes no work until someone logs in.`);
    // Tart may be ready by now or still getting ready: what the services need goes on beside setup.
    expect(c.out.slice(-3)[0]).toBe("taskbox is set up on this Mac.");
    expect(c.out.slice(-3)[1]).toMatch(/^ {2}VM jobs: (Active|Waiting for setup, getting Tart ready for VMs)$/);
    expect(c.out.slice(-3)[2]).toBe("  Host jobs: Active");
  });

  test("setup with host jobs asks the person exactly once: what it offers and the whole-Mac account on one yes", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { tty: false });
    expect(await c.go("setup", "--offer", "vm,host", "--yes", "--whole-mac-account", WHOLE_MAC.name)).toBe(0);
    expect(c.asks).toEqual([`set-offers+${WHOLE_MAC.name}`]);
    expect(c.asked.filter((op) => op === "ask-person")).toHaveLength(1);
    expect(a.agent.model.settings.wholeMac).toEqual(WHOLE_MAC);
    expect(a.agent.model.settings.offers.host).toBe(true);
    expect(a.agent.model.install.state).toBe("installed");
    // Picking the account it already is asks nothing; another one later asks once, for that account alone.
    expect(await c.go("setup", "--whole-mac-account", WHOLE_MAC.name)).toBe(0);
    expect(c.asks).toHaveLength(1);
  });

  test("whole-Mac work: a separate account, picked from this Mac's own and never the person's, or added in System Settings", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const h = new FakeSetupHost();
    h.people = [{ ...ACCOUNT }];
    const c = cli(a.agent, { tty: false, h });
    // Host jobs offered: setup waits for the account, listing only the others (none yet).
    expect(await c.go("setup", "--offer", "host", "--yes")).toBe(1);
    expect(c.out.at(-1)).toBe(say("cli.setup.needs-whole-mac", { list: say("cli.setup.whole-mac-none") }));
    expect(a.agent.model.install.setup["whole-mac"]).toEqual({ state: "waiting-on-you", detail: say("whole.choose") });
    // Its own account is never taken, by name or otherwise.
    expect(await c.go("setup", "--whole-mac-account", ACCOUNT.name)).toBe(1);
    expect(c.out.at(-1)).toBe(say("whole.own-account", { name: ACCOUNT.name }));
    expect(await c.go("setup", "--whole-mac-account", "nobody-here")).toBe(1);
    expect(c.out.at(-1)).toBe(say("whole.unknown", { name: "nobody-here" }));
    // Add a user: System Settings opens (macOS asks an admin there), and setup says what to do.
    expect(await c.go("setup", "--whole-mac-account", "add")).toBe(1);
    expect(h.usersOpened).toBe(1);
    expect(a.agent.model.install.setup["whole-mac"]).toEqual({ state: "waiting-on-you", detail: say("whole.added") });
    // The person added it: it is listed, and picked.
    h.people.push({ ...WHOLE_MAC });
    expect(await c.go("setup", "--whole-mac-account", WHOLE_MAC.name)).toBe(0);
    // Offers came first (no account to pick then), so the account later is its own yes, asked once.
    expect(c.asks).toEqual(["set-offers", "set-whole-mac"]);
    expect(a.agent.model.settings.wholeMac).toEqual(WHOLE_MAC);
    expect(a.agent.model.install.setup["whole-mac"]).toEqual({ state: "done", detail: say("whole.chosen", { name: WHOLE_MAC.name }) });
    expect(a.agent.model.install.state).toBe("installed");
    expect(c.out.join("\n")).toContain(`done           ${say("setup.step-whole-mac")}: ${say("whole.chosen", { name: WHOLE_MAC.name })}`);
  });

  test("no host jobs offered: the whole-Mac step is skipped, and whole-Mac work is refused with how to set it", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { tty: false });
    expect(await c.go("setup", "--offer", "vm", "--yes")).toBe(0);
    expect(a.agent.model.install.setup["whole-mac"]).toEqual({ state: "skipped", detail: say("whole.not-needed") });
    expect(a.agent.local({ type: "set-offers", offers: { ...a.agent.model.settings.offers, host: true } }, offersYes(a.agent, { ...a.agent.model.settings.offers, host: true })).ok).toBe(true);
    const r = a.agent.local({ type: "submit", item: { id: "ws", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 } });
    expect(r).toMatchObject({ ok: false, why: say("whole.none", { mac: "box" }) });
    // Chosen once set up, as an older Mac does.
    expect(await c.go("setup", "--whole-mac-account", WHOLE_MAC.name)).toBe(0);
    expect(a.agent.local({ type: "submit", item: { id: "ws", kind: "host", shape: "workspace", wholeMac: true, memoryGB: 0 } }).ok).toBe(true);
  });

  test("whole-Mac work runs no command in taskbox's own account", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent, { tty: false });
    expect(await c.go("run", "--whole-mac", "--", "blender", "-b")).toBe(1);
    expect(c.out.at(-1)).toBe(say("whole.no-command"));
  });

  test("without a terminal it says which answers it needs; with them it runs through", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { tty: false });
    expect(await c.go("setup")).toBe(1);
    expect(c.out.at(-1)).toMatch(/taskbox setup --offer LIST --yes/);
    expect(await c.go("setup", "--offer", "none", "--yes")).toBe(0);
    expect(a.agent.model.install.state).toBe("installed");
  });

  test("a failed check stops setup there with its fix, and setup goes on once it passes", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { tty: false });
    c.h.failed = ["taskbox needs macOS 26 or later: Open Software Update"];
    expect(await c.go("setup", "--offer", "vm", "--yes")).toBe(0);
    expect(a.agent.model.install.setup.checks.state).toBe("failed");
    expect(c.out.join("\n")).toMatch(/taskbox needs macOS 26 or later: Open Software Update/);
    expect(c.out.join("\n")).not.toMatch(/setup again/);
    c.h.failed = [];
    await c.go("setup");
    expect(a.agent.model.install.state).toBe("installed");
  });

  test("a step that fails again for another reason shows the new reason, never the old one", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { tty: false });
    c.h.failed = ["an old reason: Fix it"];
    await c.go("setup", "--offer", "vm", "--yes");
    c.h.failed = ["taskbox needs macOS 26 or later: Open Software Update"];
    await c.go("setup");
    // One line per thing: a note that is only shown never joins a failure.
    expect(a.agent.model.install.setup.checks).toEqual({ state: "failed", detail: "taskbox needs macOS 26 or later: Open Software Update" });
  });

  test("setup says so when the engine won't record a step, rather than carrying on", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    const c = cli(a.agent, { tty: false });
    const fact = a.agent.fact.bind(a.agent);
    a.agent.fact = (f) => (f.type === "setup-step" && f.step === "checks" ? { ok: false, why: "refused in a test" } : fact(f));
    expect(await c.go("setup", "--offer", "vm", "--yes")).toBe(1);
    expect(c.out.at(-1)).toBe(say("setup.cant-record", { step: "checks", why: "refused in a test" }));
  });

  test("a renamed account keeps its binding: the new name reaches peers with the next status", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    await a.agent.start({ loop: false });
    installed(a.agent);
    expect(a.agent.fact({ type: "account-read", account: { ...ACCOUNT, name: "renamed" } }).ok).toBe(true);
    expect(a.agent.hello().name).toBe("mac-a");
    expect(a.agent.model.install.account?.name).toBe("renamed");
    expect(a.agent.fact({ type: "account-read", account: { ...ACCOUNT, guid: "99999999-2222-3333-4444-555555555555" } }).ok).toBe(false);
  });
});

describe("commands", () => {
  test("status prints each Mac's word; pause and resume go through the engine", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    await c.go("status");
    expect(c.out[0]).toMatch(/^box +Ready: waiting for work$/);
    expect(await c.go("pause")).toBe(0);
    expect(a.agent.model.admission.state).toBe("paused");
    expect(await c.go("pause")).toBe(1);
    expect(c.out.at(-1)).toMatch(/already paused/);
    expect(await c.go("resume")).toBe(0);
    expect(a.agent.model.admission.state).toBe("open");
  });

  test("run places a job with what to run; job list and show read it back", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    expect(await c.go("run", "--kind", "linux", "--memory", "4", "--image", "ghcr.io/cirruslabs/ubuntu:latest", "--id", "j1", "--detach", "--", "make", "test")).toBe(0);
    await settle();
    expect(a.exec.ctx!.payload("j1")).toEqual({ command: ["make", "test"], image: "ghcr.io/cirruslabs/ubuntu:latest", outputs: ["out"] });
    expect(await c.go("run", "--kind", "linux", "--memory", "4", "--image", "my-vm", "--", "make")).toBe(1); // a VM's image is a registry reference
    await c.go("job", "list");
    expect(c.out.at(-1)).toMatch(/^j1 +running +linux +from box$/);
    expect(await c.go("job", "show", "nope")).toBe(1);
    // The job says how far it has got: job list shows its open step and percentage, job show its checklist.
    a.agent.fact({ type: "item-progress", id: "j1", progress: { steps: [{ name: "Build", state: "done", at: clock.now() - 9 * 60_000, end: clock.now() - 60_000 }, { name: "Test", state: "doing", at: clock.now() - 60_000 }], percent: 62, text: "Frame 248 of 400" } });
    await c.go("job", "list");
    expect(c.out.at(-1)).toMatch(/^j1 +running +linux +from box: step 2, Test, 62%, Frame 248 of 400$/);
    const n = c.out.length;
    expect(await c.go("job", "show", "j1")).toBe(0);
    expect(c.out.slice(n)).toEqual([
      "j1 on box: running for 9 min, linux, from box: step 2, Test, 62%, Frame 248 of 400",
      "  ✓ Build  8 min",
      "  ▸ Test   1 min so far",
      "  62%, Frame 248 of 400",
      "  The steps are what the job reports. taskbox job logs j1 follows its log.",
    ]);
  });

  test("run with no --image sends the kind's default, pinned by digest", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    expect(await c.go("run", "--kind", "linux", "--memory", "4", "--id", "j0", "--detach", "--", "make")).toBe(0);
    await settle();
    expect(a.exec.ctx!.payload("j0")).toMatchObject({ image: DEFAULT_IMAGES.linux });
    expect(DEFAULT_IMAGES.linux).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  test("run --private: a random id, never --id; every Mac's list says private and shows only how far it has got", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    expect(await c.go("run", "--kind", "linux", "--private", "--id", "client-x-build", "--detach", "--", "make")).toBe(1);
    expect(c.out.at(-1)).toBe("--private gives the job a random id, so its name says nothing about it: leave out --id");
    expect(await c.go("run", "--kind", "linux", "--private", "--detach", "--", "make")).toBe(0);
    const id = Object.keys(a.agent.model.items)[0]!;
    expect(id).toMatch(/^task_[0-9a-f]{32}$/);
    expect(c.out).toContain(`${id} placed on this Mac, private: only this Mac sees its steps, log and outputs.`);
    a.agent.fact({ type: "item-progress", id, progress: { steps: [{ name: "Build client-x", state: "doing", at: clock.now() }], percent: 15 } });
    await c.go("job", "list");
    expect(c.out.at(-1)).toMatch(new RegExp(`^${id} +running +linux +from box \\(private\\): step 1, 15%$`));
    // This Mac sent it, so it sees its checklist.
    expect(await c.go("job", "show", id)).toBe(0);
    expect(c.out).toContain("  ▸ Build client-x  0 s so far");
  });

  test("a box that makes every job private refuses a chosen id, and gives the job a random one", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    expect(await c.go("offer", "vm,private")).toBe(0);
    expect(await c.go("run", "--kind", "linux", "--id", "client-x-build", "--detach", "--", "make")).toBe(1);
    expect(c.out.at(-1)).toBe("box makes every job private, so it takes only a random id: leave out --id and taskbox picks one");
    expect(a.agent.model.items["client-x-build"]).toBeUndefined();
    expect(await c.go("run", "--kind", "linux", "--detach", "--", "make")).toBe(0);
    const [id] = Object.keys(a.agent.model.items);
    expect(id).toMatch(/^task_[0-9a-f]{32}$/);
    expect(a.agent.model.items[id!]!.private).toBe(true);
  });

  test("a private job's outputs leave this Mac once they are unpacked where asked; one that didn't unpack keeps them", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    expect(await c.go("run", "--kind", "linux", "--private", "--detach", "--", "make")).toBe(0);
    const id = Object.keys(a.agent.model.items)[0]!;
    a.agent.local({ type: "cancel", id });
    await settle();
    const kept = join(a.agent.d.paths.items, id, "outputs.tar");
    writeFileSync(kept, "tar");
    const into = join(c.dir, "out");
    c.io.unpack = async () => `the outputs couldn't be unpacked into ${into}: No space left on device`;
    expect(await c.go("job", "outputs", id, into)).toBe(1);
    expect(existsSync(kept)).toBe(true);
    c.io.unpack = async () => undefined;
    expect(await c.go("job", "outputs", id, into)).toBe(0);
    expect(c.out.at(-1)).toBe(`${id}'s outputs are in ${into}`);
    expect(existsSync(kept)).toBe(false);
    expect(await c.go("job", "outputs", id, into)).toBe(1);
    expect(c.out.at(-1)).toBe(`${id}'s outputs aren't on box: it is private, so they went once they were fetched, or 24 h after it ended. If it left nothing in out/, there were none`);
  });

  test("a command for another Mac names it last, and goes there signed", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("mac-b", { clock, net });
    await a.agent.start({ loop: false });
    await b.agent.start({ loop: false });
    installed(a.agent);
    installed(b.agent);
    const ca = cli(a.agent, { answers: [] });
    b.agent.peers.openToPairing(); // its person has Add a Mac open
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    // Both Macs say what pairing lets the other do there, from their own offers.
    expect(r.grants).toBe(pairingGrant(OFFERS, "mac-b"));
    await ca.go("status");
    expect(ca.out.join("\n")).toContain(`If they match, approve in Taskbox on each (Touch ID or the Mac's password); if not, deny.\n  ${pairingGrant(OFFERS, "mac-b")}`);
    // The CLI can't approve a pairing: a person does, in the app.
    expect(await ca.go("pair", "confirm", "mac-b", b.agent.pairing()[0]!.code)).toBe(1);
    expect(ca.out.at(-1)).toMatch(/needs a person: Taskbox shows the pairing on this Mac/);
    expect((await confirm(a, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
    await settle(); // its first read finds mac-b still pairing: nothing is forgotten
    expect(a.agent.model.machines[id("mac-b")]!.state).toBe("ready");
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    await settle();
    expect(await ca.go("pause", "mac-b")).toBe(0);
    expect(b.agent.model.admission.state).toBe("paused");
    await a.agent.readPeers();
    await ca.go("status");
    expect(ca.out.some((l) => /^mac-b +Paused: by mac-a/.test(l))).toBe(true);
    expect(await ca.go("resume", "mac-b")).toBe(0);
    expect(b.agent.model.admission.state).toBe("open");
  });

  test("a name two paired Macs share is refused with their ids; a name only one has works in any case", async () => {
    const clock = new FakeClock();
    const net = new Net();
    const a = mac("mac-a", { clock, net });
    const b = mac("mac-b", { clock, net });
    for (const m of [a, b]) await m.agent.start({ loop: false }), installed(m.agent);
    b.agent.peers.openToPairing();
    const r = await a.agent.pair("mac-b");
    if (!r.ok) throw new Error(r.why);
    expect((await confirm(a, "mac-b", b.agent.pairing()[0]!.code)).ok).toBe(true);
    expect((await confirm(b, "mac-a", r.code)).ok).toBe(true);
    await settle();
    // mac-b's key changed: the new key is another machine of the same name, beside the old one.
    const old = a.agent.model.machines[id("mac-b")]!;
    const other = machineId(testKey().key);
    a.agent.model.machines[other] = { ...old, id: other };
    const ca = cli(a.agent);
    for (const args of [["unpair", "mac-b"], ["job", "list", "MAC-B"], ["pause", "mac-b"]]) {
      expect(await ca.go(...args)).toBe(1);
      expect(ca.out.at(-1)).toBe(say("machines.same-name", { name: args.at(-1)!, ids: [id("mac-b"), other].join(", ") }));
    }
    expect([a.agent.model.machines[id("mac-b")]!.state, a.agent.model.machines[other]!.state]).toEqual(["ready", "ready"]);
    delete a.agent.model.machines[other];
    expect(await ca.go("pause", "MAC-B")).toBe(0);
    expect(b.agent.model.admission.state).toBe("paused");
  });

  test("every change of what this Mac offers reaches the watch, No secrets too, though it changes no row", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent, { vm: true, host: false, github: false, noSecrets: false });
    const c = cli(a.agent);
    const lines: Record<string, unknown>[] = [];
    void c.io.stream({ op: "watch" }, (v) => void lines.push(v)); // never ends: read as it goes
    const none = { vm: false, host: false, github: false, noSecrets: false };
    for (const [list, offers] of [
      ["vm,host", { ...none, vm: true, host: true }],
      ["vm,host,no-secrets", { ...none, vm: true, host: true, noSecrets: true }],
      ["vm,host", { ...none, vm: true, host: true }],
    ] as const) {
      expect(await c.go("offer", list)).toBe(0);
      await settle();
      expect(lines.at(-1)!.offers).toEqual(offers);
    }
  });

  test("offer with no list says what this Mac offers now, and how to change it", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    installed(a.agent, { vm: true, host: false, github: true, noSecrets: true });
    const c = cli(a.agent);
    expect(await c.go("offer")).toBe(0);
    expect(c.out).toEqual(["box offers vm,github,no-secrets", "Host jobs at once: 1", "To change it: taskbox offer LIST, where LIST is vm, host, github, no-secrets and private, comma-separated, or none"]);
    expect(a.agent.model.settings.offers).toEqual({ vm: true, host: false, github: true, noSecrets: true });
    expect(await c.go("offer", "vm,private")).toBe(0);
    await c.go("offer");
    expect(c.out.at(-3)).toBe("box offers vm,private");
    expect(peerOffers(status(a.agent.model, a.agent.now))).toBe("Offers: VM jobs; Private");
  });

  test("export: on asks the person in Taskbox and names the collector; off asks no one; a bad URL says what to give", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    expect(await c.go("export")).toBe(0);
    expect(c.out.slice(-2)).toEqual(["This Mac sends its health and log nowhere.", "To change it: taskbox export URL, the collector's base http or https URL, or taskbox export off"]);
    expect(await c.go("export", "http://127.0.0.1:4318")).toBe(0);
    expect(c.asks).toEqual(["set-export"]);
    expect(c.out.at(-1)).toBe("This Mac sends its health and log to http://127.0.0.1:4318 every minute; taskbox about shows how it goes.");
    expect(a.agent.model.settings.export).toEqual({ endpoint: "http://127.0.0.1:4318" });
    // A yes to one collector is no yes to another: the proof names it.
    const other = await c.io.call({ op: "command", event: { type: "set-export", endpoint: "http://127.0.0.1:9999" }, proof: personYes(a.agent, "set-export", "http://127.0.0.1:4318") });
    expect(other).toMatchObject({ ok: false, why: expect.stringMatching(/for something else/) });
    expect(await c.go("export", "https://u:p@example.net")).toBe(1);
    expect(c.out.at(-1)).toMatch(/no name or password/);
    expect(await c.go("export", "off")).toBe(0);
    expect(c.asks).toEqual(["set-export"]); // no second ask
    expect(a.agent.model.settings.export).toBeUndefined();
  });

  test("a refused change of offers says why, the same in the CLI as to the app", async () => {
    const a = mac("box", { clock: new FakeClock() });
    await a.agent.start({ loop: false }); // not set up
    const c = cli(a.agent);
    const app = await c.io.call({ op: "command", event: { type: "set-offers", offers: { vm: true, host: true, github: true, noSecrets: false } } });
    expect(app).toMatchObject({ ok: false, why: "taskbox isn't set up on this Mac" });
    expect(await c.go("offer", "host")).toBe(1);
    expect(c.out.at(-1)).toBe(app.why as string);
    expect(a.agent.model.settings.offers.host).toBe(false);
  });

  test("an answer from another version of the background process says so once, with what to do", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const same = cli(a.agent);
    same.io.version = "4.0.0";
    await same.go("status");
    expect(same.out.join("\n")).not.toMatch(/background process/);
    const newer = cli(a.agent);
    newer.io.version = "4.0.1";
    expect(await newer.go("pause")).toBe(0); // two answers: the view, then the pause's
    expect(newer.out.filter((l) => l.includes("background process"))).toEqual([
      "taskbox's background process is still 4.0.0, but this CLI is 4.0.1. Taskbox restarts it on 4.0.1 once no work runs: open Taskbox if it isn't open.",
    ]);
    // One from before agents said their version.
    const old = cli(a.agent);
    old.io.version = "4.0.1";
    const call = old.io.call;
    old.io.call = async (req) => {
      const { agent: _, ...r } = await call(req);
      return r;
    };
    await old.go("status");
    expect(old.out[0]).toMatch(/^taskbox's background process is an older version, but this CLI is 4\.0\.1\./);
  });

  test("watch streams the view as JSON", async () => {
    const clock = new FakeClock();
    const a = mac("box", { clock });
    await a.agent.start({ loop: false });
    installed(a.agent);
    const c = cli(a.agent);
    c.io.stream = async (_req, onLine) => {
      onLine({ ok: true, name: "box", view: a.agent.view() });
    };
    await c.go("watch", "--json");
    expect(JSON.parse(c.out[0]!).view.self.word).toBe("Ready");
  });
});

describe("parsing", () => {
  test("offers and flags", () => {
    expect(offersOf("vm,no-secrets")).toEqual({ vm: true, host: false, github: false, noSecrets: true });
    expect(offersOf("host")).toEqual({ vm: false, host: true, github: false, noSecrets: false });
    expect(offersOf("gui")).toBe(`"gui" isn't something a Mac offers: vm, host, github, no-secrets, private, diagnostics or none`);
    expect(typeof offersOf("lasers")).toBe("string");
    expect(parse(["run", "--kind", "host", "--now", "--", "a", "--b"])).toEqual({ words: ["run"], flags: { kind: "host", now: true }, command: ["a", "--b"] });
  });
});
