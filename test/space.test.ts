// Free space is what VM jobs needs, never the Mac's setup: a Mac short on space finishes setup and pairs, its VM
// services wait for setup with the numbers and one action, host jobs runs, and freeing space makes them active
// on the next turn with nothing pressed. A Mac stuck in setup on rc.3 over it comes out set up.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { say } from "../src/copy/copy.ts";
import { type Account, CHECK_INFO, create, migrate, type Model, type Offers, offerRows, stored, view } from "../src/engine/index.ts";
import { DISK_HARD_GB, DISK_VM_GB, OSASCRIPT, realHost, type SetupHost } from "../src/shell/host.ts";
import type { Runner } from "../src/shell/run.ts";
import { localHandler } from "../src/shell/service.ts";
import { checkLines } from "../src/shell/diagnose.ts";
import { type Io, whereOf } from "../src/shell/main.ts";
import { fileBinding, resumeSetup } from "../src/shell/setup.ts";
import { freshShell, save } from "../src/shell/store.ts";
import { ACCOUNT as ENGINE_ACCOUNT, ALL_OFFERS, MAC_B, NAME_B, installed } from "./engine-kit.ts";
import { ACCOUNT, FakeClock, mac, personYes } from "./shell-kit.ts";
import { BOTH, bothId } from "../src/shell/person.ts";
import { tmp } from "./tmpclean.ts";

const rows = (m: Model) => Object.fromEntries(offerRows(m).map((r) => [r.type, r.state]));

// A Mac as Apple's tools answer: free space as macOS counts it ("available" in Finder), in bytes.
function fakeMac(free = 22e9, offers: Offers = ALL_OFFERS) {
  const m = { free, reads: 0, now: 0 };
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
  const run: Runner = async (argv) => {
    if (argv[0] === OSASCRIPT) return m.reads++, ok(String(m.free));
    if (argv[0] === "/usr/bin/sw_vers") return ok("26.1");
    if (argv[0] === "/usr/sbin/sysctl" && argv[2] === "hw.optional.arm64") return ok("1");
    if (argv[0] === "/usr/bin/fdesetup") return ok("FileVault is On.");
    return { code: 1, stdout: "", stderr: "no fake", timedOut: false, tooBig: false };
  };
  return { m, host: realHost(run, tmpdir(), () => offers, () => [], () => m.now, () => true) };
}

describe("what this Mac reads of its free space", () => {
  test("measured as macOS counts it and shown in Finder's GB; VM jobs needs a VM's room, host jobs a small margin", async () => {
    const { m, host } = fakeMac(96_864_524_657);
    expect((await host.facts()).disk).toEqual({ free: 96, need: DISK_VM_GB });
    expect((await host.facts()).failing).not.toContain("disk");
    m.free = 22e9;
    m.now += 60_000;
    const f = await host.facts();
    expect(f.failing).toEqual(["disk"]);
    expect(f.disk).toEqual({ free: 22, need: DISK_VM_GB });
    m.free = (DISK_HARD_GB - 1) * 1e9;
    m.now += 60_000;
    expect((await host.facts()).failing).toEqual(["disk-hard"]);
  });

  test("host jobs alone never asks for a VM's room", async () => {
    const { host } = fakeMac(22e9, { ...ALL_OFFERS, vm: false, github: false });
    const f = await host.facts();
    expect(f.failing).toEqual([]);
    expect(f.disk).toBeUndefined();
  });

  test("setup's checks hold nothing about space or VMs, and never glue a shown note onto a failure", async () => {
    const { host } = fakeMac(5e9);
    expect(await host.checks(ALL_OFFERS)).toEqual({ failed: [], shown: [say("check.macos-ok"), say("check.filevault")] });
  });
});

describe("a Mac short on space", () => {
  const low = { failing: ["disk" as const], disk: { free: 22, need: 60 } };

  test("VM jobs and GitHub jobs wait for setup with the numbers and one action; host jobs is active; the Mac is Ready", () => {
    const b = installed();
    b.ok({ type: "facts", facts: low });
    expect(rows(b.m)).toEqual({ vm: "waiting-for-setup", host: "active", github: "waiting-for-setup" });
    const v = view(b.m, b.now);
    expect(v.self.word).toBe("Ready");
    expect(v.needsYou).toEqual([{ mac: b.m.self.name, text: "VM jobs: needs 60 GB free; this Mac has 22 GB", action: "Free space" }]);
    expect(v.offered.find((r) => r.type === "github")).toMatchObject({ detail: "waiting for VM jobs", action: "" });
  });

  test("VM jobs waits and host jobs runs; freed space starts the VM jobs with nothing pressed", () => {
    const b = installed();
    b.ok({ type: "facts", facts: low });
    b.submit({ id: "h1", kind: "host", memoryGB: 1 });
    b.submit({ id: "v1", kind: "linux", memoryGB: 4 });
    b.tick();
    expect(b.item("h1").state).toBe("starting");
    expect(b.item("v1").state).toBe("waiting");
    b.ok({ type: "facts", facts: { failing: [], disk: { free: 80, need: 60 } } });
    expect(b.item("v1").state).toBe("starting");
    expect(rows(b.m)).toEqual({ vm: "active", host: "active", github: "active" });
  });

  test("space running low later: new VM jobs waits, nothing is uninstalled or unpaired", () => {
    const b = installed();
    b.ok({ type: "pair", by: b.me(), peer: MAC_B, name: NAME_B, code: "123456", key: "key-b-1" });
    b.ok({ type: "confirm-code", by: b.me(), peer: MAC_B, code: "123456" });
    b.ok({ type: "facts", facts: low });
    expect(b.m.install.state).toBe("installed");
    expect(b.m.machines[MAC_B]!.state).toBe("ready");
    expect(b.m.settings.needs.tools.state).toBe("done");
  });
});

