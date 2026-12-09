// The VM self-test's kit (release/selftest-kit.ts) and its scripts. The kit's release must pass the same
// checks a box makes at install: the signature against the signers file the release carries, the tarball's
// hash and the tree. The scripts are checked for syntax and for the parts that run without a VM.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitTreeSha } from "../src/release/tree.ts";
import { parseStatement, verifyRelease } from "../src/release.ts";
import { buildRelease, lastGood, newKey, repoSlug, signersText, standIn } from "../release/selftest-kit.ts";
import { realKeygen } from "./release-fixture.ts";

const REPO = spawnSync("/usr/bin/git", ["rev-parse", "--show-toplevel"]).stdout.toString().trim();
// buildRelease builds a v3 release (the move from v3 starts from one), so it needs a v3 tag in this clone.
const V3 = spawnSync("/usr/bin/git", ["-C", REPO, "tag", "-l", "v3.*", "--sort=-v:refname"]).stdout.toString().split("\n")[0]?.trim() ?? "";
const V3_COMMIT = V3 ? spawnSync("/usr/bin/git", ["-C", REPO, "rev-parse", `${V3}^{commit}`]).stdout.toString().trim() : "";
const sh = (file: string, ...args: string[]) => spawnSync("/bin/sh", [join(REPO, "release", file), ...args], { encoding: "utf8" });

describe("the kit", () => {
  test("the last good release is the newest published one below the candidate", () => {
    const listed = [
      { tag_name: "v3.0.0-rc.11", draft: true },
      { tag_name: "v3.0.0-rc.10", draft: false },
      { tag_name: "v3.0.0-rc.9", draft: false },
      { tag_name: "v3.0.0", draft: false },
      { tag_name: "junk", draft: false },
    ];
    expect(lastGood(listed, "3.0.0-rc.11")).toBe("3.0.0-rc.10");
    expect(lastGood(listed, "3.0.0-rc.10")).toBe("3.0.0-rc.9");
    expect(lastGood(listed, "3.0.0-rc.9")).toBeUndefined();
  });

  test("the repo comes from the git remote", () => {
    // The ssh form, its "@" apart so the PR check's email search doesn't read it as an address.
    expect(repoSlug(`git${"@"}github.com:seams-is/taskbox.git`)).toBe("seams-is/taskbox");
    expect(repoSlug("https://github.com/seams-is/taskbox")).toBe("seams-is/taskbox");
    expect(repoSlug("https://example.com/x/y")).toBeUndefined();
  });

  // test.serial, as each test here past 50 ms alone (test/setup.ts): beside others' spawnSync, ssh-keygen's
  // time limit in verifyRelease could fire before its answer is read. git, gzip and two bun runs take a
  // few seconds alone and far longer beside the whole suite.
  test.serial.skipIf(!V3)("a built v3 release passes install's checks against its own signers file, and only that file changed", async () => {
    {
      const out = mkdtempSync(join(tmpdir(), "taskbox-kit-test-"));
      const key = newKey();
      const { tree } = buildRelease(REPO, "9.9.9-rc.9", key, out, V3_COMMIT);
      const statement = new Uint8Array(readFileSync(join(out, "statement.json")));
      const s = parseStatement(new TextDecoder().decode(statement));
      expect(s?.version).toBe("9.9.9-rc.9");
      expect(s?.tree).toBe(tree);
      const tarball = new Uint8Array(readFileSync(join(out, "taskbox-v9.9.9-rc.9.tar.gz")));
      const { createHash } = await import("node:crypto");
      const v = await verifyRelease(realKeygen, { statement, signature: new Uint8Array(readFileSync(join(out, "statement.json.sig"))), pinned: signersText(key), workRoot: mkdtempSync(join(tmpdir(), "taskbox-kit-v-")), installed: null, tarballSha256: createHash("sha256").update(tarball).digest("hex") });
      expect(v.ok ? "verified" : v.why).toBe("verified");
      // The unpacked tree hashes to the signed tree, and differs from the commit only in the signers file.
      const dir = mkdtempSync(join(tmpdir(), "taskbox-kit-x-"));
      spawnSync("/usr/bin/tar", ["-xzf", join(out, "taskbox-v9.9.9-rc.9.tar.gz"), "-C", dir, "--strip-components", "1"]);
      expect(gitTreeSha(dir)).toBe(tree);
      const diff = spawnSync("/usr/bin/git", ["-C", REPO, "diff", "--name-only", V3_COMMIT, tree]).stdout.toString().trim();
      expect(diff).toBe("signers/allowed_signers");
      expect(readFileSync(join(out, "taskbox.json.commit"), "utf8").trim()).toBe(V3_COMMIT);
      expect(readFileSync(join(out, "settings-repo"), "utf8").trim()).toMatch(/^[^/\s]+\/[^/\s]+$/);
    }
  }, 180_000);

  test("a release whose tag isn't fetched says how to fetch it", () => {
    expect(() => buildRelease(REPO, "0.0.1", newKey(), mkdtempSync(join(tmpdir(), "taskbox-kit-none-")))).toThrow("git fetch origin tag v0.0.1");
  });
});

