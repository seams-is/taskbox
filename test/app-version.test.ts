// The app's version is read from its Info.plist once, then again only when that file changes (a Sparkle update).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { versionIn } from "../src/shell/update/app.ts";

test("versionIn runs plutil only when Info.plist has changed", async () => {
  const contents = mkdtempSync(join(tmpdir(), "app-version-"));
  mkdirSync(contents, { recursive: true });
  const plist = join(contents, "Info.plist");
  let version = "4.0.0";
  let runs = 0;
  const run = (async () => (runs++, { code: 0, stdout: `${version}\n`, stderr: "", timedOut: false, tooBig: false })) as never;
  writeFileSync(plist, "a");
  expect(await versionIn(run, contents)).toBe("4.0.0");
  expect(await versionIn(run, contents)).toBe("4.0.0");
  expect(runs).toBe(1);
  version = "4.1.0";
  writeFileSync(plist, "b");
  utimesSync(plist, new Date(), new Date(Date.now() + 5000));
  expect(await versionIn(run, contents)).toBe("4.1.0");
  expect(runs).toBe(2);
});
