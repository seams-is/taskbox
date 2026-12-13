// The pkg's preinstall, the move from taskbox v3, run on a made-up Mac in a temp folder with the system
// commands as recording stand-ins: it removes v3's root parts and its files in each Library, deletes only the
// accounts v3 made (and only while they match its record), says what it did, and touches nothing of a person's.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { tmp } from "./tmpclean.ts";

const SCRIPT = join(import.meta.dir, "../src/shell/setup/preinstall");

function put(root: string, rel: string, text = "x"): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

// Stand-ins: each records its argv in calls.log. dscl answers from a table; pfctl shows rules in one anchor.
function stubs(dir: string, users: Record<string, { uid: number; guid: string; home?: string; realName?: string }>): void {
  const table = Object.entries(users)
    .map(([n, u]) => `${n} ${u.uid} ${u.guid} ${u.home ?? `/Users/${n}`} ${(u.realName ?? n).replace(/ /g, "_")}`)
    .join("\n");
  writeFileSync(join(dir, "users"), `${table}\n`);
  const rec = `echo "$(basename "$0") $*" >> "${dir}/calls.log"`;
  const scripts: Record<string, string> = {
    launchctl: rec,
    sysadminctl: rec,
    dseditgroup: rec,
    pkill: `${rec}\nexit 1`,
    sudo: `${rec}\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"`, // runs it as this test's user
    pfctl: `${rec}\ncase "$*" in *250.taskbox*"-s rules"*) echo "block drop in proto tcp to port 5900" ;; esac`,
    dscl: `${rec}
if [ "$2" = -list ]; then awk '{ print $1, $2 }' "${dir}/users"; exit 0; fi
name=$(basename "$3")
line=$(awk -v n="$name" '$1 == n' "${dir}/users")
[ -n "$line" ] || exit 56
set -- $line "$4"
case "$6" in UniqueID) echo "UniqueID: $2" ;; GeneratedUID) echo "GeneratedUID: $3" ;; NFSHomeDirectory) echo "NFSHomeDirectory: $4" ;; RealName) echo "RealName: $(echo "$5" | tr _ ' ')" ;; esac`,
  };
  for (const [n, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, n), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, n), 0o755);
  }
}

function run(root: string, bin: string) {
  const r = spawnSync("/bin/sh", [SCRIPT, "pkg", "/", root], { env: { WORKSHOP_PREINSTALL_TEST: bin, TMPDIR: bin }, encoding: "utf8" });
  const calls = existsSync(join(bin, "calls.log")) ? readFileSync(join(bin, "calls.log"), "utf8") : "";
  return { code: r.status, out: r.stdout + r.stderr, calls };
}

const there = (root: string, rel: string) => {
  try {
    lstatSync(join(root, rel));
    return true;
  } catch {
    return false;
  }
};

