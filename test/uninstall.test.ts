// Remove's root step (app/Sources/Uninstall.swift), run on a made-up Mac in a temp folder: it takes away exactly
// what the pkg placed as root, says each thing it removed, acts only in folders of root's alone, follows no
// symlink, and leaves anything else.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmp } from "./tmpclean.ts";

const SWIFT = join(import.meta.dir, "../app/Sources/Uninstall.swift");
// The script's text, as the app hands it to root.
const uninstallScript = (): string => /static let script = #"""\n([\s\S]*?)\n"""#/.exec(readFileSync(SWIFT, "utf8"))![1]!;
const SCRIPT = join(tmp("uninstall-script-"), "uninstall");
writeFileSync(SCRIPT, uninstallScript());

const there = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

// The Mac as the pkg leaves it: the link, Softnet in root's closed folder, the record, the receipt.
function mac(o: { receipt?: boolean } = {}): string {
  const r = tmp("uninstall-");
  const dir = join(r, "Library/Application Support/Taskbox");
  mkdirSync(join(dir, "network"), { recursive: true });
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, "network/softnet"), "softnet");
  writeFileSync(join(dir, "network/LICENSE"), "FSL");
  chmodSync(join(dir, "network"), 0o700);
  writeFileSync(join(dir, "binding.json"), '{"uid":501}');
  mkdirSync(join(r, "usr/local/bin"), { recursive: true });
  symlinkSync("/Applications/Taskbox.app/Contents/Helpers/taskbox", join(r, "usr/local/bin/taskbox"));
  const receipt = o.receipt ?? true;
  writeFileSync(join(r, "pkgutil"), `#!/bin/sh\necho "pkgutil $*" >> "${r}/calls.log"\ncase "$1" in --pkg-info) exit ${receipt ? 0 : 1} ;; esac\nexit 0\n`);
  chmodSync(join(r, "pkgutil"), 0o755);
  return r;
}

function run(root: string) {
  const r = spawnSync("/bin/sh", [SCRIPT], { env: { TASKBOX_UNINSTALL_TEST: root }, encoding: "utf8" });
  const calls = existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8") : "";
  return { code: r.status, out: r.stdout + r.stderr, calls };
}

// The host-work account the helper made, as the directory service and its record have it.
const GUID = "A8BE58A8-A906-43DD-9297-BE97226AA9EB";
function withHostAccount(r: string, o: { uid?: number; recordUid?: number } = {}) {
  const own = join(r, "Library/Application Support/Taskbox/is.seams.taskbox.host");
  mkdirSync(own, { recursive: true });
  chmodSync(own, 0o755);
  writeFileSync(join(own, "account.json"), JSON.stringify({ uid: o.recordUid ?? 401, guid: GUID.toLowerCase(), version: "4.0.0.9" }));
  mkdirSync(join(r, "Users/mac-host/jobs"), { recursive: true });
  writeFileSync(join(r, "dscl"), `#!/bin/sh
echo "dscl $*" >> "${r}/calls.log"
case "$2 $3" in
  "-search /Users") [ "$5" = "${GUID}" ] && printf 'mac-host\t\tGeneratedUID = (\n    ${GUID}\n)\n' ;;
  "-search /Groups") [ "$5" = 402 ] && printf 'mac-host\t\tPrimaryGroupID = (\n    402\n)\n' ;;
  "-read /Users/mac-host") case "$4" in UniqueID) echo "UniqueID: ${o.uid ?? 401}" ;; NFSHomeDirectory) echo "NFSHomeDirectory: /Users/mac-host" ;; PrimaryGroupID) echo "PrimaryGroupID: 402" ;; esac ;;
esac
exit 0
`);
  writeFileSync(join(r, "pkill"), `#!/bin/sh\necho "pkill $*" >> "${r}/calls.log"\n`);
  chmodSync(join(r, "dscl"), 0o755);
  chmodSync(join(r, "pkill"), 0o755);
}

