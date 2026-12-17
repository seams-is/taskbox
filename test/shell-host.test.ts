// What the background process reads from this Mac, with Apple's tools faked: memory pressure held for 10 min
// holds new work back, VM jobs needs the pkg's Softnet, a paired Mac needs Tailscale up, and the clock is checked.
import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Runner } from "../src/shell/run.ts";
import type { Offers } from "../src/engine/index.ts";
import { CLOCK_EVERY_MS, FDESETUP, FILEVAULT_EVERY_MS, fileVaultOf, PRESSURE_MS, realHost, SNTP, sntpOffsetMs, softnetReady, SYSCTL, timeServer } from "../src/shell/host.ts";
import { heldUp, TAILSCALE_DOWN_READS, TAILSCALE_EVERY_MS, tailscaleNetwork } from "../src/shell/tailnet.ts";
import { tmp } from "./tmpclean.ts";

const OFFERS: Offers = { vm: true, host: true, github: false, noSecrets: false, ask: false };

function fakeMac() {
  const m = { pressure: "1", now: 0, softnet: true, paired: [] as { address: string; direct: boolean }[] };
  const run: Runner = async (argv) => {
    const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
    if (argv[0] === SYSCTL && argv[2] === "kern.memorystatus_vm_pressure_level") return out(m.pressure);
    if (argv[0] === SYSCTL && argv[2] === "hw.memsize") return out(String(64 * 1024 ** 3));
    if (argv[0] === "/usr/bin/sw_vers") return out("26.1");
    return { code: 1, stdout: "", stderr: "no fake", timedOut: false, tooBig: false };
  };
  const network = tailscaleNetwork({ run, now: () => m.now });
  const host = realHost(run, tmpdir(), () => OFFERS, () => m.paired, () => m.now, () => m.softnet, undefined, [network]);
  return { m, host, network };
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

test("VM jobs without the pkg's Softnet is the softnet check; a file that isn't setuid root isn't Softnet", async () => {
  const { m, host } = fakeMac();
  expect((await host.facts()).failing).not.toContain("softnet");
  m.softnet = false;
  expect((await host.facts()).failing).toContain("softnet");
  expect(softnetReady(import.meta.path)).toBe(false);
});

test("Macs talk only over the tailnet: without Tailscale up there is no address to answer on, and a paired Mac needs it", async () => {
  const { m, host, network } = fakeMac();
  const f = await host.facts();
  expect(network.listen()).toEqual([]);
  expect(f.network?.selfOnline).toBe(false);
  expect(f.failing).not.toContain("tailscale");
  m.paired = [{ address: "100.64.0.2", direct: false }];
  expect((await host.facts()).failing).toContain("tailscale");
});

test("a blip in reading Tailscale isn't Tailscale down: only TAILSCALE_DOWN_READS reads in a row after it was up", () => {
  const up = heldUp();
  expect(up(false)).toBe(false); // never seen up: down at once (signed out at start)
  expect(up(true)).toBe(true);
  for (let i = 1; i < TAILSCALE_DOWN_READS; i++) expect(up(false)).toBe(true);
  expect(up(false)).toBe(false);
  expect(up(true)).toBe(true);
  expect(up(false)).toBe(true); // a new run of misses starts from none
});

test("Tailscale is read every 15 s; a failed read once it was up is read again each turn, and it's down 10 s after the first", async () => {
  const m = { now: 0, reads: 0, up: true };
  const run: Runner = async (argv) => {
    if (!argv[0]!.endsWith("/Tailscale")) return { code: 1, stdout: "", stderr: "no fake", timedOut: false, tooBig: false };
    m.reads++;
    return m.up ? { code: 0, stdout: JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.64.0.1"] }, Peer: {} }), stderr: "", timedOut: false, tooBig: false } : { code: 1, stdout: "", stderr: "not running", timedOut: false, tooBig: false };
  };
  const network = tailscaleNetwork({ run, now: () => m.now, exists: () => true });
  const host = realHost(run, tmpdir(), () => OFFERS, () => [{ address: "100.64.0.2", direct: false }], () => m.now, () => true, undefined, [network]);
  const turn = async () => {
    const f = await host.facts();
    m.now += 5_000;
    return f;
  };
  for (let i = 0; i < 3; i++) expect((await turn()).network?.selfOnline).toBe(true);
  expect([m.reads, network.reads(), network.listen()]).toEqual([1, 1, ["100.64.0.1"]]);
  m.up = false;
  expect((await turn()).failing).not.toContain("tailscale"); // read at 15 s: in doubt
  expect(network.listen()).toEqual([]);
  for (let i = 2; i < TAILSCALE_DOWN_READS; i++) expect((await turn()).failing).not.toContain("tailscale");
  expect((await turn()).failing).toContain("tailscale"); // the last read in a row, 10 s after the first
  expect(m.reads).toBe(1 + TAILSCALE_DOWN_READS); // each turn while in doubt
  for (let i = 0; i < 3; i++) await turn();
  expect(m.reads).toBe(2 + TAILSCALE_DOWN_READS); // down: every 15 s again
  expect(TAILSCALE_EVERY_MS).toBe(15_000);
});

test("the clock check: the time server's offset past 5 min fails it, read every 30 min, and no answer keeps the last reading", async () => {
  const m = { now: 0, offset: "+0.012345", answers: 0 };
  const run: Runner = async (argv) => {
    if (argv[0] === SNTP) {
      m.answers++;
      return m.offset ? { code: 0, stdout: `${m.offset} +/- 0.011702 time.apple.com 17.253.28.45\n`, stderr: "", timedOut: false, tooBig: false } : { code: 1, stdout: "", stderr: "no answer", timedOut: false, tooBig: false };
    }
    return { code: 1, stdout: "", stderr: "no fake", timedOut: false, tooBig: false };
  };
  const host = realHost(run, tmpdir(), () => OFFERS, () => [], () => m.now, () => true);
  expect((await host.facts()).failing).not.toContain("clock");
  m.offset = "-301.5";
  expect((await host.facts()).failing).not.toContain("clock");
  expect(m.answers).toBe(1);
  m.now += CLOCK_EVERY_MS;
  expect((await host.facts()).failing).toContain("clock");
  m.offset = "";
  m.now += CLOCK_EVERY_MS;
  expect((await host.facts()).failing).toContain("clock");
  m.offset = "+299.0";
  m.now += CLOCK_EVERY_MS;
  expect((await host.facts()).failing).not.toContain("clock");
  expect(sntpOffsetMs("garbage")).toBeUndefined();
});

test("the time server is the one macOS uses, else Apple's", () => {
  const dir = tmp("ntp-");
  writeFileSync(join(dir, "ntp.conf"), "server time.euro.apple.com\n");
  expect(timeServer(join(dir, "ntp.conf"))).toBe("time.euro.apple.com");
  expect(timeServer(join(dir, "none"))).toBe("time.apple.com");
  rmSync(dir, { recursive: true });
});

test("FileVault is read from fdesetup once an hour and announced; an unreadable answer keeps the last one", async () => {
  const m = { now: 0, out: "FileVault is On.\n", reads: 0 };
  const run: Runner = async (argv) => {
    if (argv[0] === FDESETUP) {
      m.reads++;
      return m.out ? { code: 0, stdout: m.out, stderr: "", timedOut: false, tooBig: false } : { code: 1, stdout: "", stderr: "no", timedOut: false, tooBig: false };
    }
    return { code: 1, stdout: "", stderr: "no fake", timedOut: false, tooBig: false };
  };
  const host = realHost(run, tmpdir(), () => OFFERS, () => [], () => m.now, () => true);
  expect((await host.facts()).fileVault).toBe(true);
  m.out = "FileVault is Off.\n";
  expect((await host.facts()).fileVault).toBe(true);
  expect(m.reads).toBe(1);
  m.now += FILEVAULT_EVERY_MS;
  expect((await host.facts()).fileVault).toBe(false);
  m.out = "";
  m.now += FILEVAULT_EVERY_MS;
  expect((await host.facts()).fileVault).toBe(false);
  expect(fileVaultOf("garbage")).toBeUndefined();
});

test("what can't change in a run, and what changes slowly, isn't read every turn", async () => {
  const counts: Record<string, number> = {};
  const run: Runner = async (argv) => {
    counts[argv[0]!] = (counts[argv[0]!] ?? 0) + 1;
    const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, tooBig: false });
    if (argv[2] === "hw.memsize") return out(String(64 * 1024 ** 3));
    if (argv[0] === "/usr/bin/sw_vers") return out("26.1");
    if (argv[0] === "/usr/bin/pmset") return out(" sleep 0\n");
    return out("1");
  };
  let now = 0;
  const host = realHost(run, tmpdir(), () => OFFERS, () => [], () => now, () => true);
  for (let i = 0; i < 6; i++, now += 5000) expect((await host.facts()).ramGB).toBe(64);
  expect([counts["/usr/bin/sw_vers"], counts["/usr/bin/pmset"], counts[SYSCTL]]).toEqual([1, 1, 2]); // memsize once, pressure once
  now += 60_000;
  await host.facts();
  expect([counts["/usr/bin/sw_vers"], counts["/usr/bin/pmset"], counts[SYSCTL]]).toEqual([1, 2, 3]);
});
