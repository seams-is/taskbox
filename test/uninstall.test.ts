// Remove's root step (src/shell/setup/uninstall), run on a made-up Mac in a temp folder: it takes away exactly
// what the pkg placed as root, says each thing it removed, follows no symlink, and leaves anything else.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../src/shell/setup/uninstall");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const there = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

// The Mac as the pkg leaves it: the link, Softnet in the account's closed folder, the record, the receipt.
function mac(o: { receipt?: boolean } = {}): string {
  const r = mkdtempSync(join(tmpdir(), "uninstall-"));
  dirs.push(r);
  const dir = join(r, "Library/Application Support/Taskbox");
  mkdirSync(join(dir, "softnet"), { recursive: true });
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, "softnet/softnet"), "softnet");
  writeFileSync(join(dir, "softnet/LICENSE"), "FSL");
  chmodSync(join(dir, "softnet"), 0o700);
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

describe("Remove's root step", () => {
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
    const sn = join(r, "Library/Application Support/Taskbox/softnet");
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
    symlinkSync(outside, join(r, "Library/Application Support/Taskbox/softnet/extra"));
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

  test("the app carries it, sealed by its signature, and Remove runs it from there", () => {
    expect(readFileSync(join(import.meta.dir, "../app/build.sh"), "utf8")).toContain('"$repo/src/shell/setup/uninstall" "$app/Contents/Resources/uninstall"');
    expect(readFileSync(join(import.meta.dir, "../app/Sources/Remove.swift"), "utf8")).toContain('"Contents/Resources/uninstall"');
  });
});
