// Where a release may run (src/shell/placement.ts, app/Sources/Placement.swift), and where builds put the app.
// codesign's word on a team is faked (a test can't make a Developer ID build); an ad hoc one is read for real.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleOf, misplaced, otherBundle, teamOf, vanished } from "../src/shell/placement.ts";
import { DEV, NAME } from "../src/shell/dev.ts";
import { LABEL } from "../src/shell/launchagent.ts";
import { pathsFor } from "../src/shell/store.ts";
import { type Runner, realRun } from "../src/shell/run.ts";
import { APP, homeApp, installedApp, installedApps, SYSTEM_APP } from "../src/shell/update/app.ts";

const REPO = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "placement-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// codesign -dv as it answers for a file signed by team ("" ad hoc), and the paths it was asked about.
const signedBy = (team: string) => {
  const asked: string[] = [];
  const run: Runner = async (argv) => {
    asked.push(argv.at(-1)!);
    return { code: 0, stdout: "", stderr: `Executable=${argv.at(-1)}\n${team ? `Authority=Developer ID Application: Pat (${team})\nTeamIdentifier=${team}` : "Signature=adhoc\nTeamIdentifier=not set"}\n`, timedOut: false, tooBig: false };
  };
  return { run, asked };
};

describe("the engine's place", () => {
  const stray = "/Volumes/Work/taskbox/app/build/Taskbox.app/Contents/Helpers/taskbox";

  test("a release copy outside both Applications folders refuses, saying where it is and what to do", async () => {
    const why = await misplaced(signedBy("ABCDE12345").run, stray);
    expect(why).toContain("/Volumes/Work/taskbox/app/build/Taskbox.app");
    expect(why).toContain("/Applications or ~/Applications");
    expect(why).toContain("install taskbox from its pkg");
    // Another account's ~/Applications isn't this account's.
    expect(await misplaced(signedBy("ABCDE12345").run, "/Users/pat/Applications/Taskbox.app/Contents/Helpers/taskbox", "/Users/sam")).toContain("/Users/pat/Applications/Taskbox.app");
  });

  test("the installed copy runs, from /Applications or the account's ~/Applications, and codesign isn't asked", async () => {
    const s = signedBy("ABCDE12345");
    expect(await misplaced(s.run, `${APP}/Contents/Helpers/taskbox`)).toBeUndefined();
    expect(await misplaced(s.run, "/Applications/Taskbox.app/Contents/Helpers/taskbox", "/Users/sam")).toBeUndefined();
    expect(await misplaced(s.run, "/Users/sam/Applications/Taskbox.app/Contents/Helpers/taskbox", "/Users/sam")).toBeUndefined();
    expect(s.asked).toEqual([]);
  });

  test("the installed app is the one in ~/Applications when it's there, else the one in /Applications", () => {
    expect(installedApps("/Users/sam")).toEqual(["/Users/sam/Applications/Taskbox.app", "/Applications/Taskbox.app"]);
    expect(installedApp("/Users/sam", (p) => p === homeApp("/Users/sam"))).toBe("/Users/sam/Applications/Taskbox.app");
    expect(installedApp("/Users/sam", () => false)).toBe(SYSTEM_APP);
  });

  test("an ad hoc build runs from anywhere", async () => {
    expect(await misplaced(signedBy("").run, stray)).toBeUndefined();
  });

  test("bun in a checkout, or anything not an app's engine, isn't an app copy", async () => {
    const s = signedBy("ABCDE12345");
    expect(await misplaced(s.run, "/opt/homebrew/bin/bun")).toBeUndefined();
    expect(await misplaced(s.run, "/tmp/out/engine")).toBeUndefined();
    expect(s.asked).toEqual([]);
    expect(otherBundle("/Applications/Taskbox.app/Contents/MacOS/Taskbox")).toBeUndefined();
    expect(otherBundle("/Volumes/x/Taskbox copy.app/Contents/Helpers/taskbox")).toBe("/Volumes/x/Taskbox copy.app");
  });

  test("codesign's word on an ad hoc file, read for real, is no team", async () => {
    const f = join(dir, "adhoc");
    copyFileSync("/usr/bin/true", f);
    expect((await realRun(["/usr/bin/codesign", "--force", "--sign", "-", f], { limitMs: 30_000, maxBytes: 64_000 })).code).toBe(0);
    expect(await teamOf(realRun, f)).toBe("");
  });
});

