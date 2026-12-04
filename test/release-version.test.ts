// The version a release is cut at: SHELL_VERSION, which release.yml and app/build.sh read with the same sed.
// The final release bumps it in its release PR; a tag that doesn't match it is refused by release.yml.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SHELL_VERSION } from "../src/shell/service.ts";

const ROOT = join(import.meta.dir, "..");
const SED = `sed -n 's/^export const SHELL_VERSION = "\\(.*\\)";$/\\1/p'`;

test("release.yml and the app's build read SHELL_VERSION, and it's a version release.yml takes", () => {
  expect(readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8")).toContain(`app=$(${SED} src/shell/service.ts)`);
  expect(readFileSync(join(ROOT, "app", "build.sh"), "utf8")).toContain(`version=$(${SED} "$repo/src/shell/service.ts")`);
  const r = Bun.spawnSync(["/bin/sh", "-c", `${SED} src/shell/service.ts`], { cwd: ROOT });
  expect(r.stdout.toString().trim()).toBe(SHELL_VERSION);
  expect(SHELL_VERSION).toMatch(/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})(-rc\.[1-9][0-9]{0,3})?$/);
});
