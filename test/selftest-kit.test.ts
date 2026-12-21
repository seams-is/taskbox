// The VM self-test's kit (release/selftest-kit.ts) and its scripts. The kit only collects the release run's pkgs with
// gh (here a fake), and builds and signs nothing. The scripts are checked for syntax and for the parts that run without a VM.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lastGood } from "../release/selftest-kit.ts";
import { tmp } from "./tmpclean.ts";

// The repo by its own path, so a copy without .git (as a test VM gets it) still finds its files.
const REPO = join(import.meta.dir, "..");
const sh = (file: string, ...args: string[]) => spawnSync("/bin/sh", [join(REPO, "release", file), ...args], { encoding: "utf8" });

// The kit with a fake gh: it lists the published releases and "downloads" a pkg for each tag asked for.
function kit(version: string, o: { tags?: string[]; failFor?: string } = {}) {
  const root = tmp("taskbox-kit-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const tags = (o.tags ?? ["v3.0.0", "v4.0.0-rc.5", "v4.0.0-rc.6"]).map((t) => ({ tagName: t }));
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/bash
echo "gh $*" >> "${root}/calls"
case "$1 $2" in
  "release list") echo '${JSON.stringify(tags)}' ;;
  "release download")
    [ "$3" != "${o.failFor ?? "none"}" ] || { echo "release not found" >&2; exit 1; }
    dir=$5; mkdir -p "$dir"; echo "pkg of $3" > "$dir/$7" ;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const out = join(root, "out");
  const r = spawnSync(process.execPath, ["--no-install", join(REPO, "release/selftest-kit.ts"), version, out], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root } });
  return { r, out, calls: existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "" };
}

describe("the kit", () => {
  test("the last good release is the newest published app release below the candidate", () => {
    const tags = ["v4.0.0-rc.7", "v4.0.0-rc.6", "v4.0.0-rc.5", "v4.0.0", "v3.9.0", "junk"];
    expect(lastGood(tags, "4.0.0-rc.7")).toBe("4.0.0-rc.6");
    expect(lastGood(tags, "4.0.0-rc.6")).toBe("4.0.0-rc.5");
    expect(lastGood(tags, "4.0.0-rc.5")).toBeUndefined();
    expect(lastGood(tags, "4.0.1")).toBe("4.0.0");
  });

  test("it collects the candidate's pkg and the last release's, signs nothing and says which versions", () => {
    const k = kit("4.0.0-rc.7");
    expect(k.r.status).toBe(0);
    expect(readFileSync(join(k.out, "app/candidate/Taskbox-v4.0.0-rc.7.pkg"), "utf8")).toBe("pkg of v4.0.0-rc.7\n");
    expect(readFileSync(join(k.out, "app/lastgood/Taskbox-v4.0.0-rc.6.pkg"), "utf8")).toBe("pkg of v4.0.0-rc.6\n");
    expect(readFileSync(join(k.out, "versions"), "utf8")).toBe("4.0.0-rc.7 4.0.0-rc.6\n");
    expect(k.calls).toContain("release list --exclude-drafts");
    expect(readFileSync(join(REPO, "release/selftest-kit.ts"), "utf8")).not.toMatch(/allowed_signers|sshsig|keyPair|signRelease|sign_update/);
  });

  test("no earlier app release to upgrade from, or a draft that can't be read: it says what, and exits 1", () => {
    const none = kit("4.0.0-rc.5");
    expect(none.r.status).toBe(1);
    expect(none.r.stderr).toContain("no published release of 4.0.0 or later below 4.0.0-rc.5");
    const gone = kit("4.0.0-rc.7", { failFor: "v4.0.0-rc.7" });
    expect(gone.r.status).toBe(1);
    expect(gone.r.stderr).toContain("v4.0.0-rc.7's pkg couldn't be downloaded");
    expect(gone.r.stderr).toContain("gh auth status");
  });
});

