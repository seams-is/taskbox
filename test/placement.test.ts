// Where a release may run (src/shell/placement.ts, app/Sources/Placement.swift), and where builds put the app.
// codesign's word on a team is faked (a test can't make a Developer ID build); an ad hoc one is read for real.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { misplaced, otherBundle, teamOf } from "../src/shell/placement.ts";
import { type Runner, realRun } from "../src/shell/run.ts";
import { APP } from "../src/shell/update/app.ts";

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

  test("a release copy outside /Applications refuses, saying where it is and what to do", async () => {
    const why = await misplaced(signedBy("ABCDE12345").run, stray);
    expect(why).toContain("/Volumes/Work/taskbox/app/build/Taskbox.app");
    expect(why).toContain(APP);
    expect(why).toContain("install taskbox from its pkg");
  });

  test("the installed copy runs, and codesign isn't asked", async () => {
    const s = signedBy("ABCDE12345");
    expect(await misplaced(s.run, `${APP}/Contents/Helpers/taskbox`)).toBeUndefined();
    expect(s.asked).toEqual([]);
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

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;

describe.skipIf(!swiftc)("the app's place (Placement.swift)", () => {
  test("refuses a release copy outside /Applications; offers a move, the installed copy, or neither", () => {
    writeFileSync(
      join(dir, "main.swift"),
      `func say(_ s: Any) { print(s) }
say(Placement.runs(team: "ABCDE12345", bundle: "/Volumes/Work/Downloads/Taskbox.app"))
say(Placement.runs(team: "ABCDE12345", bundle: "/Applications/Taskbox.app"))
say(Placement.runs(team: "", bundle: "/Volumes/Work/taskbox/app/build.noindex/Taskbox.app"))
say(Placement.runs(team: nil, bundle: "/tmp/Taskbox.app"))
say(Placement.runs(team: nil, bundle: "/Applications/Taskbox.app"))
say(Placement.offer(mine: "4.0.0", installed: nil, canWrite: true))
say(Placement.offer(mine: "4.0.0", installed: "4.0.0-rc.3", canWrite: true))
say(Placement.offer(mine: "4.0.0", installed: "4.0.0", canWrite: true))
say(Placement.offer(mine: "4.0.0-rc.2", installed: "4.0.0-rc.10", canWrite: true))
say(Placement.offer(mine: "4.1.0", installed: "4.0.9", canWrite: false))
say(Placement.offer(mine: "4.1.0", installed: nil, canWrite: false))
say(Placement.offer(mine: "4.0.10", installed: "4.0.9", canWrite: true))
say(Placement.offer(mine: "4.0.0", installed: "unreadable", canWrite: true))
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
      "move", // none installed
      "move", // the installed one is older
      "openInstalled", // the same version
      "openInstalled", // rc.10 is newer than rc.2
      "openInstalled", // older, but Applications can't be written
      "neither", // none installed, and nowhere to move it
      "move", // 4.0.10 is newer than 4.0.9
      "openInstalled", // a version it can't read is never replaced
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

  test("release/build.sh builds the app in a temp folder it deletes, and keeps only the engine and the pkg", () => {
    expect(releaseBuild).toMatch(/APPDIR=\$\(mktemp -d [^\n]*\)\ntrap 'rm -rf "\$APPDIR"' EXIT/);
    expect(releaseBuild).toContain('BUILD="$APPDIR/build.noindex" BUN=$BUN /bin/bash "$REPO/app/build.sh"');
    expect(releaseBuild).toContain('/bin/sh "$HERE/pkg.sh" "$APPDIR/build.noindex/Taskbox.app" "$OUT" $NOTARIZE');
    expect(releaseBuild).not.toMatch(/\$REPO\/app\/build(\/|\.noindex)/);
  });

  test("nothing else names the old build folder", () => {
    for (const f of ["app/dev.ts", "release/selftest-kit.ts", ".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
      expect({ f, old: readFileSync(join(REPO, f), "utf8").includes("app/build/") }).toEqual({ f, old: false });
    }
  });
});