describe("Remove's root step", () => {
  test("deletes the host-work account by its recorded UID and GeneratedUID: its processes, record, group, home and the helper's record", () => {
    const r = mac();
    withHostAccount(r);
    const x = run(r);
    expect(x.calls).toContain("pkill -9 -U 401");
    expect(x.calls).toContain("dscl . -delete /Users/mac-host");
    expect(x.calls).toContain("dscl . -delete /Groups/mac-host");
    expect(there(join(r, "Users/mac-host"))).toBe(false);
    expect(x.out).toContain("removed: the hidden account host jobs ran in (mac-host), its group and its home folder (/Users/mac-host)");
    expect(x.out).toContain("removed: the helper's record of that account");
    expect(there(join(r, "Library/Application Support/Taskbox"))).toBe(false);
  });

  test("an account whose UID no longer matches the record is someone else's: it and its home stay", () => {
    const r = mac();
    withHostAccount(r, { uid: 405 });
    const x = run(r);
    expect(x.calls).not.toContain("-delete");
    expect(x.calls).not.toContain("pkill");
    expect(there(join(r, "Users/mac-host/jobs"))).toBe(true);
    expect(x.out).toContain("removed: the helper's record of that account");
  });


  test("removes the link, Softnet, the account record, the folder and the receipt, and says each", () => {
    const r = mac();
    const dir = join(r, "Library/Application Support/Taskbox");
    writeFileSync(join(dir, "moved-from-v3.txt"), "Removed:\n");
    const x = run(r);
    expect(x.code).toBe(0);
    for (const p of ["usr/local/bin/taskbox", "Library/Application Support/Taskbox"]) expect(there(join(r, p))).toBe(false);
    expect(there(join(r, "usr/local/bin"))).toBe(true);
    expect(x.out).toContain("removed: the taskbox command");
    expect(x.out).toContain("removed: Softnet, the VMs' network filter");
    expect(x.out).toContain("removed: the record of this Mac's taskbox account");
    expect(x.out).toContain("removed: the note about taskbox v3");
    expect(x.out).toContain("removed: the installer's record of taskbox");
    expect(x.out).not.toContain("left:");
    expect(x.calls).toContain("pkgutil --forget is.seams.taskbox");
  });

  test("run again, it finds nothing and says nothing", () => {
    const r = mac({ receipt: false });
    run(r);
    const x = run(r);
    expect(x.code).toBe(0);
    expect(x.out.trim()).toBe("");
  });

  test("a link that isn't taskbox's, or a file, at /usr/local/bin/taskbox stays", () => {
    const r = mac();
    rmSync(join(r, "usr/local/bin/taskbox"));
    symlinkSync("/opt/homebrew/bin/other", join(r, "usr/local/bin/taskbox"));
    expect(run(r).out).toContain("left: ");
    expect(there(join(r, "usr/local/bin/taskbox"))).toBe(true);
    rmSync(join(r, "usr/local/bin/taskbox"));
    writeFileSync(join(r, "usr/local/bin/taskbox"), "someone's own");
    expect(run(r).out).toMatch(/left: .*a file, not taskbox's link/);
    expect(readFileSync(join(r, "usr/local/bin/taskbox"), "utf8")).toBe("someone's own");
  });

  test("Softnet's folder swapped for a symlink: the link goes, never what it points at", () => {
    const r = mac();
    const outside = join(r, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "softnet"), "not taskbox's");
    const sn = join(r, "Library/Application Support/Taskbox/network");
    rmSync(sn, { recursive: true });
    symlinkSync(outside, sn);
    const x = run(r);
    expect(x.out).toContain("removed: a symlink at");
    expect(readFileSync(join(outside, "softnet"), "utf8")).toBe("not taskbox's");
  });

  test("a symlink inside Softnet's folder is removed as a link: its target stays", () => {
    const r = mac();
    const outside = join(r, "precious");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(r, "Library/Application Support/Taskbox/network/extra"));
    run(r);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(there(join(r, "Library/Application Support/Taskbox"))).toBe(false);
  });

  test("files taskbox didn't place keep the folder, and are named", () => {
    const r = mac();
    writeFileSync(join(r, "Library/Application Support/Taskbox/notes.txt"), "mine");
    const x = run(r);
    expect(x.out).toMatch(/left: .*Taskbox \(it holds files taskbox didn't put there: notes\.txt/);
    expect(readFileSync(join(r, "Library/Application Support/Taskbox/notes.txt"), "utf8")).toBe("mine");
    expect(there(join(r, "Library/Application Support/Taskbox/binding.json"))).toBe(false);
  });

  test("a folder others may write is left whole: what's in it could be swapped", () => {
    const r = mac();
    chmodSync(join(r, "Library/Application Support/Taskbox"), 0o777);
    const x = run(r);
    expect(x.out).toContain("isn't root's alone");
    expect(there(join(r, "Library/Application Support/Taskbox/binding.json"))).toBe(true);
  });

  test("the folder itself a symlink: left, and nothing it points at is touched", () => {
    const r = mac();
    const real = join(r, "elsewhere");
    mkdirSync(real);
    writeFileSync(join(real, "binding.json"), "keep");
    rmSync(join(r, "Library/Application Support/Taskbox"), { recursive: true });
    symlinkSync(real, join(r, "Library/Application Support/Taskbox"));
    expect(run(r).out).toContain("a symlink, not taskbox's folder");
    expect(readFileSync(join(real, "binding.json"), "utf8")).toBe("keep");
  });

  test("not root and not a test: it refuses", () => {
    const r = spawnSync("/bin/sh", [SCRIPT], { env: {}, encoding: "utf8" });
    if (process.getuid!() === 0) return;
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("only Taskbox's Remove runs this");
  });

  test("Softnet's folder from before v4.0.0-rc.6, the account's own, goes whole: a link in it is removed as a link", () => {
    const r = mac();
    const old = join(r, "Library/Application Support/Taskbox/softnet");
    mkdirSync(old);
    writeFileSync(join(old, "softnet"), "old");
    const precious = join(r, "precious");
    writeFileSync(precious, "keep");
    symlinkSync(precious, join(old, "link"));
    const x = run(r);
    expect(x.out).toContain(`removed: Softnet, the VMs' network filter (${old})`);
    expect(there(old)).toBe(false);
    expect(readFileSync(precious, "utf8")).toBe("keep");
  });

  test("the command's folder isn't root's alone: the link stays, with what to do", () => {
    const r = mac();
    chmodSync(join(r, "usr/local/bin"), 0o777);
    const x = run(r);
    expect(x.out).toContain(`left: ${r}/usr/local/bin/taskbox (its folder isn't root's alone: delete it yourself with rm ${r}/usr/local/bin/taskbox)`);
    expect(there(join(r, "usr/local/bin/taskbox"))).toBe(true);
  });

  test("Remove hands root the script's text from the signed app, never a file in the bundle the account could change", () => {
    const remove = readFileSync(join(import.meta.dir, "../app/Sources/Remove.swift"), "utf8");
    expect(remove).toContain("admin(Uninstall.script)");
    expect(remove).not.toContain("Contents/Resources/uninstall");
    expect(readFileSync(join(import.meta.dir, "../app/build.sh"), "utf8")).not.toContain("uninstall");
    expect(existsSync(join(import.meta.dir, "../src/shell/setup/uninstall"))).toBe(false);
  });
});