describe("the scripts", () => {
  for (const f of ["selftest.sh", "selftest-mac.sh", "selftest-guest.sh", "selftest-sip.sh", "selftest-person.sh", "selftest-net.sh", "selftest-net-guest.sh"]) {
    test(`${f} parses`, () => {
      expect(spawnSync("/bin/sh", ["-n", join(REPO, "release", f)]).status).toBe(0);
    });
  }

  test("the Mac's lease: a self-test VM's start time comes from its name, and an old one is past its lease", () => {
    const r = sh("selftest-mac.sh", "--lease-test", "taskbox-selftest-1000-77-fresh", "20000");
    expect(r.stdout.trim()).toBe("past");
    expect(sh("selftest-mac.sh", "--lease-test", "taskbox-selftest-1000-77-fresh", "2000").stdout.trim()).toBe("held");
    expect(sh("selftest-mac.sh", "--lease-test", "some-job-vm", "2000").stdout.trim()).toBe("not ours");
  });

  test("the entry point refuses anything but a release version, before it reads settings or reaches the Mac", () => {
    const r = sh("selftest.sh", "not-a-version");
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain("release/selftest.sh VERSION");
  });

  test("the network self-test needs a Mac's name, and one kind at most", () => {
    for (const args of [[], ["--kind", "linux"], ["the-box", "--kind", "windows"], ["the-box", "extra"]]) {
      const r = sh("selftest-net.sh", ...args);
      expect(r.status).toBe(2);
      expect(r.stdout).toContain("release/selftest-net.sh MAC");
    }
  });

  test("the upgrade's check takes binding.json's group becoming wheel, with the same owner, mode and hash, and nothing else", () => {
    const dir = tmp("taskbox-upgrade-diff-");
    const H = "a".repeat(64);
    const snap = (binding: string, more = "") => `app root:wheel\nlink /Applications/Taskbox.app/Contents/Helpers/taskbox\nbinding ${binding}\nloaded is.seams.taskbox.agent\n${more}`;
    const diff = (before: string, after: string) => {
      writeFileSync(join(dir, "before"), before);
      writeFileSync(join(dir, "after"), after);
      return spawnSync("/bin/sh", [join(REPO, "release/selftest-guest.sh"), "--upgrade-diff", join(dir, "before"), join(dir, "after")], { encoding: "utf8" });
    };
    expect(diff(snap(`root:wheel 644 ${H}`), snap(`root:wheel 644 ${H}`)).status).toBe(0);
    const wheel = diff(snap(`root:admin 644 ${H}`), snap(`root:wheel 644 ${H}`));
    expect(wheel.status).toBe(0);
    expect(wheel.stdout).toContain("group became wheel");
    for (const after of [`root:wheel 600 ${H}`, `root:wheel 644 ${"b".repeat(64)}`, `admin:wheel 644 ${H}`, `root:staff 644 ${H}`]) {
      expect(diff(snap(`root:admin 644 ${H}`), snap(after)).status).toBe(1);
    }
    expect(diff(snap(`root:wheel 644 ${H}`), snap(`root:admin 644 ${H}`)).status).toBe(1);
    expect(diff(snap(`root:admin 644 ${H}`), snap(`root:wheel 644 ${H}`, "something else\n")).status).toBe(1);
  });

  test.serial("the guest's environment snapshot sees a changed PATH, a new file in ~/.ssh and a new ssh first on PATH", () => {
    const home = tmp("taskbox-env-");
    const snap = () => spawnSync("/bin/sh", [join(REPO, "release/selftest-guest.sh"), "--env-snapshot"], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } }).stdout;
    const before = snap();
    expect(before).toContain("PATH=/usr/bin:/bin");
    expect(snap()).toBe(before);
    spawnSync("/bin/mkdir", ["-p", join(home, ".ssh")]);
    spawnSync("/bin/sh", ["-c", `echo k > "${home}/.ssh/config"`]);
    expect(snap()).not.toBe(before);
    spawnSync("/bin/sh", ["-c", `printf '#!/bin/sh\n' > "${home}/ssh" && chmod 755 "${home}/ssh"`]);
    const other = spawnSync("/bin/sh", [join(REPO, "release/selftest-guest.sh"), "--env-snapshot"], { encoding: "utf8", env: { HOME: home, PATH: `${home}:/usr/bin:/bin` } }).stdout;
    expect(other).toContain(`PATH=${home}:/usr/bin:/bin`);
    expect(other).toContain(`which ssh=${home}/ssh`);
  }, 30_000);
});
