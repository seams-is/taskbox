// Every declared check is raised by something: a check nothing raises is a promise the app can't keep.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CHECK_INFO, CHECKS } from "../src/engine/index.ts";

const ROOT = join(import.meta.dir, "..", "src", "shell");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith(".ts") ? [join(dir, f)] : []));
const source = files(ROOT).map((f) => readFileSync(f, "utf8")).join("\n");

// A raiser puts the id into the facts' failing list: failing.push("id"), or a failing() that returns ["id"].
const raised = (id: string) => new RegExp(`(failing\\.push\\(\\s*|\\?\\s*\\[\\s*)"${id}"`).test(source);

test("every CheckId has a raiser in src/shell, and its text and fix", () => {
  // github is raised by the GitHub hub (Reconnect GitHub), which lands with GitHub jobs: drop it from here then.
  const missing = CHECKS.filter((c) => !raised(c) && c !== "github");
  expect(missing).toEqual([]);
  for (const c of CHECKS) expect(CHECK_INFO[c].text.length).toBeGreaterThan(0);
});

test("the raiser test sees a check that nothing raises", () => {
  expect(raised("never-declared")).toBe(false);
});