class Host implements SetupHost {
  constructor(private real: SetupHost) {}
  failed: string[] | undefined;
  async macos() {
    return 26;
  }
  async account(): Promise<Account> {
    return { ...ACCOUNT };
  }
  async accounts() {
    return [{ uid: 502, guid: "66666666-7777-8888-9999-AAAAAAAAAAAA", name: "studio" }];
  }
  async openUsers() {}
  async accountGone() {
    return false;
  }
  async checks(o: Offers) {
    return this.failed ? { failed: this.failed, shown: [] } : this.real.checks(o);
  }
  async tailscale() {
    return "up" as const;
  }
  async tools(): Promise<{ state: "done" | "failed"; detail: string }> {
    return { state: "done", detail: "Tart here" };
  }
  async github(): Promise<{ state: "done" | "waiting-on-you" | "failed"; detail: string }> {
    return { state: "done", detail: "GitHub" };
  }
}

async function box(dir?: string) {
  const a = mac("box", { clock: new FakeClock(), ...(dir ? { dir } : {}) });
  await a.agent.start({ loop: false });
  const h = new Host(fakeMac(22e9).host);
  const d = tmp("space-");
  const b = fileBinding(join(d, "binding.json"), join(d, "none"));
  const handle = localHandler(a.agent, h, b, "4.0.0");
  const call = (req: Record<string, unknown>) => new Promise<Record<string, unknown>>((res) => void handle(req, (v) => res(v as Record<string, unknown>), () => {}, () => {}));
  return { a, h, b, call };
}

// What it offers and the whole-Mac account, as the app's setup window sends them: without a yes the answer says
// it needs one naming both, and one such yes sets both in the same pass.
async function setUp(x: Awaited<ReturnType<typeof box>>): Promise<Record<string, unknown>> {
  const first = await x.call({ op: "setup", offers: ALL_OFFERS, wholeMac: "studio" });
  expect(first).toMatchObject({ ok: false, code: "needs-person", person: BOTH });
  // A yes naming another account changes neither.
  expect(await x.call({ op: "setup", offers: ALL_OFFERS, wholeMac: "studio", proof: personYes(x.a.agent, BOTH, bothId(ALL_OFFERS, "other")) })).toMatchObject({ ok: false });
  expect(x.a.agent.model.settings.offers.host).toBe(false);
  return x.call({ op: "setup", offers: ALL_OFFERS, account: true, wholeMac: "studio", proof: personYes(x.a.agent, BOTH, bothId(ALL_OFFERS, "studio")) });
}

describe("setup on a Mac short on space", () => {
  test("setup finishes: low space no longer fails the checks step", async () => {
    const x = await box();
    const r = await setUp(x);
    expect(r.ok).toBe(true);
    expect(x.a.agent.model.install.setup.checks.state).toBe("done");
    expect(x.a.agent.model.install.state).toBe("installed");
  });

  test("a setup check that starts passing moves setup on by itself, on the agent's turn", async () => {
    const x = await box();
    x.h.failed = ["something the Mac itself needs: Fix it"];
    await setUp(x);
    expect(x.a.agent.model.install.setup.checks).toEqual({ state: "failed", detail: "something the Mac itself needs: Fix it" });
    await resumeSetup(x.a.agent, x.h, x.b, "4.0.0");
    expect(x.a.agent.model.install.state).toBe("setting-up");
    x.h.failed = undefined;
    await resumeSetup(x.a.agent, x.h, x.b, "4.0.0");
    expect(x.a.agent.model.install.state).toBe("installed");
  });
});

