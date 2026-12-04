// What the background process reads from this Mac, with Apple's tools faked: memory pressure held for 10 min
// holds new work back, VM work needs the pkg's Softnet, and a paired Mac needs Tailscale up.
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Runner } from "../src/controller/run.ts";
import type { Offers } from "../src/engine/index.ts";
import { PRESSURE_MS, realHost, softnetReady, SYSCTL } from "../src/shell/host.ts";

const OFFERS: Offers = { vm: true, host: true, github: false, gui: false, noSecrets: false };

function fakeMac() {
  const m = { pressure: "1", now: 0, softnet: true, paired: 0 };
  const run: Runner = async (argv) => {
    const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
    if (argv[0] === SYSCTL && argv[2] === "kern.memorystatus_vm_pressure_level") return out(m.pressure);
    if (argv[0] === SYSCTL && argv[2] === "hw.memsize") return out(String(64 * 1024 ** 3));
    if (argv[0] === "/usr/bin/sw_vers") return out("26.1");
    return { code: 1, stdout: "", stderr: "no fake", timedOut: false, tooBig: false };
  };
  const host = realHost(run, tmpdir(), () => OFFERS, () => m.paired, () => m.now, () => m.softnet);
  return { m, host };
}

test("memory pressure above normal for 10 min is reported as the memory check; back to normal clears it", async () => {
  const { m, host } = fakeMac();
  m.pressure = "2";
  expect((await host.facts()).failing).not.toContain("memory");
  m.now += PRESSURE_MS - 1;
  expect((await host.facts()).failing).not.toContain("memory");
  m.now += 1;
  expect((await host.facts()).failing).toContain("memory");
  m.pressure = "1";
  expect((await host.facts()).failing).not.toContain("memory");
});

test("VM work without the pkg's Softnet is the softnet check; a file that isn't setuid root isn't Softnet", async () => {
  const { m, host } = fakeMac();
  expect((await host.facts()).failing).not.toContain("softnet");
  m.softnet = false;
  expect((await host.facts()).failing).toContain("softnet");
  expect(softnetReady(import.meta.path)).toBe(false);
});

test("Macs talk only over the tailnet: without Tailscale up there is no address to answer on, and a paired Mac needs it", async () => {
  const { m, host } = fakeMac();
  const f = await host.facts();
  expect(host.tailnetAddress()).toBeUndefined();
  expect(f.tailnet?.selfOnline).toBe(false);
  expect(f.failing).not.toContain("tailscale");
  m.paired = 1;
  expect((await host.facts()).failing).toContain("tailscale");
});