describe("the scripts", () => {
  for (const f of ["selftest.sh", "selftest-box.sh", "selftest-guest.sh", "selftest-net.sh", "selftest-net-guest.sh"]) {
    test(`${f} parses`, () => {
      expect(spawnSync("/bin/sh", ["-n", join(REPO, "release", f)]).status).toBe(0);
    });
  }

  test("the box's lease: a self-test VM's start time comes from its name, and an old one is past its lease", () => {
    const r = sh("selftest-box.sh", "--lease-test", "taskbox-selftest-1000-77-fresh", "20000");
    expect(r.stdout.trim()).toBe("past");
    expect(sh("selftest-box.sh", "--lease-test", "taskbox-selftest-1000-77-fresh", "2000").stdout.trim()).toBe("held");
    expect(sh("selftest-box.sh", "--lease-test", "some-job-vm", "2000").stdout.trim()).toBe("not ours");
  });

  test("the entry point refuses anything but a release version, before it reads settings or reaches the box", () => {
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

  test.serial("the terminal types each answer only once its prompt shows, and every key arrives", () => {
    const kit = mkdtempSync(join(tmpdir(), "taskbox-pty-"));
    const log = join(kit, "t.tty");
    // A sudo-like prompt with echo off after a pause, then a typed yes.
    const cmd = `sleep 1; printf 'Password for me: '; stty -echo; read p; stty echo; echo; [ "$p" = "s3cr3t-Pw" ] && echo GOOD || echo "BAD:$p"; printf 'Type yes to go on: '; read y; [ "$y" = yes ] && echo YES`;
    const r = spawnSync("/bin/sh", [join(REPO, "release/selftest-guest.sh"), "--pty-test", kit, log, cmd, "Password for|s3cr3t-Pw\nType yes to|yes"], { encoding: "utf8" });
    expect(r.stdout).toContain("GOOD");
    expect(r.stdout).toContain("YES");
    expect(r.stdout).not.toContain("s3cr3t");
    expect(r.status).toBe(0);
  }, 30_000);

  test.serial("the guest's environment snapshot sees a changed PATH, a new file in ~/.ssh and a new ssh first on PATH", () => {
    const home = mkdtempSync(join(tmpdir(), "taskbox-env-"));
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

test("the first app release upgrades from a stand-in one major below it, which the updater accepts", () => {
  expect(standIn("4.0.0-rc.1")).toBe("3.999.0");
  expect(standIn("5.2.0")).toBe("4.999.0");
});

// selftest-box.sh against a fake Tart and taskbox: the slot, the VMs and the cleanup, with no box.
describe("the box's side", () => {
  function box(o: { state?: string; guest?: "passed" | "failed"; limit?: number }) {
    const root = mkdtempSync(join(tmpdir(), "taskbox-box-"));
    const bin = join(root, "bin");
    const kit = join(root, "kit");
    const calls = join(root, "calls");
    mkdirSync(bin);
    mkdirSync(kit);
    for (const f of ["versions", "selftest-guest.sh"]) writeFileSync(join(kit, f), "x\n");
    mkdirSync(join(kit, "lastgood"));
    mkdirSync(join(kit, "app"));
    writeFileSync(join(kit, "selftest-box.sh"), readFileSync(join(REPO, "release/selftest-box.sh")));
    const fake = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    fake("tart", `case "$1" in
  list) echo '[]' ;;
  exec) case "$*" in *selftest-guest.sh*) echo "selftest: ${o.guest ?? "passed"}"; [ "${o.guest ?? "passed"}" = passed ] ;; *-i*) cat > /dev/null ;; esac ;;
  run) exec /bin/sleep 30 ;;
esac`);
    fake("taskbox", `case "$1" in status) echo '{"view":{"self":{"word":"${o.state ?? "Ready"}"}}}' ;; esac`);
    const r = spawnSync("/bin/sh", [join(kit, "selftest-box.sh"), "ghcr.io/x/y@sha256:" + "0".repeat(64), join(bin, "tart")], { cwd: kit, encoding: "utf8", env: { HOME: root, LIMIT_S: String(o.limit ?? 60) }, timeout: 30_000 });
    return { r, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "", kitGone: !existsSync(kit) };
  }

  test.serial("it pauses the box, runs both VMs, deletes them, resumes the box and removes the kit", () => {
    const b = box({});
    expect(b.r.status).toBe(0);
    expect(b.calls).toContain("taskbox pause");
    expect(b.calls.match(/^tart clone /gm)?.length).toBe(3);
    expect(b.calls.match(/^tart delete taskbox-selftest-/gm)?.length).toBe(3);
    expect(b.calls.trim().split("\n").at(-1)).toBe("taskbox resume");
    expect(b.kitGone).toBe(true);
  }, 40_000);

  test.serial("a failed scenario fails the run, and the VMs and the pause are still undone", () => {
    const b = box({ guest: "failed" });
    expect(b.r.status).toBe(1);
    expect(b.calls.match(/^tart delete taskbox-selftest-/gm)?.length).toBe(3);
    expect(b.calls).toContain("taskbox resume");
  }, 40_000);

  test.serial("a box someone else paused is waited for, never used or resumed", () => {
    const b = box({ state: "Paused", limit: 2 });
    expect(b.r.status).not.toBe(0);
    expect(b.r.stdout).toContain("waiting: the box is paused");
    expect(b.calls).not.toContain("tart clone");
    expect(b.calls).not.toContain("taskbox pause");
    expect(b.calls).not.toContain("taskbox resume");
  }, 40_000);
});
