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
  const dir = join(r, "Library/Application Support/Workshop");
  mkdirSync(join(dir, "network"), { recursive: true });
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, "network/softnet"), "softnet");
  writeFileSync(join(dir, "network/LICENSE"), "FSL");
  chmodSync(join(dir, "network"), 0o700);
  writeFileSync(join(dir, "binding.json"), '{"uid":501}');
  mkdirSync(join(r, "usr/local/bin"), { recursive: true });
  symlinkSync("/Applications/Workshop.app/Contents/Helpers/workshop", join(r, "usr/local/bin/workshop"));
  const receipt = o.receipt ?? true;
  writeFileSync(join(r, "pkgutil"), `#!/bin/sh\necho "pkgutil $*" >> "${r}/calls.log"\ncase "$1" in --pkg-info) exit ${receipt ? 0 : 1} ;; esac\nexit 0\n`);
  chmodSync(join(r, "pkgutil"), 0o755);
  return r;
}

function run(root: string) {
  const r = spawnSync("/bin/sh", [SCRIPT], { env: { WORKSHOP_UNINSTALL_TEST: root }, encoding: "utf8" });
  const calls = existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8") : "";
  return { code: r.status, out: r.stdout + r.stderr, calls };
}

describe("Remove's root step", () => {
  test("removes the link, Softnet, the account record, the folder and the receipt, and says each", () => {
    const r = mac();
    const dir = join(r, "Library/Application Support/Workshop");
    writeFileSync(join(dir, "moved-from-v3.txt"), "Removed:\n");
    const x = run(r);
    expect(x.code).toBe(0);
    for (const p of ["usr/local/bin/workshop", "Library/Application Support/Workshop"]) expect(there(join(r, p))).toBe(false);
    expect(there(join(r, "usr/local/bin"))).toBe(true);
    expect(x.out).toContain("removed: the workshop command");
    expect(x.out).toContain("removed: Softnet, the VMs' network filter");
    expect(x.out).toContain("removed: the record of this Mac's Workshop account");
    expect(x.out).toContain("removed: the note about taskbox v3");
    expect(x.out).toContain("removed: the installer's record of workshop");
    expect(x.out).not.toContain("left:");
    expect(x.calls).toContain("pkgutil --forget is.seams.workshop");
  });

  test("run again, it finds nothing and says nothing", () => {
    const r = mac({ receipt: false });
    run(r);
    const x = run(r);
    expect(x.code).toBe(0);
    expect(x.out.trim()).toBe("");
  });

  test("a link that isn't Workshop's, or a file, at /usr/local/bin/workshop stays", () => {
    const r = mac();
    rmSync(join(r, "usr/local/bin/workshop"));
    symlinkSync("/opt/homebrew/bin/other", join(r, "usr/local/bin/workshop"));
    expect(run(r).out).toContain("left: ");
    expect(there(join(r, "usr/local/bin/workshop"))).toBe(true);
    rmSync(join(r, "usr/local/bin/workshop"));
    writeFileSync(join(r, "usr/local/bin/workshop"), "someone's own");
    expect(run(r).out).toMatch(/left: .*a file, not Workshop's link/);
    expect(readFileSync(join(r, "usr/local/bin/workshop"), "utf8")).toBe("someone's own");
  });

  test("Softnet's folder swapped for a symlink: the link goes, never what it points at", () => {
    const r = mac();
    const outside = join(r, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "softnet"), "not Workshop's");
    const sn = join(r, "Library/Application Support/Workshop/network");
    rmSync(sn, { recursive: true });
    symlinkSync(outside, sn);
    const x = run(r);
    expect(x.out).toContain("removed: a symlink at");
    expect(readFileSync(join(outside, "softnet"), "utf8")).toBe("not Workshop's");
  });

  test("a symlink inside Softnet's folder is removed as a link: its target stays", () => {
    const r = mac();
    const outside = join(r, "precious");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(r, "Library/Application Support/Workshop/network/extra"));
    run(r);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(there(join(r, "Library/Application Support/Workshop"))).toBe(false);
  });

  test("files Workshop didn't place keep the folder, and are named", () => {
    const r = mac();
    writeFileSync(join(r, "Library/Application Support/Workshop/notes.txt"), "mine");
    const x = run(r);
    expect(x.out).toMatch(/left: .*Workshop \(it holds files Workshop didn't put there: notes\.txt/);
    expect(readFileSync(join(r, "Library/Application Support/Workshop/notes.txt"), "utf8")).toBe("mine");
    expect(there(join(r, "Library/Application Support/Workshop/binding.json"))).toBe(false);
  });

  test("a folder others may write is left whole: what's in it could be swapped", () => {
    const r = mac();
    chmodSync(join(r, "Library/Application Support/Workshop"), 0o777);
    const x = run(r);
    expect(x.out).toContain("isn't root's alone");
    expect(there(join(r, "Library/Application Support/Workshop/binding.json"))).toBe(true);
  });

  test("the folder itself a symlink: left, and nothing it points at is touched", () => {
    const r = mac();
    const real = join(r, "elsewhere");
    mkdirSync(real);
    writeFileSync(join(real, "binding.json"), "keep");
    rmSync(join(r, "Library/Application Support/Workshop"), { recursive: true });
    symlinkSync(real, join(r, "Library/Application Support/Workshop"));
    expect(run(r).out).toContain("a symlink, not Workshop's folder");
    expect(readFileSync(join(real, "binding.json"), "utf8")).toBe("keep");
  });

  test("not root and not a test: it refuses", () => {
    const r = spawnSync("/bin/sh", [SCRIPT], { env: {}, encoding: "utf8" });
    if (process.getuid!() === 0) return;
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("only Workshop's Remove runs this");
  });

  test("Softnet's folder from before v4.0.0-rc.6, the account's own, goes whole: a link in it is removed as a link", () => {
    const r = mac();
    const old = join(r, "Library/Application Support/Workshop/softnet");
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
    expect(x.out).toContain(`left: ${r}/usr/local/bin/workshop (its folder isn't root's alone: delete it yourself with rm ${r}/usr/local/bin/workshop)`);
    expect(there(join(r, "usr/local/bin/workshop"))).toBe(true);
  });

  test("Remove hands root the script's text from the signed app, never a file in the bundle the account could change", () => {
    const remove = readFileSync(join(import.meta.dir, "../app/Sources/Remove.swift"), "utf8");
    expect(remove).toContain("admin(Uninstall.script)");
    expect(remove).not.toContain("Contents/Resources/uninstall");
    expect(readFileSync(join(import.meta.dir, "../app/build.sh"), "utf8")).not.toContain("uninstall");
    expect(existsSync(join(import.meta.dir, "../src/shell/setup/uninstall"))).toBe(false);
  });
});
