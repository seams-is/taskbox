// The guard and remote admin: pf keeps Screen Sharing to Tailscale, VMs reach
// the box only for DNS, and the sharing row allows Screen Sharing only behind a live guard.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CheckContext, guardRow, listFine, readScreenSharingList, sharingOff } from "../src/checks.ts";
import { type Config, loadConfig, paths } from "../src/config.ts";
import { ANCHOR, anchorRules, expectedLoaded, GUARD_FRESH_MS, guardOnce, inTailnet, loadedMatches, PFCTL, readGuard, screenSharingPeers, tunAddresses, writeGuard } from "../src/guard.ts";
import { oneJob } from "../src/loop.ts";
import { FakeSys } from "./fake.ts";
import { CFG, loopDeps, quietBox, servicesObey, socketDirOk, tailnetPinned, tempRoot, testBox } from "./helpers.ts";

const me = process.getuid!();
const HEAD = "Active Internet connections (including servers)\nProto Recv-Q Send-Q  Local Address          Foreign Address        (state)\n";
const listen = (local: string) => `${HEAD}tcp46      0      0  ${local}                 *.*                    LISTEN\n`;

const BOOT = 1_799_990_000;

// A pf that behaves: rules load, read back as pfctl prints them, and pf is on.
function pf(sys: FakeSys, o: { main?: string; load?: number; shown?: string; enabled?: boolean } = {}) {
  let enabled = o.enabled ?? true;
  sys.responders.push((cmd, args) => {
    if (cmd !== PFCTL) return undefined;
    const a = args.join(" ");
    if (a === "-s rules") return { code: 0, stdout: o.main ?? 'scrub-anchor "com.apple/*" all fragment reassemble\nanchor "com.apple/*" all\n', stderr: "" };
    if (a === `-a ${ANCHOR} -f -`) return { code: o.load ?? 0, stdout: "", stderr: o.load ? "syntax error" : "" };
    if (a === `-a ${ANCHOR} -s rules`) return { code: 0, stdout: o.shown ?? expectedLoaded("utun99").join("\n") + "\n", stderr: "" };
    if (a === "-s info") return { code: 0, stdout: `Status: ${enabled ? "Enabled" : "Disabled"} for 0 days\n`, stderr: "" };
    if (a === "-E") {
      enabled = true;
      return { code: 0, stdout: "", stderr: "Token : 123" };
    }
    if (a === "-s states") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "-k") return { code: 0, stdout: "", stderr: "killed 1 states from 1 sources and 0 destinations\n" };
    return undefined;
  });
  // The rest of a guard pass on a box with Tailscale not up yet: the boot time and no utun.
  sys.fallbacks.push((cmd, args) => {
    if (cmd === "/usr/sbin/sysctl" && args.join(" ") === "-n kern.boottime") return { code: 0, stdout: `{ sec = ${BOOT}, usec = 0 } Mon Jan 15 08:00:00 2027\n`, stderr: "" };
    if (cmd === "/sbin/ifconfig" && args[0]?.startsWith("utun")) return { code: 1, stdout: "", stderr: `ifconfig: interface ${args[0]} does not exist\n` };
    return undefined;
  });
  quietBox(sys);
}

// The box's taskbox.json names pat for Screen Sharing; from v2.1.1 there is no default user.
function ctx(root: string, netstat: string, cfg: Config = { ...CFG, accounts: { ...CFG.accounts, people: ["pat"] } }): CheckContext & { sys: FakeSys } {
  const sys = new FakeSys();
  sys.responders.push((cmd) => (cmd === "/usr/sbin/netstat" ? { code: 0, stdout: netstat, stderr: "" } : undefined));
  // Nobody is an admin unless a test says so: dseditgroup answers 67 for a user outside the group.
  sys.responders.push((cmd) => (cmd === "/usr/sbin/dseditgroup" ? { code: 67, stdout: "", stderr: "" } : undefined));
  // No Remote Management settings file, as on a box where nobody touched them.
  sys.responders.push((cmd) => (cmd === "/usr/bin/plutil" ? { code: 1, stdout: "", stderr: "file does not exist" } : undefined));
  quietBox(sys);
  return { sys, cfg, paths: paths(root, testBox()), uid: 0, serviceUid: undefined, rootUid: me };
}

function record(c: CheckContext, r: { ok?: boolean; at?: number; tun?: string; detail?: string } = {}) {
  mkdirSync(dirname(c.paths.guardState), { recursive: true });
  writeGuard(c.paths, { ok: r.ok ?? true, detail: r.detail ?? "pf drops port 5900 everywhere but utun99", at: r.at ?? c.sys.now(), tun: r.tun ?? "utun99" });
}

function access(sys: FakeSys, out: string | null) {
  sys.responders.push((cmd, args) =>
    cmd === "/usr/bin/dscl" && args.includes("/Groups/com.apple.access_screensharing") ? (out === null ? { code: 56, stdout: "", stderr: "not found" } : { code: 0, stdout: out, stderr: "" }) : undefined,
  );
}

describe("the pf rules", () => {
  test("pass Screen Sharing from Tailscale on its interface, and drop it everywhere else", () => {
    const r = anchorRules("utun99");
    expect(r).toContain("pass in quick on utun99 inet proto { tcp udp } from 100.64.0.0/10 to any port 5900");
    expect(r).toContain("pass in quick on utun99 inet6 proto { tcp udp } from fd7a:115c:a1e0::/48 to any port 5900");
    expect(r).toContain("block drop in quick proto { tcp udp } from any to any port 5900");
    expect(r.indexOf("pass")).toBeLessThan(r.indexOf("block"));
    for (const t of ["en0", "utun", "utun99 all", "utun9999", "lo0"]) expect(() => anchorRules(t)).toThrow();
  });

  test("count as loaded only when pf shows exactly them", () => {
    const want = expectedLoaded("utun99");
    expect(loadedMatches(want.join("\n"), "utun99")).toBe(true);
    expect(loadedMatches(want.slice(1).join("\n"), "utun99")).toBe(false);
    expect(loadedMatches([...want, "pass in quick all"].join("\n"), "utun99")).toBe(false);
    expect(loadedMatches(want.join("\n"), "utun98")).toBe(false);
  });
});

