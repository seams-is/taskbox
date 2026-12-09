// The pkg's postinstall, run on a made-up Mac in a temp folder with the test's user standing in for root: it
// records the account, lets only that account open Softnet's folder and gives it the app, and with a hostile
// filesystem (symlinks, folders others may write, hard links to files elsewhere) it refuses, names the path and
// says what to do, and changes nothing it was pointed at.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(import.meta.dir, "../src/shell/setup/postinstall");
const ME = userInfo().username;
const GUID = "0000000A-AAAA-BBBB-CCCC-DDDDDDDDDDDD";
const STAFF = 20;
// A group the test's user is in that isn't staff: a file still in it was never chowned to the account.
const OTHER = Number(spawnSync("/usr/bin/id", ["-G"], { encoding: "utf8" }).stdout.trim().split(/\s+/).map(Number).find((g) => g !== STAFF) ?? 12);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    spawnSync("/bin/chmod", ["-R", "u+rwx", d]);
    rmSync(d, { recursive: true, force: true });
  }
});

function put(path: string, text = "x", mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  // bun's chmod drops the setuid bit; Apple's keeps it.
  spawnSync("/bin/chmod", [mode.toString(8), path]);
}
const chgrp = (p: string, g = OTHER) => spawnSync("/usr/bin/chgrp", ["-h", String(g), p]);
const gid = (p: string) => lstatSync(p).gid;

// The Mac as Installer leaves it: the app, Softnet in its folder, taskbox's folder; dscl and the screen's
// owner as stand-ins.
function mac() {
  const v = mkdtempSync(join(tmpdir(), "post-vol-"));
  const bin = mkdtempSync(join(tmpdir(), "post-bin-"));
  dirs.push(v, bin);
  chmodSync(v, 0o755);
  const dir = join(v, "Library/Application Support/Taskbox");
  const app = join(v, "Applications/Taskbox.app");
  put(join(app, "Contents/MacOS/Taskbox"), "app", 0o755);
  put(join(app, "Contents/Info.plist"), "<plist/>");
  for (const f of ["Contents/MacOS/Taskbox", "Contents/Info.plist", "Contents/MacOS", "Contents", ""]) chgrp(join(app, f));
  put(join(dir, "network/softnet"), "softnet", 0o4755);
  put(join(dir, "network/LICENSE"), "FSL");
  chmodSync(join(dir, "network"), 0o700);
  chmodSync(dir, 0o755);
  writeFileSync(join(bin, "console"), "");
  writeFileSync(join(bin, "dscl"), `#!/bin/sh
case "$*" in
  *"-read /Users/${ME} GeneratedUID"*) echo "GeneratedUID: ${GUID}" ;;
  *"-search /Users GeneratedUID ${GUID}"*) printf '${ME}\\t\\tGeneratedUID = (\\n    "${GUID}"\\n)\\n' ;;
  *) exit 56 ;;
esac
`);
  chmodSync(join(bin, "dscl"), 0o755);
  return { v, bin, dir, app };
}