describe("an rc.3 Mac stuck in setup on the old disk check", () => {
  test("after the update it comes out set up, with nothing asked of the person", async () => {
    const dir = tmp("rc3-");
    const m = create({ id: "machine_" + "0".repeat(32), name: "box", uid: 501 }, "4.0.0-rc.3");
    const done = { state: "done" as const };
    m.install = {
      ...m.install,
      state: "setting-up",
      account: ENGINE_ACCOUNT,
      setup: {
        installer: done, offers: done, account: done, "whole-mac": done,
        checks: { state: "failed", detail: "69 GB free; work needs 93 GB: Free space" },
        tailscale: { state: "pending" }, agent: { state: "pending" }, pair: { state: "pending" },
      },
    };
    m.settings = { ...m.settings, offers: ALL_OFFERS };
    save(join(dir, "state", "state.json"), m, freshShell());
    const migrated = migrate(stored(m) as Parameters<typeof migrate>[0], create({ id: "machine_" + "0".repeat(32), name: "box", uid: 501 }, "4.0.0-rc.4"));
    expect(migrated.install.setup.checks).toEqual({ state: "doing" });

    const x = await box(dir);
    expect(JSON.stringify(view(x.a.agent.model, x.a.agent.now))).not.toMatch(/93 GB/);
    await resumeSetup(x.a.agent, x.h, x.b, "4.0.0");
    expect(x.a.agent.model.install.state).toBe("installed");
  });
});

describe("one problem is said once, in plain words", () => {
  const said = (b: ReturnType<typeof installed>) => {
    const v = view(b.m, b.now);
    return { self: v.self, needsYou: v.needsYou.map((n) => `${n.text} [${n.action}]`), rows: v.offered.map((r) => `${r.name}: ${[r.word, r.detail].filter(Boolean).join(", ")}`) };
  };

  test("the VM network filter missing: VM jobs waits for it with Open installer; GitHub jobs waits for VM jobs; the headline stays Ready", () => {
    const b = installed();
    b.ok({ type: "facts", facts: { failing: ["softnet"] } });
    expect(said(b)).toEqual({
      self: { word: "Ready", detail: "waiting for work" },
      needsYou: ["VM jobs: the VM network filter isn't installed. macOS protects it, so Taskbox's installer adds it, with an admin's approval once [Open installer]"],
      rows: ["VM jobs: Waiting for setup, the VM network filter isn't installed. macOS protects it, so Taskbox's installer adds it, with an admin's approval once", "Host jobs: Active", "GitHub jobs: Waiting for setup, waiting for VM jobs"],
    });
  });

  test("taskbox check's fix for it: the release page at the screen; over ssh, the one command to paste", () => {
    const b = installed();
    b.ok({ type: "facts", facts: { failing: ["softnet"] } });
    const rows = offerRows(b.m);
    const io = (screen: boolean) => ({ version: "4.0.0-rc.6", screen: () => screen }) as unknown as Io;
    const [here] = checkLines("box", ["softnet"], rows, false, whereOf(io(true)));
    expect(here).toContain("Fix: at the Mac, open https://github.com/seams-is/taskbox/releases/latest, download the Taskbox pkg and open it");
    const [ssh] = checkLines("box", ["softnet"], rows, false, whereOf(io(false)));
    expect(ssh).toContain(
      `Fix: Installer can't open over ssh. As an admin on the Mac, run: cd "$(mktemp -d)" && curl -fLO https://github.com/seams-is/taskbox/releases/download/v4.0.0-rc.6/Taskbox-v4.0.0-rc.6.pkg && sudo installer -pkg "Taskbox-v4.0.0-rc.6.pkg" -target / Then`,
    );
    // No screen check (a test's Io, an older caller): the words for the screen.
    expect(whereOf({ version: "4.0.0-rc.6" } as unknown as Io)).toEqual({});
  });

  test("GitHub jobs offered without VM jobs says the reason itself", () => {
    const b = installed({ ...ALL_OFFERS, vm: false, host: false });
    b.ok({ type: "facts", facts: { failing: ["softnet"] } });
    expect(said(b).needsYou).toEqual(["GitHub jobs: the VM network filter isn't installed. macOS protects it, so Taskbox's installer adds it, with an admin's approval once [Open installer]"]);
  });

  test("a Mac's own problem is its headline's one reason; its services only say this Mac needs you", () => {
    const b = installed();
    b.ok({ type: "facts", facts: { failing: ["disk-hard"] } });
    const s = said(b);
    expect(s.self).toEqual({ word: "Needs you", detail: "the disk is nearly full: the newest work is ended", action: "Free space" });
    expect(s.needsYou).toEqual(["the disk is nearly full: the newest work is ended [Free space]"]);
    expect(s.rows).toEqual(["VM jobs: Error, this Mac needs you", "Host jobs: Error, this Mac needs you", "GitHub jobs: Error, this Mac needs you"]);
  });

  test("no check's words name another service, nest a headline, or use jargon", () => {
    for (const c of Object.values(CHECK_INFO)) expect(c.text).not.toMatch(/Softnet|missing or changed|VM jobs:|GitHub jobs:|Needs you/);
    expect(CHECK_INFO.softnet.fix).toBe("Open installer");
  });
});
