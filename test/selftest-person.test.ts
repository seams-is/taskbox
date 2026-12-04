// selftest-person.sh's agent half: the text a person signs, and an agent pinning that key taking the signature.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personKey } from "./shell-kit.ts";

const run = (...a: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "..", "release", "selftest-person.ts"), ...a]);

test("a signature over its text is taken; one over other text, or by another key, isn't", async () => {
  const at = "1800000000000";
  const text = run("text", at).stdout.toString();
  expect(text).toBe(`taskbox-person v1\nvm\nvm\napprove\nws\n${at}\n`);
  const k = personKey();
  const dir = mkdtempSync(join(tmpdir(), "selftest-person-"));
  writeFileSync(join(dir, "good"), await k.sign(text));
  writeFileSync(join(dir, "other"), await k.sign(`${text}x`));
  const ok = run("check", at, k.key, join(dir, "good"));
  expect(ok.stdout.toString()).toMatch(/refused the bare socket .*took the signed yes: ws is starting, approved by vm/);
  expect(ok.exitCode).toBe(0);
  expect(run("check", at, k.key, join(dir, "other")).exitCode).toBe(1);
  expect(run("check", at, personKey().key, join(dir, "good")).exitCode).toBe(1);
});