// pf's states on macOS float by default, so pfctl -s states may print "ALL" (or "all") where an
// interface would be. The utun's own addresses are 100.64.0.2 and fd7a:115c:a1e0::2 unless a row says.
describe("which Screen Sharing states stay after the rules were gone", () => {
  const TUN = ["100.64.0.2", "fd7a:115c:a1e0::2"];
  const cases: [string, string[], string[]][] = [
    ["ALL tcp 100.64.0.2:5900 <- 100.101.1.1:50000", TUN, []],
    ["all tcp 100.64.0.2:5900 <- 100.101.1.1:50000", TUN, []],
    ["ALL tcp fd7a:115c:a1e0::2[5900] <- fd7a:115c:a1e0::9[50000]", TUN, []],
    ["ALL tcp 100.64.0.2:5900 <- 192.168.1.30:51234", TUN, ["192.168.1.30"]],
    ["ALL tcp 100.64.0.2:5900 <- 192.168.64.5:51234", TUN, ["192.168.64.5"]],
    ["ALL tcp fd7a:115c:a1e0::2[5900] <- 2001:db8::7[51234]", TUN, ["2001:db8::7"]],
    ["ALL tcp 192.168.1.20:5900 <- 100.101.1.1:50000", TUN, ["100.101.1.1"]],
    ["ALL tcp 192.168.64.1:5900 <- 100.101.1.1:50000", TUN, ["100.101.1.1"]],
    ["utun99 tcp 100.64.0.2:5900 <- 100.101.1.1:50000", TUN, []],
    ["en0 tcp 192.168.1.20:5900 <- 192.168.1.30:51234", TUN, ["192.168.1.30"]],
    ["en0 tcp 100.64.0.2:5900 <- 100.101.1.1:50000", TUN, ["100.101.1.1"]],
    ["bridge100 tcp 100.64.0.2:5900 <- 100.101.1.1:50000", TUN, ["100.101.1.1"]],
    // A carrier-grade NAT LAN: en0 is 100.70.0.20, the utun 100.101.102.103.
    ["ALL tcp 100.70.0.20:5900 <- 100.70.0.30:51234", ["100.101.102.103"], ["100.70.0.30"]],
    ["ALL tcp 100.101.102.103:5900 <- 100.70.0.30:51234", ["100.101.102.103"], []],
    // The utun's addresses unknown: every floating state goes.
    ["ALL tcp 100.64.0.2:5900 <- 100.101.1.1:50000", [], ["100.101.1.1"]],
  ];
  test.each(cases)("%s (tun %j) kills %j", (line, tun, want) => {
    expect(screenSharingPeers(`${line}       ESTABLISHED:ESTABLISHED\n`, "utun99", tun)).toEqual(want);
  });
  test("the utun's own addresses are its Tailscale ones, v4 and v6; the tailnet is only Tailscale's ranges", () => {
    const ifc = "utun99: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280\n\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff\n\tinet6 fe80::1%utun99 prefixlen 64 scopeid 0x1f\n\tinet6 FD7A:115C:A1E0::2 prefixlen 48\n";
    expect(tunAddresses(ifc)).toEqual(["100.101.102.103", "fd7a:115c:a1e0::2"]);
    expect(tunAddresses("en0: flags=8863<UP>\n\tinet 192.168.1.20 netmask 0xffffff00 broadcast 192.168.1.255\n")).toEqual([]);
    expect(["100.64.0.1", "100.127.255.255", "fd7a:115c:a1e0::1"].map(inTailnet)).toEqual([true, true, true]);
    expect(["100.63.255.255", "100.128.0.1", "100.64.0.999", "fd7a:115c:a1e1::1", "192.168.64.1"].map(inTailnet)).toEqual([false, false, false, false, false]);
  });
});

