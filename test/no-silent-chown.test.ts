// A missing chown that quietly does nothing once left the key keeper's folder root's on a test Mac.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));

test("no source falls back to a chown that does nothing", () => {
  const hits = files(join(import.meta.dir, "../src")).filter((f) => /chown\s*\?\?\s*\(\(\)\s*=>\s*\{\s*\}\)|chown:\s*\(\)\s*=>\s*\{\s*\}/.test(readFileSync(f, "utf8")));
  expect(hits).toEqual([]);
});