describe("the background process notices its app is gone", () => {
  const installed = `${APP}/Contents/Helpers/taskbox`;
  const stray = "/Volumes/Work/taskbox/app/build/Taskbox.app/Contents/Helpers/taskbox";
  const all = () => true;

  test("its file deleted (the app in an emptied Trash): it stops, saying so", () => {
    expect(vanished(installed, false, () => false)).toContain("is gone");
    expect(vanished("/Volumes/Work/x/app/build.noindex/Taskbox Dev.app/Contents/Helpers/taskbox", true, () => false)).toContain("is gone");
  });

  test("a release-identity agent outside both Applications folders stops; the installed one, a dev build and bun run on", () => {
    expect(vanished(stray, false, all)).toContain("/Applications or ~/Applications");
    expect(vanished(stray, false, all)).toContain(bundleOf(stray)!);
    expect(vanished(installed, false, all)).toBeUndefined();
    expect(vanished("/Users/sam/Applications/Taskbox.app/Contents/Helpers/taskbox", false, all, "/Users/sam")).toBeUndefined();
    expect(vanished(stray, true, all)).toBeUndefined();
    expect(vanished("/opt/homebrew/bin/bun", false, all)).toBeUndefined();
    expect(bundleOf(stray)).toBe("/Volumes/Work/taskbox/app/build/Taskbox.app");
  });
});