describe("one guard pass", () => {
  test("loads the rules from standard input, reads them back, and reports OK", async () => {
    const sys = new FakeSys();
    pf(sys);
    const r = await guardOnce(sys, CFG);
    expect(r.ok).toBe(true);
    expect(r.tun).toBe("utun99");
    expect(sys.calls.find((c) => c.args.includes("-f"))?.stdin).toBe(anchorRules("utun99"));
  });

  test("each time the rules were gone, at any uptime: Screen Sharing's states off Tailscale go, and the time is recorded", async () => {
    const kills = (sys: FakeSys) => sys.calls.filter((c) => c.cmd === PFCTL && c.args[0] === "-k").map((c) => c.args.join(" "));
    const gone = (sys: FakeSys) => {
      let loaded = false;
      sys.responders.push((cmd, args) => {
        if (cmd !== PFCTL) return undefined;
        if (args.join(" ") === "-s states") {
          return { code: 0, stdout: ["en0 tcp 192.168.1.20:5900 <- 192.168.1.30:51234       ESTABLISHED:ESTABLISHED", "utun99 tcp 100.64.0.2:5900 <- 100.101.1.1:50000       ESTABLISHED:ESTABLISHED", "bridge100 tcp 192.168.64.5:50111 -> 140.82.112.3:443       ESTABLISHED:ESTABLISHED"].join("\n"), stderr: "" };
        }
        if (args.join(" ") !== `-a ${ANCHOR} -s rules`) return undefined;
        const out = loaded ? expectedLoaded("utun99").join("\n") : "";
        loaded = true;
        return { code: 0, stdout: out, stderr: "" };
      });
      pf(sys);
    };
    // The guard's first pass: the rules were never in place, so they didn't go missing, though the states still go.
    const first = new FakeSys();
    gone(first);
    expect((await guardOnce(first, CFG)).missingAt).toBeUndefined();
    expect(kills(first)).toEqual(["-k 192.168.1.30", "-k 0.0.0.0/0 -k 192.168.1.30"]);
    const sys = new FakeSys();
    gone(sys);
    const r = await guardOnce(sys, CFG, { ok: true, detail: "x", at: sys.now() - 2000, tun: "utun99", inPlaceBoot: sys.bootUuid });
    expect(r.missingAt).toBe(sys.now());
    // The LAN viewer's states go both ways; the tailnet session and the VM's connection stay.
    expect(kills(sys)).toEqual(["-k 192.168.1.30", "-k 0.0.0.0/0 -k 192.168.1.30"]);
    expect(sys.calls.some((c) => c.cmd === PFCTL && c.args.join(" ") === "-F states")).toBe(false);
    const steady = new FakeSys();
    pf(steady);
    expect((await guardOnce(steady, CFG, r)).missingAt).toBe(r.missingAt);
    expect(kills(steady)).toEqual([]);
  });

  test("rules once in place this boot and then gone count as missing, through a failed pass, a failed load or a restart", async () => {
    const BOOT = "11111111-2222-3333-4444-555555555555";
    const at = (o: Parameters<typeof pf>[1], id = BOOT) => {
      const sys = new FakeSys();
      sys.bootUuid = id;
      pf(sys, o);
      return sys;
    };
    const ok = await guardOnce(at({}), CFG);
    expect(ok).toMatchObject({ ok: true, inPlaceBoot: BOOT });
    expect(ok.missingAt).toBeUndefined();
    const failed = await guardOnce(at({ main: "" }), CFG, ok);
    expect(failed).toMatchObject({ ok: false, inPlaceBoot: BOOT });
    const gone = at({ shown: "" });
    expect((await guardOnce(gone, CFG, failed)).missingAt).toBe(gone.now());
    const badLoad = at({ shown: "", load: 1 });
    expect(await guardOnce(badLoad, CFG, ok)).toMatchObject({ ok: false, missingAt: badLoad.now() });
    const restarted = at({ shown: "" });
    expect((await guardOnce(restarted, CFG, { ...ok, at: ok.at - 3600_000 })).missingAt).toBe(restarted.now());
    // After a restart of the Mac, the first pass finds nothing: never in place this boot.
    expect((await guardOnce(at({ shown: "" }, "99999999-2222-3333-4444-555555555555"), CFG, ok)).missingAt).toBeUndefined();
  });

  test("Tailscale down on the utun: the pass is OK and says the tun isn't up", async () => {
    const { tunUp, tunAddress } = await import("../src/guard.ts");
    expect(tunUp("utun99: flags=8051<UP>\n\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff\n")).toBe(true);
    expect(tunUp("utun99: flags=8051<UP>\n\tinet 10.0.0.1 netmask 0xffffff00\n")).toBe(false);
    expect(tunUp("utun99: flags=8051<UP>\n\tinet 100.128.0.1 netmask 0xffffff00\n")).toBe(false);
    expect(tunAddress("\tinet 100.101.102.103 --> 100.101.102.103 netmask 0xffffffff\n")).toBe("100.101.102.103");
    expect(tunAddress("\tinet 100.101.102.999 --> x\n")).toBeNull();
    const sys = new FakeSys();
    pf(sys);
    sys.responders.push((cmd) => (cmd === "/sbin/ifconfig" ? { code: 1, stdout: "", stderr: "does not exist" } : undefined));
    expect(await guardOnce(sys, CFG)).toMatchObject({ ok: true, tunUp: false });
  });

  test("turns pf on when it's off", async () => {
    const sys = new FakeSys();
    pf(sys, { enabled: false });
    expect((await guardOnce(sys, CFG)).ok).toBe(true);
    expect(sys.calls.some((c) => c.cmd === PFCTL && c.args[0] === "-E")).toBe(true);
  });

  test("fails when macOS's anchors aren't in pf's main rules, the rules don't load or read back, or pf won't turn on", async () => {
    for (const o of [{ main: "pass all\n" }, { load: 1 }, { shown: "pass in all\n" }, { enabled: false }]) {
      const sys = new FakeSys();
      pf(sys, o);
      if (o.enabled === false) sys.responders.unshift((cmd, args) => (cmd === PFCTL && args[0] === "-E" ? { code: 1, stdout: "", stderr: "no" } : undefined));
      expect((await guardOnce(sys, CFG)).ok).toBe(false);
    }
  });
});

describe("the guard's record and row", () => {
  test("counts only when fresh, root's, not writable by others, and not a link", () => {
    const root = tempRoot();
    const c = ctx(root, HEAD);
    record(c);
    expect(readGuard(c.paths, c.sys.now(), me)?.ok).toBe(true);
    expect(readGuard(c.paths, c.sys.now() + GUARD_FRESH_MS + 1, me)).toBeUndefined();
    expect(readGuard(c.paths, c.sys.now() - 120_000, me)).toBeUndefined(); // from the future
    expect(readGuard(c.paths, c.sys.now(), me + 1)).toBeUndefined(); // someone else's
    chmodSync(c.paths.guardState, 0o666);
    expect(readGuard(c.paths, c.sys.now(), me)).toBeUndefined();
    rmSync(c.paths.guardState);
    const real = join(root, "elsewhere.json");
    writeFileSync(real, JSON.stringify({ ok: true, detail: "x", at: c.sys.now(), tun: "utun99" }));
    symlinkSync(real, c.paths.guardState);
    expect(readGuard(c.paths, c.sys.now(), me)).toBeUndefined();
  });

  test("the row: not OK with no guard, OK with one, and names when the rules went missing", async () => {
    const c = ctx(tempRoot(), HEAD);
    expect((await guardRow(c)).status).not.toBe("OK");
    record(c);
    expect((await guardRow(c)).status).toBe("OK");
    c.sys.clock = Date.UTC(2027, 0, 15, 12, 0);
    writeGuard(c.paths, { ok: true, detail: "x", at: c.sys.now(), tun: "utun99", missingAt: Date.UTC(2027, 0, 15, 9, 30) });
    expect((await guardRow(c)).detail).toContain("09:30 UTC");
  });
});

