import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { netFor, TAILNET_RANGE } from "../src/loop.ts";
import { settingsText } from "./helpers.ts";

// SoftnetBlock is gone. Every VM is blocked from the box's public addresses and the
// tailnet, and a taskbox.json that still names the field is refused, so no block is dropped unsaid.
function dirWith(text: string): string {
  const d = mkdtempSync(join(tmpdir(), "taskbox-cfg-"));
  writeFileSync(join(d, "taskbox.json"), text);
  return d;
}

describe("softnetBlock", () => {
  test("a taskbox.json that names it is refused, with or without a list", () => {
    for (const v of [[], ["198.18.0.0/16"], null, "10.0.0.0/8"]) {
      const s = JSON.parse(settingsText());
      s.softnetBlock = v;
      expect(() => loadConfig(dirWith(JSON.stringify(s)))).toThrow("softnetBlock");
    }
  });

  test("without it, the settings load", () => {
    expect(() => loadConfig(dirWith(settingsText()))).not.toThrow();
  });

  test("a VM is blocked from exactly the box's address and the tailnet", () => {
    expect(netFor(["203.0.113.7"]).block).toEqual(["203.0.113.7/32", TAILNET_RANGE]);
  });
});