describe("the move from taskbox v3 (the pkg's preinstall)", () => {
  test("on a Mac with no v3 it does nothing and says nothing", () => {
    const root = tmp("pre-root-");
    const bin = tmp("pre-bin-");
    stubs(bin, {});
    put(root, "Users/alice/Library/Application Support/taskbox/state.json", "{}");
    const r = run(root, bin);
    expect(r.code).toBe(0);
    expect(r.calls).toBe("");
    expect(there(root, "Library/Application Support/Workshop/moved-from-v3.txt")).toBe(false);
    expect(there(root, "Users/alice/Library/Application Support/taskbox/state.json")).toBe(true);
  });

  test("the old command link goes, v3's or taskbox v4's: Workshop's is /usr/local/bin/workshop", () => {
    for (const [target, kept] of [
      ["/opt/taskbox/bin/taskbox", false],
      ["/Applications/Taskbox.app/Contents/Helpers/taskbox", false],
      ["/Users/alice/Applications/Taskbox.app/Contents/Helpers/taskbox", false],
    ] as const) {
      const root = tmp("pre-root-");
      const bin = tmp("pre-bin-");
      chmodSync(root, 0o755);
      stubs(bin, {});
      put(root, "opt/taskbox-keys/k"); // v3 is here
      mkdirSync(join(root, "usr/local/bin"), { recursive: true, mode: 0o755 });
      symlinkSync(target, join(root, "usr/local/bin/taskbox"));
      expect([target, run(root, bin).code]).toEqual([target, 0]);
      expect([target, there(root, "usr/local/bin/taskbox")]).toEqual([target, kept]);
    }
  });

  test("a v3 box and a v3 Mac: v3's parts go, a person's things stay, and the report says which", () => {
    const root = tmp("pre-root-");
    const bin = tmp("pre-bin-");
    const G = (n: number) => `0000000${n}-AAAA-BBBB-CCCC-DDDDDDDDDDDD`;
    stubs(bin, {
      ci: { uid: 502, guid: G(1) },
      "taskbox-agent": { uid: 470, guid: G(2), home: "/private/var/taskbox-agent" },
      taskboxpool1: { uid: 471, guid: G(3) },
      taskboxnet: { uid: 473, guid: G(7), home: "/var/empty" },
      _taskboxgh: { uid: 999, guid: G(4) }, // not the account v3 recorded
      bob: { uid: 501, guid: G(5) },
      "taskbox-agents": { uid: 401, guid: G(6), realName: "taskbox agents" },
    });
    put(root, "opt/taskbox-state/accounts.json", JSON.stringify({
      inUse: { service: "ci" },
      made: {
        ci: { role: "service", uid: 502, guid: G(1) },
        "taskbox-agent": { role: "agent", uid: 470, guid: G(2).toLowerCase() },
        taskboxpool1: { role: "pool", uid: 471, guid: G(3) },
        _taskboxgh: { role: "gh", uid: 472, guid: G(4) },
        taskboxnet: { role: "net", uid: 473, guid: G(7) },
        bob: { role: "person", uid: 501, guid: G(5) },
      },
      groups: { "taskbox-pool": { gid: 480 } },
    }));
    for (const f of [
      "opt/taskbox/bin/taskbox", "opt/taskbox-3.0.0-rc.9-abc123/app/x", "opt/taskbox-keys/actions-key.pem", "Library/LaunchDaemons/local.taskbox.guard.plist",
      "Library/LaunchDaemons/local.taskbox.tailscaled.plist", "Library/LaunchAgents/local.taskbox.loop.plist", "etc/sudoers.d/taskbox-agents", "etc/paths.d/taskbox",
      "private/var/log/taskbox-guard.log", "private/var/run/taskbox-guard.json", "private/var/db/taskbox-tailscale/state",
      "Users/alice/Library/LaunchAgents/local.taskbox.notify.plist", "Users/alice/Library/Application Support/taskbox/current/bun",
      "Users/alice/Library/Application Support/taskbox/releases/x", "Users/alice/Library/Application Support/taskbox/config.json", "Users/alice/Library/Application Support/taskbox/bin/taskbox",
    ]) put(root, f);
    const mine = ["etc/sudoers.d/someone-else", "Users/alice/Documents/mine.txt", "Users/alice/Library/Application Support/taskbox/state.json", "Users/ci/.tart/vms/img/disk.img", "Library/LaunchDaemons/com.example.other.plist", "opt/homebrew/bin/x"];
    for (const f of mine) put(root, f);
    put(root, "Users/alice/.zprofile", 'export PATH="/x:$PATH" # added by taskbox\n');
    mkdirSync(join(root, "usr/local/bin"), { recursive: true });
    symlinkSync("/opt/taskbox/bin/taskbox", join(root, "usr/local/bin/taskbox"));

    const r = run(root, bin);
    expect(r.code).toBe(0);
    // v3's parts are gone.
    for (const f of ["opt/taskbox", "opt/taskbox-3.0.0-rc.9-abc123", "opt/taskbox-keys", "opt/taskbox-state", "Library/LaunchDaemons/local.taskbox.guard.plist", "Library/LaunchDaemons/local.taskbox.tailscaled.plist",
      "Library/LaunchAgents/local.taskbox.loop.plist", "etc/sudoers.d/taskbox-agents", "etc/paths.d/taskbox", "private/var/log/taskbox-guard.log", "private/var/run/taskbox-guard.json",
      "private/var/db/taskbox-tailscale", "usr/local/bin/taskbox", "Users/alice/Library/LaunchAgents/local.taskbox.notify.plist", "Users/alice/Library/Application Support/taskbox/current",
      "Users/alice/Library/Application Support/taskbox/releases", "Users/alice/Library/Application Support/taskbox/config.json", "Users/alice/Library/Application Support/taskbox/bin"]) expect([f, there(root, f)]).toEqual([f, false]);
    // A person's things stay, the .zprofile line included.
    for (const f of [...mine, "Users/alice/.zprofile"]) expect([f, there(root, f)]).toEqual([f, true]);
    expect(readFileSync(join(root, "Users/alice/.zprofile"), "utf8")).toContain("added by taskbox");
    // Services stopped; only the anchor with rules flushed; only the accounts v3 made and that still match.
    expect(r.calls).toContain("launchctl bootout system/local.taskbox.guard");
    expect(r.calls).toContain("launchctl bootout system/local.taskbox.tailscaled");
    expect(r.calls).toContain("launchctl bootout gui/502/local.taskbox.loop");
    expect(r.calls).toContain("pfctl -a com.apple/250.taskbox -F all");
    expect(r.calls).not.toContain("pfctl -a com.apple/240.taskbox-ws -F all");
    const deleted = r.calls.split("\n").filter((l) => l.startsWith("sysadminctl")).sort();
    expect(deleted).toEqual(["sysadminctl -deleteUser taskbox-agent -keepHome", "sysadminctl -deleteUser taskbox-agents -keepHome", "sysadminctl -deleteUser taskboxnet -keepHome", "sysadminctl -deleteUser taskboxpool1 -keepHome"]);
    expect(r.calls).toContain("dseditgroup -o delete taskbox-pool");
    // The report, which the app shows once.
    const report = readFileSync(join(root, "Library/Application Support/Workshop/moved-from-v3.txt"), "utf8");
    expect(report).toContain("the LaunchDaemon local.taskbox.guard");
    expect(report).toContain("the account taskboxpool1, which taskbox v3 made (its home folder /Users/taskboxpool1 is kept");
    expect(report).toContain("- the account taskboxnet, which taskbox v3 made\n"); // no home folder worth a word
    expect(report).toContain("the account _taskboxgh: it isn't the one taskbox v3 made, so it was left alone");
    expect(report).toContain("the account ci, which ran taskbox v3's work");
    expect(report).toContain('marked "added by taskbox"');
    expect(report).not.toContain("bob");
    // Run again: nothing of v3 is left, so it does nothing.
    rmSync(join(bin, "calls.log"));
    const again = run(root, bin);
    expect(again.code).toBe(0);
    expect(again.calls).toBe("");
  }, 30_000);

  test("in an account's home it follows no symlink: what a link points at stays, and v3's own files there go as the account", () => {
    const root = tmp("pre-root-");
    const bin = tmp("pre-bin-");
    stubs(bin, {});
    const v3 = ["Library/LaunchAgents/local.taskbox.notify.plist", "Library/Application Support/taskbox/current/bun", "Library/Application Support/taskbox/config.json"];
    // mallory's Library, and carol's taskbox folder, are links to files that aren't theirs (root's, here a stand-in).
    for (const f of v3) put(root, `private/var/root/${f}`);
    mkdirSync(join(root, "Users/mallory"), { recursive: true });
    symlinkSync(join(root, "private/var/root/Library"), join(root, "Users/mallory/Library"));
    put(root, "Users/carol/Library/LaunchAgents/keep");
    mkdirSync(join(root, "Users/carol/Library/Application Support"), { recursive: true });
    symlinkSync(join(root, "private/var/root/Library/Application Support/taskbox"), join(root, "Users/carol/Library/Application Support/taskbox"));
    for (const f of v3) put(root, `Users/alice/${f}`);
    const r = run(root, bin);
    expect(r.code).toBe(0);
    for (const f of v3) expect([f, there(root, `private/var/root/${f}`)]).toEqual([f, true]);
    for (const f of v3) expect([f, there(root, `Users/alice/${f}`)]).toEqual([f, false]);
    expect(r.calls).toContain(`sudo -n -u #${process.getuid!()} -- /bin/rm -rf -- ${root}/Users/alice/Library/Application Support/taskbox/current`);
    const report = readFileSync(join(root, "Library/Application Support/Workshop/moved-from-v3.txt"), "utf8");
    expect(report).toContain(`${root}/Users/mallory/Library/LaunchAgents/local.taskbox.notify.plist wasn't deleted: a folder on its way is a symlink`);
    expect(report).toContain(`taskbox v3's files in ${root}/Users/mallory/Library/Application Support/taskbox weren't deleted`);
    expect(report).toContain(`taskbox v3's files in ${root}/Users/carol/Library/Application Support/taskbox weren't deleted`);
  });
  test("before Installer places anything: Workshop's folder is made root's alone, and a symlink or a folder others may write stops the install", () => {
    const root = tmp("pre-root-");
    const bin = tmp("pre-bin-");
    stubs(bin, {});
    expect(run(root, bin).code).toBe(0);
    const dir = join(root, "Library/Application Support/Workshop");
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(lstatSync(dir).mode & 0o777).toBe(0o755);

    chmodSync(dir, 0o777);
    let r = run(root, bin);
    expect(r.code).toBe(1);
    expect(r.out).toContain("isn't a folder of root's that only root can change");
    expect(r.out).toContain("Delete it, then open the installer again");

    rmSync(dir, { recursive: true });
    const elsewhere = join(root, "Library/LaunchDaemons");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, dir);
    r = run(root, bin);
    expect(r.code).toBe(1);
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);

    rmSync(dir);
    mkdirSync(join(root, "Applications"));
    symlinkSync(elsewhere, join(root, "Applications/Workshop.app"));
    r = run(root, bin);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Workshop.app is a symlink, so Workshop wasn't installed");
  });

  test("v3's files outside a home are removed only from folders of root's alone; others are named, not removed", () => {
    const root = tmp("pre-root-");
    const bin = tmp("pre-bin-");
    stubs(bin, {});
    put(root, "etc/sudoers.d/taskbox-agents");
    put(root, "Library/LaunchDaemons/local.taskbox.guard.plist");
    chmodSync(join(root, "etc/sudoers.d"), 0o777);
    const r = run(root, bin);
    expect(r.code).toBe(0);
    expect(there(root, "etc/sudoers.d/taskbox-agents")).toBe(true);
    expect(there(root, "Library/LaunchDaemons/local.taskbox.guard.plist")).toBe(false);
    expect(readFileSync(join(root, "Library/Application Support/Workshop/moved-from-v3.txt"), "utf8")).toContain(`${root}/etc/sudoers.d/taskbox-agents wasn't deleted: its folder isn't root's alone`);
  });

  test("not root and not a test: it refuses", () => {
    if (process.getuid!() === 0) return;
    const r = spawnSync("/bin/sh", [SCRIPT, "pkg", "/", "/"], { env: {}, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("only Installer runs this");
  });
});