describe("Screen Sharing and the sharing row", () => {
  type C = CheckContext & { sys: FakeSys };
  const prefs = (c: C, values: Record<string, string>) => {
    mkdirSync(dirname(c.paths.rmPlist), { recursive: true });
    writeFileSync(c.paths.rmPlist, "plist");
    c.sys.responders.unshift((cmd, args) => {
      if (cmd !== "/usr/bin/plutil" || args[0] !== "-extract") return undefined;
      const v = values[args[1]!];
      return v === undefined ? { code: 1, stdout: "", stderr: `No value at that key path: ${args[1]}` } : v === "ERR" ? { code: 1, stdout: "", stderr: "permission denied" } : { code: 0, stdout: v, stderr: "" };
    });
  };
  // Each row: Screen Sharing on, behind a live guard, for pat, unless its setup says otherwise.
  const rows: [string, "OK" | "FAIL", (c: C) => void, C?][] = [
    ["for pat behind a live guard", "OK", () => {}],
    ["pat and the default admins' group", "OK", (c) => void c.sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/dscl" && args.includes("/Groups/com.apple.access_screensharing") ? { code: 0, stdout: "GroupMembership: pat\nNestedGroups: ABCDEFAB-CDEF-ABCD-EFAB-CDEF00000050\n", stderr: "" } : undefined))],
    ["VNC and ask-permission settings left off", "OK", (c) => prefs(c, { VNCLegacyConnectionsEnabled: "false", ScreenSharingReqPermEnabled: "false" })],
    ["nobody named in taskbox.json", "FAIL", (c) => void (c.cfg = CFG)],
    ["no guard record", "FAIL", (c) => rmSync(c.paths.guardState)],
    ["a stale record", "FAIL", (c) => record(c, { at: 0 })],
    ["a failed record", "FAIL", (c) => record(c, { ok: false })],
    ["a record for another interface", "FAIL", (c) => record(c, { tun: "utun7" })],
    ...(
      [
        [null, "every user"],
        ["GroupMembership: pat admin\n", "admin beside pat"],
        ["GroupMembership: pat\nNestedGroups: 11111111-2222-3333-4444-555555555555\n", "a group beside pat"],
        ["GroupMembership:\n", "nobody listed"],
      ] as const
    ).map(([out, who]): [string, "FAIL", (c: C) => void] => [`allowed for ${who}`, "FAIL", (c) => void c.sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/dscl" && args.includes("/Groups/com.apple.access_screensharing") ? (out === null ? { code: 56, stdout: "", stderr: "not found" } : { code: 0, stdout: out, stderr: "" }) : undefined))]),
    ...["*.22", "*.3283", "*.445"].map((local): [string, "FAIL", (c: C) => void] => [`another sharing port ${local}`, "FAIL", (c) => void c.sys.responders.unshift((cmd) => (cmd === "/usr/sbin/netstat" ? { code: 0, stdout: listen(local), stderr: "" } : undefined))]),
    ["a VNC password in the settings", "FAIL", (c) => prefs(c, { VNCLegacyConnectionsEnabled: "true" })],
    ["a VNC password as 1", "FAIL", (c) => prefs(c, { VNCLegacyConnectionsEnabled: "1" })],
    ["a VNC password file", "FAIL", (c) => (mkdirSync(dirname(c.paths.vncPassword), { recursive: true }), writeFileSync(c.paths.vncPassword, "x"))],
    ["anyone may ask permission", "FAIL", (c) => prefs(c, { ScreenSharingReqPermEnabled: "true" })],
    ["settings taskbox can't read", "FAIL", (c) => prefs(c, { VNCLegacyConnectionsEnabled: "ERR" })],
    ["a user taskbox can't look up", "FAIL", (c) => void c.sys.responders.unshift((cmd) => (cmd === "/usr/sbin/dseditgroup" ? { code: 64, stdout: "", stderr: "Group not found" } : undefined))],
    ["a user who is an admin", "FAIL", (c) => void c.sys.responders.unshift((cmd, args) => (cmd === "/usr/sbin/dseditgroup" && args.includes("pat") ? { code: 0, stdout: "", stderr: "" } : undefined))],
  ];
  test.each(rows)("%s: %s", async (_name, status, setup) => {
    const c = ctx(tempRoot(), listen("*.5900"));
    record(c);
    access(c.sys, "GroupMembership: pat\n");
    setup(c);
    expect((await sharingOff(c)).status).toBe(status);
  });

  test("Screen Sharing turned on in launchd, or answering on 127.0.0.1, needs the guard too", async () => {
    const a = ctx(tempRoot(), HEAD);
    a.sys.responders.push((cmd) => (cmd === "/bin/launchctl" ? { code: 0, stdout: '\t"com.apple.screensharing" => enabled\n', stderr: "" } : undefined));
    expect((await sharingOff(a)).status).toBe("FAIL");
    const b = ctx(tempRoot(), HEAD);
    b.sys.tcpProbe = async (_h: string, port: number) => (port === 5900 ? "open" : "refused");
    expect((await sharingOff(b)).status).toBe("FAIL");
  });

  test("the configured users are the list", async () => {
    const c = ctx(tempRoot(), listen("*.5900"), { ...CFG, accounts: { ...CFG.accounts, people: ["pat", "render"] } });
    record(c);
    access(c.sys, "GroupMembership: render pat\n");
    expect(listFine(await readScreenSharingList(c), c.cfg.accounts.people)).toBe(true);
  });
});

describe("the agent row", () => {
  // A made agent: hidden, no AuthenticationAuthority, off the disk's unlock list, taskbox's shell and home.
  const agent = (o: { hidden?: string; authority?: boolean; unlocks?: boolean; admin?: boolean; shell?: string; home?: string } = {}) => {
    const d = ctx(tempRoot(), HEAD);
    mkdirSync(d.paths.agentHome!, { recursive: true });
    const guid = "00000000-0000-0000-0000-000000000471";
    d.sys.responders.unshift((cmd, args) => {
      const out = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (cmd === "/usr/bin/id") return out("471\n");
      if (cmd === "/usr/sbin/dseditgroup") return { code: o.admin ? 0 : 67, stdout: "", stderr: "" };
      if (cmd === "/usr/sbin/diskutil") return out(o.unlocks ? `+-- ${guid}\n` : "");
      if (cmd !== "/usr/bin/dscl") return undefined;
      const key = args[3];
      if (key === "IsHidden") return out(`dsAttrTypeNative:IsHidden: ${o.hidden ?? "1"}\n`);
      // A key the account doesn't have reads "No such key", with exit 0 (dscl-output.test.ts).
      if (key === "ShadowHashData") return out("No such key: ShadowHashData\n");
      if (key === "AuthenticationAuthority") return o.authority ? out("AuthenticationAuthority: ;ShadowHash;HASHLIST:<SALTED-SHA512-PBKDF2>\n") : out("No such key: AuthenticationAuthority\n");
      if (key === "GeneratedUID") return out(`GeneratedUID: ${guid}\n`);
      if (key === "UserShell") return out(`UserShell: ${o.shell ?? "/opt/taskbox/bin/taskbox-shell"}\n`);
      if (key === "NFSHomeDirectory") return out(`NFSHomeDirectory: ${o.home ?? d.paths.agentHome}\n`);
      return undefined;
    });
    return d;
  };

  test("OK on a made agent; FAIL on a full shell, a home elsewhere, login window, a password, disk unlock, or admin", async () => {
    const { agentRow } = await import("../src/checks.ts");
    expect((await agentRow(agent())).status).toBe("OK");
    for (const o of [{ shell: "/bin/zsh" }, { home: "/Users/taskbox-agent" }, { hidden: "0" }, { authority: true }, { unlocks: true }, { admin: true }]) {
      expect({ o, status: (await agentRow(agent(o))).status }).toEqual({ o, status: "FAIL" });
    }
  });

  test("a home taskbox's agent could write fails; a folder only its owner opens is out of reach", async () => {
    const { agentRow } = await import("../src/checks.ts");
    const d = agent();
    const home = d.paths.agentHome!;
    mkdirSync(join(home, ".config"), { recursive: true });
    chmodSync(join(home, ".config"), 0o777);
    expect((await agentRow(d)).status).toBe("FAIL");
    chmodSync(join(home, ".config"), 0o755);
    mkdirSync(join(home, "Music", "x"), { recursive: true });
    if (process.getuid!() !== 0) {
      chmodSync(join(home, "Music"), 0o000);
      expect((await agentRow(d)).status).toBe("OK");
      chmodSync(join(home, "Music"), 0o311);
      expect((await agentRow(d)).status).toBe("FAIL");
    }
    chmodSync(join(home, "Music"), 0o700);
  });

  test("missing: SKIP before the first install, FAIL after it", async () => {
    const { agentRow } = await import("../src/checks.ts");
    const c = ctx(tempRoot(), HEAD);
    c.sys.responders.unshift((cmd) => (cmd === "/usr/bin/id" ? { code: 1, stdout: "", stderr: "no such user" } : undefined));
    expect((await agentRow(c)).status).toBe("SKIP");
    mkdirSync(dirname(c.paths.accountsRecord), { recursive: true });
    writeFileSync(c.paths.accountsRecord, JSON.stringify({ made: {} }));
    expect((await agentRow(c)).status).toBe("FAIL");
  });

  test("a link or someone else's folder in the agent's home stops the install", async () => {
    const { placeAgent } = await import("../src/install.ts");
    const { writeRecord } = await import("../src/accounts.ts");
    const sys = new FakeSys();
    const p = paths(tempRoot(), testBox());
    mkdirSync(join(p.agentHome!, ".."), { recursive: true });
    symlinkSync("/tmp", p.agentHome!);
    sys.responders.unshift((cmd) => (cmd === "/usr/bin/id" ? { code: 0, stdout: "504\n", stderr: "" } : cmd === "/usr/sbin/dseditgroup" ? { code: 67, stdout: "", stderr: "" } : cmd === "/usr/bin/dscl" ? { code: 0, stdout: "", stderr: "" } : undefined));
    const d = { sys, paths: p, say: () => {}, chown: () => {}, rootUid: process.getuid!() } as unknown as Parameters<typeof placeAgent>[0];
    writeRecord({ chown: () => {}, rootUid: process.getuid!() }, p.accountsRecord, { made: { "taskbox-agent": { role: "agent", uid: 504 } } });
    await expect(placeAgent(d, "taskbox-agent")).rejects.toThrow("isn't taskbox's");
  });
});

describe("a VM waiting for a job", () => {
  test("goes when Screen Sharing starts listening with no guard", async () => {
    const sys = new FakeSys();
    sys.onSpawn = () => {};
    let on = false;
    sys.responders.unshift((cmd) => (cmd === "/usr/sbin/netstat" && on ? { code: 0, stdout: listen("*.5900"), stderr: "" } : undefined));
    const d = loopDeps(sys, tempRoot());
    // The guard's record of starts is read as root's: the tester stands in for root.
    d.checks = { ...d.checks, rootUid: process.getuid!() };
    void sys.sleep(60_000).then(() => (on = true));
    expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("prestart-failed");
    expect(sys.tartCalls().at(-1)).toMatch(/^delete job-/);
  });
});

describe("taskbox.json", () => {
  const write = (extra: Record<string, unknown>) => {
    const dir = tempRoot();
    writeFileSync(join(dir, "taskbox.json"), JSON.stringify({ ...CFG, ...extra }));
    return dir;
  };
  test("takes accounts and old keys that agree; refuses the service as agent or person, old keys that disagree, and a name that isn't a utun", () => {
    const accounts = { service: "taskbox", agent: "taskbox-agent", people: ["pat"] };
    expect(loadConfig(write({ accounts, tailscaleTun: "utun99" })).accounts).toEqual(accounts);
    expect(loadConfig(write({ accounts, remoteUser: "taskbox-agent", screenSharingUsers: ["pat"] })).accounts).toEqual(accounts);
    for (const bad of [{ accounts: { ...accounts, agent: "taskbox" } }, { accounts: { ...accounts, people: ["TaskBox"] } }, { accounts: { ...accounts, agent: "" } }, { accounts, remoteUser: "other" }, { accounts, screenSharingUsers: [] }, { accounts: null }, { tailscaleTun: "en0" }, { tailscaleTun: "utun" }]) {
      expect(() => loadConfig(write(bad))).toThrow();
    }
  });
});

describe("the guard's watch", () => {
  test("reads the rules every 2 s, writes the record each time, and puts gone rules back at once", async () => {
    const { guardWatch, GUARD_TICK_MS } = await import("../src/guard.ts");
    const sys = new FakeSys();
    quietBox(sys);
    servicesObey(sys);
    let ticks = 0;
    let wiped = false;
    let loads = 0;
    sys.sleep = async (ms: number) => {
      sys.clock += ms;
      ticks++;
      if (ticks === 3) wiped = true; // as if something reloaded pf
    };
    sys.responders.push((cmd, args) => {
      if (cmd === "/usr/sbin/sysctl") return { code: 0, stdout: `{ sec = 1799992800, usec = 0 }\n`, stderr: "" };
      if (cmd !== PFCTL) return undefined;
      const a = args.join(" ");
      if (a === `-a ${ANCHOR} -f -`) {
        loads++;
        wiped = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (a === `-a ${ANCHOR} -s rules`) return { code: 0, stdout: wiped ? "" : expectedLoaded("utun99").join("\n"), stderr: "" };
      return undefined;
    });
    pf(sys);
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.guardState), { recursive: true });
    await guardWatch(sys, CFG, p, () => ticks < 6, async () => undefined);
    expect(loads).toBe(2); // the first pass, then once when the rules went missing
    const rec = readGuard(p, sys.now(), me)!;
    expect(rec.at).toBe(sys.now());
    expect(rec.missingAt).toBe(1_800_000_000_000 + 3 * GUARD_TICK_MS);
  });
});

describe("sealing the guest", () => {
  test("turns SSH off, sets a password nobody keeps, and finds the guest out of the box's reach", async () => {
    const { sealGuest } = await import("../src/loop.ts");
    const sys = new FakeSys();
    sys.runVM("job-x");
    expect(await sealGuest(loopDeps(sys, tempRoot()), "job-x")).toBe("blocked");
    const execs = sys.calls.filter((c) => c.cmd.endsWith("/tart") && c.args[0] === "exec").map((c) => c.args.slice(2).join(" "));
    expect(execs[0]).toBe("/usr/bin/sudo -n /bin/launchctl disable system/com.openssh.sshd");
    expect(execs[1]).toBe("/usr/bin/sudo -n /bin/launchctl bootout system/com.openssh.sshd");
    expect(execs[2]).toMatch(/^\/usr\/bin\/sudo -n \/usr\/bin\/dscl \. -passwd \/Users\/admin admin [A-Za-z0-9_-]{32}$/);
    // Each VM gets its own password.
    const sys2 = new FakeSys();
    sys2.runVM("job-y");
    await sealGuest(loopDeps(sys2, tempRoot()), "job-y");
    const pw = (s: FakeSys) => s.calls.find((c) => c.args.includes("-passwd"))!.args.at(-1);
    expect(pw(sys)).not.toBe(pw(sys2));
  });

  test("a refusal or an answer from the guest means the box could reach it, and the VM goes before its runner", async () => {
    for (const probe of ["refused", "open"] as const) {
      const sys = new FakeSys();
      sys.vmProbe = probe;
      const d = loopDeps(sys, tempRoot());
      sys.onSpawn = () => {};
      expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("failed");
      expect(sys.spawned.some((p) => p.args[0] === "exec")).toBe(false); // no runner started
      expect(sys.tartCalls().at(-1)).toMatch(/^delete job-/);
    }
  });

  test("a guest that refuses a step is deleted too, but SSH already off is fine", async () => {
    const { sealGuest } = await import("../src/loop.ts");
    const off = new FakeSys();
    off.runVM("job-x");
    off.responders.unshift((cmd, args) => (cmd.endsWith("/tart") && args.includes("bootout") ? { code: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" } : undefined));
    expect(await sealGuest(loopDeps(off, tempRoot()), "job-x")).toBe("blocked");
    const bad = new FakeSys();
    bad.runVM("job-x");
    bad.responders.unshift((cmd, args) => (cmd.endsWith("/tart") && args.includes("-passwd") ? { code: 10, stdout: "", stderr: "eDSAuthFailed" } : undefined));
    expect(await sealGuest(loopDeps(bad, tempRoot()), "job-x")).not.toBe("blocked");
  });
});

describe("a VM start and the guard", () => {
  test("reads whether the guard checked after the start, and whether its rules went missing then", async () => {
    const { vmStartGuard } = await import("../src/loop.ts");
    const r = { ok: true, detail: "x", tun: "utun99" };
    expect(vmStartGuard(undefined, 100)).toEqual({ read: false, rulesWentMissing: false });
    expect(vmStartGuard({ ...r, at: 90 }, 100)).toEqual({ read: false, rulesWentMissing: false });
    expect(vmStartGuard({ ...r, at: 150 }, 100)).toEqual({ read: true, rulesWentMissing: false });
    // A loss on record with no mono time is judged by the wall clock, once the start's mono reads.
    expect(vmStartGuard({ ...r, at: 150, missingAt: 50 }, 100, [], 1)).toEqual({ read: true, rulesWentMissing: false });
    // With the start's mono unread, any loss on record refuses.
    expect(vmStartGuard({ ...r, at: 150, missingAt: 50 }, 100)).toEqual({ read: true, rulesWentMissing: true });
    expect(vmStartGuard({ ...r, at: 150, missingAt: 120 }, 100)).toEqual({ read: true, rulesWentMissing: true });
  });

  test("the VM's status file and the loop's state record a loss during a start", async () => {
    const sys = new FakeSys();
    const d = loopDeps(sys, tempRoot());
    d.checks.rootUid = me;
    // The guard found its rules gone just after the VM started. Then the runner takes a job.
    sys.onSpawn = (p) => {
      if (p.args[0] === "run") {
        mkdirSync(dirname(d.paths.guardState), { recursive: true });
        writeGuard(d.paths, { ok: true, detail: "x", at: sys.now() + 1, tun: "utun99", missingAt: sys.now() + 1 });
      }
      if (p.args[0] === "exec") {
        queueMicrotask(() => {
          p.opts.onLine?.("Listening for Jobs");
          p.opts.onLine?.("Running job: integration");
          p.exit(0);
        });
      }
    };
    expect(await oneJob(d, () => "c0ffee0", "c0ffee0")).toBe("done");
    const status = sys.calls.find((c) => c.stdin?.includes('"softnetBlock"'));
    expect(JSON.parse(status!.stdin!).guardAtStart).toEqual({ read: true, rulesWentMissing: true });
    expect(JSON.parse(readFileSync(d.paths.loopState, "utf8")).vmStartGuard.rulesWentMissing).toBe(true);
  });
});

describe("the Tailscale row", () => {
  test("wants the box signed in, tagged, with SSH on, Tailscale's DNS off, and taskbox's own tailscaled", async () => {
    const { tailscaleRow } = await import("../src/checks.ts");
    const c = ctx(tempRoot(), HEAD);
    let status = { BackendState: "Running", Self: { Tags: ["tag:taskbox"] } };
    let prefs: Record<string, unknown> = { RunSSH: true, CorpDNS: false, RouteAll: false, ExitNodeID: "", ExitNodeIP: "", AdvertiseRoutes: null, RunWebClient: false, AppConnector: { Advertise: false } };
    let serve: unknown = {};
    c.sys.responders.unshift((cmd, args) => (cmd.endsWith("/tailscale") ? { code: 0, stdout: JSON.stringify(args.includes("serve") ? serve : args.includes("status") ? status : prefs), stderr: "" } : undefined));
    // The app's own tailscaled plist is what the row compares the installed one with.
    const daemon = readFileSync(join(import.meta.dir, "../launchd/local.taskbox.tailscaled.plist"), "utf8");
    mkdirSync(join(c.paths.app, "launchd"), { recursive: true });
    writeFileSync(join(c.paths.app, "launchd/local.taskbox.tailscaled.plist"), daemon);
    mkdirSync(dirname(c.paths.tailscaledPlist), { recursive: true });
    const fails = async (fact: string) => expect(await tailscaleRow(c)).toMatchObject({ status: "FAIL", detail: expect.stringContaining(fact) });
    const passes = async () => expect((await tailscaleRow(c)).status).toBe("OK");
    // The socket's folder missing; then the LaunchDaemon not taskbox's, or with file copying.
    await fails("taskbox-tailscale is missing");
    socketDirOk(c);
    tailnetPinned(c.paths);
    await fails("LaunchDaemon isn't taskbox's");
    writeFileSync(c.paths.tailscaledPlist, daemon.replace(/\s*<key>TS_SSH_DISABLE_SFTP<\/key>\s*<string>true<\/string>/, ""));
    await fails("file copying");
    writeFileSync(c.paths.tailscaledPlist, daemon);
    let env = "\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin\n\t\tTS_SSH_DISABLE_FORWARDING => true\n\t\tTS_SSH_DISABLE_SFTP => true\n\t\tSHELL => /opt/taskbox/bin/taskbox-shell\n\t\tXPC_SERVICE_NAME => local.taskbox.tailscaled\n";
    let loaded = true;
    c.sys.responders.unshift((cmd, args) =>
      cmd === "/bin/launchctl" && args[0] === "print"
        ? loaded
          ? { code: 0, stdout: `system/local.taskbox.tailscaled = {\n\tdefault environment = {\n\t\tTS_SSH_DISABLE_SFTP => true\n\t}\n\n\tenvironment = {\n${env}\t}\n\n\tstate = running\n}\n`, stderr: "" }
          : { code: 113, stdout: "Bad request.\n", stderr: "" }
        : undefined,
    );
    // tailscaled's log: there, and readable by admins only.
    await fails("log isn't kept");
    mkdirSync(dirname(c.paths.tailscaledLog), { recursive: true });
    writeFileSync(c.paths.tailscaledLog, "", { mode: 0o644 });
    chmodSync(c.paths.tailscaledLog, 0o644);
    await fails("every user can read");
    chmodSync(c.paths.tailscaledLog, 0o640);
    expect(await tailscaleRow(c)).toMatchObject({ status: "OK", detail: expect.stringContaining("tag:taskbox") });
    // A box with its own tag wants that one.
    c.cfg = { ...c.cfg, tailnetTag: "tag:taskbox-studio" };
    await fails("isn't tagged tag:taskbox-studio");
    status = { BackendState: "Running", Self: { Tags: ["tag:taskbox-studio"] } };
    await passes();
    c.cfg = { ...c.cfg, tailnetTag: undefined };
    status = { BackendState: "Running", Self: { Tags: ["tag:taskbox"] } };
    const good = env;
    for (const bad of [good.replace("TS_SSH_DISABLE_SFTP => true", "TS_SSH_DISABLE_SFTP => false"), good.replace(/\t\tSHELL.*\n/, ""), `${good}\t\tTS_DEBUG_ENV_FILE => /tmp/x\n`, good.replace("TS_SSH_DISABLE_FORWARDING => true", "TS_SSH_DISABLE_FORWARDING => 1")]) {
      env = bad;
      await fails("other settings than taskbox's");
    }
    env = good;
    loaded = false;
    await fails("isn't running taskbox's tailscaled");
    loaded = true;
    mkdirSync(dirname(c.paths.tailscaledEnvFile), { recursive: true });
    writeFileSync(c.paths.tailscaledEnvFile, "TS_SSH_DISABLE_SFTP=false\n");
    await fails("tailscaled-env.txt");
    rmSync(c.paths.tailscaledEnvFile);
    await passes();
    for (const [s, fact] of [[{ BackendState: "Running", Self: { Tags: [] } }, "isn't tagged"], [{ BackendState: "NeedsLogin", Self: { Tags: ["tag:taskbox"] } }, "NeedsLogin"]] as const) {
      status = s as unknown as typeof status;
      await fails(fact);
    }
    status = { BackendState: "Running", Self: { Tags: ["tag:taskbox"] } };
    const goodPrefs = prefs;
    for (const bad of [{ RunSSH: false }, { CorpDNS: true }, { RouteAll: true }, { ExitNodeID: "n123" }, { AdvertiseRoutes: ["10.0.0.0/8"] }, { RunWebClient: true }, { AppConnector: { Advertise: true } }]) {
      prefs = { ...goodPrefs, ...bad };
      expect((await tailscaleRow(c)).status).toBe("FAIL");
    }
    prefs = goodPrefs;
    for (const s of [{ TCP: { 443: { HTTPS: true } } }, { AllowFunnel: { "x:443": true } }]) {
      serve = s;
      await fails("Serve or Funnel");
    }
    // With nothing served, Tailscale prints null: nothing served, not unreadable.
    serve = null;
    await passes();
  });
});

describe("the install's Tailscale sign-in", () => {
  type Said = string[];
  const up = async (sys: FakeSys, tag?: string): Promise<Said> => {
    const { tailscaleUp } = await import("../src/install.ts");
    const said: Said = [];
    await tailscaleUp({ sys, paths: paths(tempRoot(), testBox()), say: (l: string) => said.push(l) } as never, "taskbox-1", tag);
    return said;
  };
  const answers = (sys: FakeSys, status: (args: string[]) => object | undefined) =>
    sys.responders.unshift((cmd, args) => {
      if (!cmd.endsWith("/tailscale")) return undefined;
      if (args.includes("set")) return { code: 0, stdout: "", stderr: "" };
      const s = status(args);
      return s ? { code: 0, stdout: JSON.stringify(s), stderr: "" } : undefined;
    });

  test("signs in with SSH on, Tailscale's DNS and routes off, and the tag", async () => {
    const sys = new FakeSys();
    answers(sys, () => ({ BackendState: "NeedsLogin" }));
    sys.onSpawn = (p) => queueMicrotask(() => p.exit(0));
    await up(sys);
    expect(sys.spawned[0]!.args.slice(1)).toEqual(["up", "--ssh", "--accept-dns=false", "--accept-routes=false", "--exit-node=", "--advertise-routes=", "--advertise-exit-node=false", "--advertise-connector=false", "--advertise-tags=tag:taskbox", "--hostname=taskbox-1", "--timeout=15m"]);
  });

  test("a box's own tag: signed in again only when the box carries another", async () => {
    for (const [tags, again] of [[["tag:taskbox"], true], [["tag:taskbox-studio"], false]] as const) {
      const sys = new FakeSys();
      answers(sys, (args) => (args.includes("status") ? { BackendState: "Running", Self: { Tags: tags } } : undefined));
      sys.onSpawn = (p) => queueMicrotask(() => p.exit(0));
      await up(sys, "tag:taskbox-studio");
      expect(sys.spawned.length).toBe(again ? 1 : 0);
      if (again) expect(sys.spawned[0]!.args).toContain("--advertise-tags=tag:taskbox-studio");
    }
  });

  test("an update waits while Tailscale starts and never asks a signed-in box to sign in; still starting, it changes nothing", async () => {
    const sys = new FakeSys();
    let reads = 0;
    answers(sys, (args) => (args.includes("status") ? { BackendState: ++reads < 3 ? "Starting" : "Running" } : undefined));
    expect((await up(sys)).join("\n")).not.toContain("Sign the box in");
    expect(sys.spawned).toEqual([]);
    expect(reads).toBe(4); // three while it starts, one more to pin the tailnet
    const slow = new FakeSys();
    answers(slow, () => ({ BackendState: "Starting" }));
    await up(slow);
    expect(slow.spawned).toEqual([]);
    expect(slow.calls.some((c) => c.args.includes("set"))).toBe(false);
  });

  test("an update of a signed-in box turns routes, exit nodes, app connectors and the web client off", async () => {
    const sys = new FakeSys();
    answers(sys, () => ({ BackendState: "Running" }));
    await up(sys);
    const set = sys.calls.find((c) => c.cmd.endsWith("/tailscale") && c.args.includes("set"));
    expect(set!.args.slice(set!.args.indexOf("set"))).toEqual(["set", "--ssh", "--accept-dns=false", "--accept-routes=false", "--exit-node=", "--advertise-routes=", "--advertise-exit-node=false", "--advertise-connector=false", "--webclient=false"]);
    expect(sys.spawned).toEqual([]);
  });
});