describe("a dev build is its own app", () => {
  test("app/build.sh signs a dev build with the keychain's Apple Development certificate, and never a release one", () => {
    const b = readFileSync(join(REPO, "app/build.sh"), "utf8");
    const pick = /dev_identity=\$\(\/usr\/bin\/security find-identity -v -p codesigning \| (sed -n '[^']*') \| head -1\)/.exec(b)?.[1];
    expect(pick).toBeDefined();
    const found = (list: string) => Bun.spawnSync(["/bin/sh", "-c", `${pick} | head -1`], { stdin: Buffer.from(list) }).stdout.toString().trim();
    const dev = "0123456789ABCDEF0123456789ABCDEF01234567";
    const rel = "89ABCDEF0123456789ABCDEF0123456789ABCDEF";
    expect(found(`  1) ${rel} "Developer ID Application: Pat (ABCDE12345)"\n  2) ${dev} "Apple Development: Pat (FGHIJ67890)"\n     2 valid identities found\n`)).toBe(dev);
    expect(found(`  1) ${rel} "Developer ID Application: Pat (ABCDE12345)"\n     1 valid identities found\n`)).toBe("");
    expect(found("     0 valid identities found\n")).toBe("");
    // Only a dev build without IDENTITY looks; ad hoc when there is none.
    expect(b).toContain('if [ -z "${IDENTITY:-}" ] && [ "$kind" = dev ]; then');
    expect(b).toContain('else sign=(--sign -); fi');
  });

  test("bun in a checkout, as the tests run, is the installed identity", () => {
    expect(DEV).toBe(false);
    expect(NAME).toBe("taskbox");
    expect(LABEL).toBe("is.seams.taskbox.agent");
    expect(pathsFor("/h").socket).toBe("/h/Library/Application Support/taskbox/agent.sock");
  });

  test("app/build.sh gives a dev build its own bundle ID, agent and engine flag; a release, and release/build.sh, the real ones", () => {
    const b = readFileSync(join(REPO, "app/build.sh"), "utf8");
    expect(b).toContain("release) id=is.seams.taskbox name=Taskbox define=() ;;");
    expect(b).toContain('dev) id=is.seams.taskbox.dev name="Taskbox Dev" define=(--define TASKBOX_DEV=true) ;;');
    expect(b).toContain('if [ -n "${IDENTITY:-}" ]; then kind=${KIND:-release}; else kind=${KIND:-dev}; fi');
    expect(b).toContain('"$app/Contents/Library/LaunchAgents/$id.agent.plist"');
    expect(readFileSync(join(REPO, "release/build.sh"), "utf8")).toContain("KIND=release BUILD=");
    // The engine of a dev build runs from wherever it was built, whoever signed it.
    expect(readFileSync(join(REPO, "src/shell/bin.ts"), "utf8")).toContain("const stray = DEV ? undefined : await misplaced(realRun, exe);");
    expect(readFileSync(join(REPO, "release/selftest-kit.ts"), "utf8")).toContain('KIND: "release"');
    // The define is read by name, so the engine stays the installed one without it.
    expect(readFileSync(join(REPO, "src/shell/dev.ts"), "utf8")).toContain('typeof TASKBOX_DEV !== "undefined" && TASKBOX_DEV === true');
  });
});

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;

describe.skipIf(!swiftc)("the app's place (Placement.swift)", () => {
  test("refuses a release copy outside both Applications folders; offers a move, the installed copy, or neither", () => {
    writeFileSync(
      join(dir, "main.swift"),
      `func say(_ s: Any) { print(s) }
say(Placement.runs(team: "ABCDE12345", bundle: "/Volumes/Work/Downloads/Taskbox.app"))
say(Placement.runs(team: "ABCDE12345", bundle: "/Applications/Taskbox.app"))
say(Placement.runs(team: "", bundle: "/Volumes/Work/taskbox/app/build.noindex/Taskbox.app"))
say(Placement.runs(team: nil, bundle: "/tmp/Taskbox.app"))
say(Placement.runs(team: nil, bundle: "/Applications/Taskbox.app"))
say(Placement.runs(team: "ABCDE12345", bundle: "/Volumes/Work/taskbox/app/build.noindex/Taskbox.app", dev: true))
say(Placement.runs(team: "ABCDE12345", bundle: "/Users/sam/Applications/Taskbox.app", places: [Placement.home("/Users/sam"), Placement.system]))
say(Placement.runs(team: "ABCDE12345", bundle: "/Users/pat/Applications/Taskbox.app", places: [Placement.home("/Users/sam"), Placement.system]))
say(Placement.places == [Placement.home(), "/Applications/Taskbox.app"])
say(Placement.destination(installed: nil, canWriteSystem: true, home: "/Users/sam/Applications/Taskbox.app"))
say(Placement.destination(installed: nil, canWriteSystem: false, home: "/Users/sam/Applications/Taskbox.app"))
say(Placement.destination(installed: "/Applications/Taskbox.app", canWriteSystem: false, home: "/Users/sam/Applications/Taskbox.app"))
say(Placement.offer(mine: "4.0.0", installed: nil, canWrite: true))
say(Placement.offer(mine: "4.0.0", installed: "4.0.0-rc.3", canWrite: true))
say(Placement.offer(mine: "4.0.0", installed: "4.0.0", canWrite: true))
say(Placement.offer(mine: "4.0.0-rc.2", installed: "4.0.0-rc.10", canWrite: true))
say(Placement.offer(mine: "4.1.0", installed: "4.0.9", canWrite: false))
say(Placement.offer(mine: "4.1.0", installed: nil, canWrite: false))
say(Placement.offer(mine: "4.0.10", installed: "4.0.9", canWrite: true))
say(Placement.offer(mine: "4.0.0", installed: "unreadable", canWrite: true))
say(Heal.step(downFor: 5, tried: false, ownCopy: true))
say(Heal.step(downFor: 61, tried: false, ownCopy: true))
say(Heal.step(downFor: 61, tried: true, ownCopy: true))
say(Heal.step(downFor: 61, tried: false, ownCopy: false))
say(Identity.dev)
`,
    );
    const bin = join(dir, "placement");
    const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-swift-version", "6", "-o", bin, join(REPO, "app/Sources/Placement.swift"), join(dir, "main.swift")]);
    expect(built.stderr.toString()).toBe("");
    expect(Bun.spawnSync([bin]).stdout.toString().trim().split("\n")).toEqual([
      "false", // a release in Downloads
      "true", // the installed copy
      "true", // ad hoc, anywhere
      "false", // a signature it can't read counts as a release
      "true",
      "true", // a dev build, signed by a team, anywhere
      "true", // the account's own ~/Applications
      "false", // another account's
      "true",
      "/Applications/Taskbox.app", // nothing installed, and this account may write /Applications (an admin)
      "/Users/sam/Applications/Taskbox.app", // nothing installed, and it may not (a standard account): Sparkle updates it there with no admin
      "/Applications/Taskbox.app", // over the installed one
      "move", // none installed
      "move", // the installed one is older
      "openInstalled", // the same version
      "openInstalled", // rc.10 is newer than rc.2
      "openInstalled", // older, but Applications can't be written
      "neither", // none installed, and nowhere to move it
      "move", // 4.0.10 is newer than 4.0.9
      "openInstalled", // a version it can't read is never replaced
      "wait", // on, not answering for a few seconds: it restarts by itself
      "reregister", // on, nothing answering for over a minute: registered again, once
      "report", // still nothing after that: say what to do
      "report", // a copy that isn't the installed one never registers it
      "false", // no bundle ID here, so not a dev build
    ]);
  }, 120_000);
});

describe("builds leave no openable release app behind", () => {
  const appBuild = readFileSync(join(REPO, "app/build.sh"), "utf8");
  const releaseBuild = readFileSync(join(REPO, "release/build.sh"), "utf8");

  test("app/build.sh builds where Spotlight doesn't look, unless told a folder", () => {
    expect(appBuild).toContain('out="${BUILD:-$here/build.noindex}"');
    expect(readFileSync(join(REPO, ".gitignore"), "utf8")).toContain("app/build.noindex/");
  });

  test("release/build.sh builds the app in a temp folder it deletes, and keeps only the engine, the zip and the pkg", () => {
    expect(releaseBuild).toMatch(/APPDIR=\$\(mktemp -d [^\n]*\)\ntrap 'rm -rf "\$APPDIR"' EXIT/);
    expect(releaseBuild).toContain('BUILD="$APPDIR/build.noindex" BUN=$BUN /bin/bash "$REPO/app/build.sh"');
    expect(releaseBuild).toContain('APP="$APPDIR/build.noindex/Taskbox.app"');
    expect(releaseBuild).toContain('zipped "$APP" "$OUT/Taskbox-v$VERSION.zip"');
    expect(releaseBuild).toContain('/bin/sh "$HERE/pkg.sh" "$APP" "$OUT" $NOTARIZE');
    expect(releaseBuild).not.toMatch(/\$REPO\/app\/build(\/|\.noindex)/);
  });

  test("nothing else names the old build folder", () => {
    for (const f of ["app/dev.ts", ".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
      expect({ f, old: readFileSync(join(REPO, f), "utf8").includes("app/build/") }).toEqual({ f, old: false });
    }
  });
});
