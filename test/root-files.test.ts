// What runs as root (the pkg's preinstall and postinstall, Remove's script in Uninstall.swift) acts only in
// folders that are root's alone. Their one check, enter, is the same in all three; here it is run against
// hostile folders: a symlink, a folder others may write, someone else's, and a path swapped back and forth
// between the real folder and a symlink while it checks.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const SCRIPTS = {
  preinstall: readFileSync(join(REPO, "src/shell/setup/preinstall"), "utf8"),
  postinstall: readFileSync(join(REPO, "src/shell/setup/postinstall"), "utf8"),
  uninstall: /static let script = #"""\n([\s\S]*?)\n"""#/.exec(readFileSync(join(REPO, "app/Sources/Uninstall.swift"), "utf8"))![1]!,
};
// The block between "# --- root's own" and "# --- end", less its first line (which names the other two).
const block = (s: string): string => {
  const m = /# --- root's own[^\n]*\n([\s\S]*?)# --- end\n/.exec(s);
  return m ? m[1]! : "";
};
const ENTER = block(SCRIPTS.postinstall);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "rootfiles-"));
  dirs.push(d);
  return d;
};

// enter DIR in a shell, with the test's user as the owner it wants; prints the inode it ended in, or "refused".
function enter(dir: string, owner = process.getuid!()): string {
  const sh = `OWNER=${owner}\n${ENTER}\nif enter "$1"; then /usr/bin/stat -f %i .; else echo refused; fi`;
  return spawnSync("/bin/sh", ["-c", sh, "sh", dir], { encoding: "utf8" }).stdout.trim();
}

describe("root's own folders", () => {
  test("the check is the same in the preinstall, the postinstall and Remove's script", () => {
    expect(ENTER).toContain("enter() {");
    for (const [name, s] of Object.entries(SCRIPTS)) expect([name, block(s)]).toEqual([name, ENTER]);
  });

  test("a real folder of the owner's that no one else may write: in, by its own inode", () => {
    const d = join(temp(), "Taskbox");
    mkdirSync(d, { mode: 0o755 });
    expect(enter(d)).toBe(String(statSync(d).ino));
    chmodSync(d, 0o700);
    expect(enter(d)).toBe(String(statSync(d).ino));
  });

  test("refused: a symlink to a good folder, a folder its group or others may write, someone else's, not a folder", () => {
    const t = temp();
    const good = join(t, "good");
    mkdirSync(good, { mode: 0o755 });
    symlinkSync(good, join(t, "link"));
    expect(enter(join(t, "link"))).toBe("refused");
    for (const mode of [0o775, 0o757, 0o777]) {
      chmodSync(good, mode);
      expect([mode.toString(8), enter(good)]).toEqual([mode.toString(8), "refused"]);
    }
    chmodSync(good, 0o755);
    expect(enter(good, process.getuid!() + 1)).toBe("refused"); // as if root wanted it and the account owns it
    expect(enter("/usr")).toBe("refused"); // root's, not the test's user's
    writeFileSync(join(t, "file"), "");
    expect(enter(join(t, "file"))).toBe("refused");
    expect(enter(join(t, "missing"))).toBe("refused");
  });

  test("a path swapped between the real folder and a symlink while it checks: it never ends up in the other folder", () => {
    const t = temp();
    const real = join(t, "real"), evil = join(t, "evil"), p = join(t, "Taskbox");
    mkdirSync(real, { mode: 0o755 });
    mkdirSync(evil, { mode: 0o755 }); // the owner's too, and closed: only the swap could send it there
    const realIno = String(statSync(real).ino);
    // The swapper renames the real folder in and out and puts a symlink in its place, until the checks end
    // (and within 20 s whatever happens).
    const sh = `OWNER=${process.getuid!()}
${ENTER}
( end=$(($(/bin/date +%s) + 20)); while [ ! -e "${t}/stop" ] && [ $(/bin/date +%s) -lt $end ]; do
    /bin/mv "${real}" "${p}" 2>/dev/null; /bin/sleep 0.002; /bin/mv "${p}" "${real}" 2>/dev/null
    /bin/ln -s "${evil}" "${p}" 2>/dev/null; /bin/sleep 0.002; /bin/rm -f "${p}" 2>/dev/null
  done ) &
i=0
while [ $i -lt 400 ]; do
  ( if enter "${p}"; then /usr/bin/stat -f %i .; else echo refused; fi )
  i=$((i + 1))
done
: > "${t}/stop"
wait`;
    const out = spawnSync("/bin/sh", ["-c", sh], { encoding: "utf8", timeout: 60_000 }).stdout.trim().split("\n");
    const entered = out.filter((l) => l !== "refused");
    expect(out.length).toBe(400);
    expect(entered.every((l) => l === realIno)).toBe(true);
    // Both happened: some checks found the real folder, the others a symlink or nothing.
    expect(entered.length).toBeGreaterThan(0);
    expect(entered.length).toBeLessThan(400);
  }, 70_000);

  test("Remove's script and the pkg's scripts read their test stand-ins only when not run as root", () => {
    for (const [name, s] of Object.entries(SCRIPTS)) {
      const asRoot = s.indexOf('if [ "$(/usr/bin/id -u)" = 0 ]; then');
      const testVar = s.search(/TASKBOX_(PRE|POST|UN)INSTALL_TEST:-/);
      expect([name, asRoot > 0, testVar > asRoot]).toEqual([name, true, true]);
    }
  });
});
