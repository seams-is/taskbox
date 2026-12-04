// Setup's Tailscale step: on a Mac without Tailscale up, setup opens what the person needs once (the app, its
// installer checked as Tailscale's and notarized, or its App Store page), waits, and the agent's own turn ticks
// it off once Tailscale is up. "Later" finishes setup without it.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account, Offers } from "../src/engine/index.ts";
import type { SetupHost } from "../src/shell/host.ts";
import { type Io, main } from "../src/shell/main.ts";
import { localHandler } from "../src/shell/service.ts";
import { fileBinding, resumeSetup } from "../src/shell/setup.ts";
import { openTailscale, pkgProblem, TAILSCALE_PKG_URL, TAILSCALE_STORE } from "../src/shell/setup/tailscale.ts";
import type { RunResult } from "../src/shell/run.ts";
import { ACCOUNT, FakeClock, mac } from "./shell-kit.ts";

class Host implements SetupHost {
  ts: "up" | "no-app" | "not-up" = "no-app";
  opened = 0;
  async macos() {
    return 26;
  }
  async account(): Promise<Account> {
    return { ...ACCOUNT };
  }
  async accountGone() {
    return false;
  }
  async checks(_o: Offers) {
    return { failed: [], shown: [] };
  }
  async tailscale() {
    return this.ts;
  }
  async installTailscale() {
    this.opened++;
    return "Tailscale's installer is open: install it, then open Tailscale and sign in.";
  }
  async tools() {
    return { state: "done" as const, detail: "Tart here" };
  }
  async github() {
    return { state: "done" as const, detail: "GitHub" };
  }
}

async function box(tty = false, answers: string[] = []) {
  const a = mac("box", { clock: new FakeClock() });
  await a.agent.start({ loop: false });
  const h = new Host();
  const dir = mkdtempSync(join(tmpdir(), "ts-"));
  const b = fileBinding(join(dir, "binding.json"), join(dir, "none"));
  const handle = localHandler(a.agent, h, b, "4.0.0");
  const out: string[] = [];
  const io: Io = {
    call: (req) => new Promise((res) => void handle(req, (v) => res(v as Record<string, unknown>), () => {}, () => {})),
    stream: async () => {},
    out: (l) => void out.push(l),
    tty,
    prompt: async () => answers.shift() ?? "later",
    sleep: async () => {},
  };
  return { a, h, b, out, go: (...argv: string[]) => main(argv, io, () => a.agent.now) };
}

describe("setup's Tailscale step", () => {
  test("no Tailscale: the installer opens once, the step waits, and it ticks off by itself once Tailscale is up", async () => {
    const x = await box();
    expect(await x.go("setup", "--offer", "none", "--yes")).toBe(0);
    expect(x.a.agent.model.install.state).toBe("setting-up");
    expect(x.a.agent.model.install.setup.tailscale).toEqual({ state: "waiting-on-you", detail: "Tailscale's installer is open: install it, then open Tailscale and sign in." });
    expect(x.out.at(-1)).toMatch(/ticks it off by itself.*taskbox setup --later/);
    // Each turn re-judges it, without opening the installer again.
    await resumeSetup(x.a.agent, x.h, x.b, "4.0.0");
    await resumeSetup(x.a.agent, x.h, x.b, "4.0.0");
    expect(x.h.opened).toBe(1);
    expect(x.a.agent.model.install.state).toBe("setting-up");
    x.h.ts = "up";
    await resumeSetup(x.a.agent, x.h, x.b, "4.0.0");
    expect(x.a.agent.model.install.setup.tailscale.state).toBe("done");
    expect(x.a.agent.model.install.state).toBe("installed");
  });

  test("--later finishes setup without Tailscale, and later passes don't open its installer", async () => {
    const x = await box();
    expect(await x.go("setup", "--offer", "none", "--yes", "--later")).toBe(0);
    expect(x.a.agent.model.install.state).toBe("installed");
    expect(x.a.agent.model.install.setup.tailscale.state).toBe("skipped");
    expect(x.a.agent.model.install.setup.tailscale.detail).toMatch(/pairs once Tailscale is up/);
    expect(x.h.opened).toBe(0);
  });

  test("at a terminal: Return checks again, again opens the installer again, later finishes", async () => {
    const x = await box(true, ["none", "yes", "", "again", "later"]);
    expect(await x.go("setup")).toBe(0);
    expect(x.h.opened).toBe(2);
    expect(x.a.agent.model.install.state).toBe("installed");
    expect(x.out.at(-1)).toBe("taskbox is set up on this Mac.");
  });

  test("Tailscale already up: done at once, nothing opened", async () => {
    const x = await box();
    x.h.ts = "up";
    expect(await x.go("setup", "--offer", "none", "--yes")).toBe(0);
    expect(x.a.agent.model.install.state).toBe("installed");
    expect(x.h.opened).toBe(0);
  });
});