function run(m: { v: string; bin: string }) {
  const r = spawnSync("/bin/sh", [SCRIPT, "pkg", "/", m.v], { env: { TASKBOX_POSTINSTALL_TEST: m.bin }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}
const acl = (p: string) => spawnSync("/bin/ls", ["-led", p], { encoding: "utf8" }).stdout;

describe("the pkg's postinstall", () => {
  test("records the account, lets it alone open Softnet's folder, gives it the app, and removes the old Softnet folder", () => {
    const m = mac();
    put(join(m.dir, "softnet/softnet"), "old", 0o755); // as rc.5 left it: the account's own folder
    const x = run(m);
    expect(x.out).not.toContain("bug");
    expect(x.code).toBe(0);
    const b = join(m.dir, "binding.json");
    expect(JSON.parse(readFileSync(b, "utf8"))).toEqual({ uid: process.getuid!(), guid: GUID, name: ME });
    expect(statSync(b).mode & 0o777).toBe(0o644);
    expect(acl(join(m.dir, "network"))).toContain(`user:${ME} allow search`);
    expect(statSync(join(m.dir, "network")).mode & 0o777).toBe(0o700);
    for (const f of ["", "Contents", "Contents/MacOS/Taskbox", "Contents/Info.plist"]) expect([f, gid(join(m.app, f))]).toEqual([f, STAFF]);
    expect(existsSync(join(m.dir, "softnet"))).toBe(false);
    expect(readdirSync(m.dir).sort()).toEqual(["binding.json", "network"]);
    // Again: the same, and the ACL isn't doubled.
    expect(run(m).code).toBe(0);
    expect(acl(join(m.dir, "network")).match(/allow search/g)).toHaveLength(1);
  });

  test("not root and not a test: it refuses", () => {
    if (process.getuid!() === 0) return;
    const r = spawnSync("/bin/sh", [SCRIPT, "pkg", "/", "/"], { env: {}, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("only Installer runs this");
  });

  test("taskbox's folder a symlink, or a folder others may write: nothing is written, and it says what to do", () => {
    const m = mac();
    const elsewhere = join(m.v, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    rmSync(m.dir, { recursive: true });
    symlinkSync(elsewhere, m.dir);
    let x = run(m);
    expect(x.code).toBe(1);
    expect(x.out).toContain("isn't a folder of root's that only root can change");
    expect(x.out).toContain("Delete it, then open the installer again");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(gid(join(m.app, "Contents/MacOS/Taskbox"))).toBe(OTHER);

    const n = mac();
    chmodSync(n.dir, 0o777);
    x = run(n);
    expect(x.code).toBe(1);
    expect(existsSync(join(n.dir, "binding.json"))).toBe(false);
  });

  test("a hard link in the app to a file elsewhere: the app isn't given, the file stays as it was, the app stays in place", () => {
    const m = mac();
    const precious = join(m.v, "private/etc/sudoers");
    put(precious, "root ALL=(ALL) ALL", 0o440);
    chgrp(precious);
    linkSync(precious, join(m.app, "Contents/Resources-sudoers"));
    const x = run(m);
    expect(x.code).toBe(1);
    expect(x.out).toContain("a hard link");
    expect(x.out).toContain("Contents/Resources-sudoers");
    expect(x.out).toContain(`delete ${m.app}, then open the installer again`);
    expect(gid(precious)).toBe(OTHER);
    expect(gid(join(m.app, "Contents/MacOS/Taskbox"))).toBe(OTHER);
    expect(existsSync(join(m.app, "Contents/Info.plist"))).toBe(true);
    expect(readdirSync(m.dir).filter((f) => f.startsWith("held-app."))).toEqual([]);
    // The rest still happened: the record and Softnet.
    expect(existsSync(join(m.dir, "binding.json"))).toBe(true);
    expect(acl(join(m.dir, "network"))).toContain(`user:${ME} allow search`);
  });

  test("a symlink in the app is given as a link: what it points at stays as it was", () => {
    const m = mac();
    const outside = join(m.v, "Library/LaunchDaemons/x.plist");
    put(outside);
    chgrp(outside);
    symlinkSync(outside, join(m.app, "Contents/link"));
    expect(run(m).code).toBe(0);
    expect(gid(outside)).toBe(OTHER);
    expect(gid(join(m.app, "Contents/link"))).toBe(STAFF);
  });

  test("a fifo in the app: refused, not given", () => {
    const m = mac();
    spawnSync("/usr/bin/mkfifo", [join(m.app, "Contents/pipe")]);
    const x = run(m);
    expect(x.code).toBe(1);
    expect(x.out).toContain("isn't a plain file");
    expect(gid(join(m.app, "Contents/MacOS/Taskbox"))).toBe(OTHER);
  });

  test("the app a symlink: refused, and what it points at stays as it was", () => {
    const m = mac();
    const real = join(m.v, "Users/mallory/Taskbox.app");
    mkdirSync(dirname(real), { recursive: true });
    spawnSync("/bin/mv", [m.app, real]);
    symlinkSync(real, m.app);
    const x = run(m);
    expect(x.code).toBe(1);
    expect(x.out).toContain(`${m.app} isn't a folder, so it wasn't given to ${ME}: delete it, then open the installer again`);
    expect(gid(join(real, "Contents/MacOS/Taskbox"))).toBe(OTHER);
    expect(lstatSync(m.app).isSymbolicLink()).toBe(true);
  });

  test("Softnet's folder a symlink, others may write it, or Softnet a hard link or not setuid: nothing is changed there", () => {
    const cases: [string, (m: ReturnType<typeof mac>) => string][] = [
      ["symlink", (m) => {
        const t = join(m.v, "target");
        mkdirSync(t, { mode: 0o700 });
        put(join(t, "softnet"), "x", 0o4755);
        rmSync(join(m.dir, "network"), { recursive: true });
        symlinkSync(t, join(m.dir, "network"));
        return t;
      }],
      ["writable", (m) => {
        chmodSync(join(m.dir, "network"), 0o777);
        return join(m.dir, "network");
      }],
      ["hard link", (m) => {
        linkSync(join(m.dir, "network/softnet"), join(m.v, "elsewhere-softnet"));
        return join(m.dir, "network");
      }],
      ["not setuid", (m) => {
        chmodSync(join(m.dir, "network/softnet"), 0o755);
        return join(m.dir, "network");
      }],
    ];
    for (const [what, make] of cases) {
      const m = mac();
      const folder = make(m);
      const x = run(m);
      expect([what, x.code]).toEqual([what, 1]);
      expect([what, /Softnet|softnet/.test(x.out) && x.out.includes("Delete") && x.out.includes("then open the installer again")]).toEqual([what, true]);
      expect([what, acl(folder).includes("allow search")]).toEqual([what, false]);
      // The app and the record don't depend on Softnet.
      expect([what, gid(join(m.app, "Contents/MacOS/Taskbox"))]).toEqual([what, STAFF]);
    }
  });

  test("a Mac already bound keeps its account; no one at the screen and none bound: it stops", () => {
    const m = mac();
    put(join(m.dir, "binding.json"), JSON.stringify({ uid: 1, guid: GUID, name: "old-name" }));
    const x = run(m);
    expect(x.out).toContain(`this Mac's taskbox account is ${ME}, recorded before; it is kept`);
    expect(JSON.parse(readFileSync(join(m.dir, "binding.json"), "utf8")).name).toBe(ME);

    const n = mac();
    rmSync(join(n.bin, "console"));
    symlinkSync("/dev/null", join(n.bin, "console")); // root's: "no one is logged in"
    const y = run(n);
    expect(y.code).toBe(1);
    expect(y.out).toContain("no one is logged in at the screen");
  });

  test("Apple's tools by full path, the test stand-ins read only when not root, and no chown outside a held app", () => {
    const s = readFileSync(SCRIPT, "utf8");
    const code = s.split("\n").filter((l) => !/^\s*#/.test(l));
    for (const l of code) expect([l, /(^|[\s;&|(!])(chown|chmod|rm|mv|stat|mktemp|find|plutil|dscl|id|pkill|pgrep|launchctl|sudo|open|awk|grep|tr|sed|head|rmdir)\s/.test(l.replace(/"[^"]*"/g, '""'))]).toEqual([l, false]);
    expect(s.indexOf("TASKBOX_POSTINSTALL_TEST:-")).toBeGreaterThan(s.indexOf('if [ "$(/usr/bin/id -u)" = 0 ]'));
    expect(code.filter((l) => l.includes("chown"))).toEqual([expect.stringContaining('/usr/sbin/chown -R -P "$uid:staff" "$hold/Taskbox.app"')]);
  });
});