// TEMPORARY, the rename release only: delete with the preinstall's move from taskbox v4.
describe("the move from taskbox v4, Workshop's old name (the pkg's preinstall)", () => {
  test("its agent stops and its app quits; its root folder becomes Workshop's; its apps and command go; a person's files stay", () => {
    const root = tmp("pre-root-");
    const bin = tmp("pre-bin-");
    chmodSync(root, 0o755);
    stubs(bin, { alice: { uid: 501, guid: "00000001-AAAA-BBBB-CCCC-DDDDDDDDDDDD" } });
    put(root, "Library/Application Support/Taskbox/binding.json", '{"uid":501}');
    chmodSync(join(root, "Library/Application Support/Taskbox"), 0o755);
    put(root, "Applications/Taskbox.app/Contents/Info.plist");
    put(root, "Users/alice/Applications/Taskbox.app/Contents/Info.plist");
    put(root, "Users/alice/Library/Application Support/taskbox/state.json", "{}");
    mkdirSync(join(root, "usr/local/bin"), { recursive: true, mode: 0o755 });
    symlinkSync("/Applications/Taskbox.app/Contents/Helpers/taskbox", join(root, "usr/local/bin/taskbox"));
    const r = run(root, bin);
    expect(r.code).toBe(0);
    expect(r.calls).toContain("launchctl bootout gui/501/is.seams.taskbox.agent");
    expect(r.calls).toContain("pkill -x Taskbox");
    expect(readFileSync(join(root, "Library/Application Support/Workshop/binding.json"), "utf8")).toBe('{"uid":501}');
    for (const gone of ["Library/Application Support/Taskbox", "Applications/Taskbox.app", "Users/alice/Applications/Taskbox.app", "usr/local/bin/taskbox"]) expect([gone, there(root, gone)]).toEqual([gone, false]);
    // The engine's folder is the engine's to carry (src/shell/old-name.ts).
    expect(there(root, "Users/alice/Library/Application Support/taskbox/state.json")).toBe(true);
    expect(r.out).toContain("taskbox, Workshop's old name, is on this Mac: Workshop replaces it");
  });
});