const SIGNED = `Package "Tailscale.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Notarization: trusted by the Apple notary service
   Signed with a trusted timestamp on: 2026-11-20 18:00:00 +0000
   Certificate Chain:
    1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)
       Expires: 2030-01-01 00:00:00 +0000
    2. Developer ID Certification Authority
    3. Apple Root CA
`;

describe("Tailscale's installer is checked before it opens", () => {
  test("Tailscale's team, notarized, Gatekeeper's yes: taken", () => {
    expect(pkgProblem(SIGNED, 0)).toBeUndefined();
  });
  test("another team, no notarization, no Developer ID, or Gatekeeper's no: refused", () => {
    expect(pkgProblem(SIGNED.replace("W5364U7YZB", "ABCDE12345"), 0)).toMatch(/team ABCDE12345, not Tailscale's/);
    expect(pkgProblem(SIGNED.replace(/Notarization.*\n/, ""), 0)).toMatch(/notarized/);
    expect(pkgProblem("Status: no signature", 0)).toMatch(/Developer ID/);
    expect(pkgProblem(SIGNED, 3)).toMatch(/Gatekeeper/);
  });

  function deps(o: { app?: boolean; signature?: string; spctl?: number; download?: boolean }) {
    const calls: string[][] = [];
    const ok = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false, tooBig: false });
    return {
      calls,
      d: {
        run: async (argv: string[]) => {
          calls.push(argv);
          if (argv[0] === "/usr/sbin/pkgutil") return ok(o.signature ?? SIGNED);
          if (argv[0] === "/usr/sbin/spctl") return ok("", o.spctl ?? 0);
          return ok();
        },
        fetch: async (url: string) => {
          calls.push(["fetch", url]);
          if (o.download === false) throw new Error("offline");
          return new Response(new Uint8Array([1, 2, 3]));
        },
        support: mkdtempSync(join(tmpdir(), "ts-pkg-")),
        app: "/Applications/Tailscale.app",
        exists: () => !!o.app,
      },
    };
  }

  test("the app here: it opens, and nothing is downloaded", async () => {
    const x = deps({ app: true });
    expect(await openTailscale(x.d)).toMatch(/^Tailscale is open: sign in/);
    expect(x.calls).toEqual([["/usr/bin/open", "/Applications/Tailscale.app"]]);
  });

  test("no app: Tailscale's pkg, checked, opens in Installer", async () => {
    const x = deps({});
    expect(await openTailscale(x.d)).toMatch(/^Tailscale's installer is open: install it, then open Tailscale, sign in/);
    expect(x.calls[0]).toEqual(["fetch", TAILSCALE_PKG_URL]);
    expect(x.calls.at(-1)).toEqual(["/usr/bin/open", "-b", "com.apple.installer", join(x.d.support, "tailscale", "Tailscale.pkg")]);
  });

  test("a pkg that isn't Tailscale's is never opened: the App Store page is, and it says why", async () => {
    const x = deps({ signature: SIGNED.replace("W5364U7YZB", "ABCDE12345") });
    expect(await openTailscale(x.d)).toMatch(/App Store is open \(its installer from tailscale\.com wasn't used: it is signed by team ABCDE12345/);
    expect(x.calls.some((c) => c.includes("com.apple.installer"))).toBe(false);
    expect(x.calls.at(-1)).toEqual(["/usr/bin/open", TAILSCALE_STORE]);
  });

  test("offline: the App Store page", async () => {
    const x = deps({ download: false });
    expect(await openTailscale(x.d)).toMatch(/download failed \(offline\)/);
  });
});
