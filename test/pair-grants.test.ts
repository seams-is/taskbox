// What pairing grants and what unpairing ends: computed from this Mac's offers and Ask first, and the same
// words in the CLI and Taskbox's menu.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pairingGrant, unpairEnds } from "../src/engine/index.ts";
import { pairingLine } from "../src/shell/main.ts";

const o = (vm: boolean, host: boolean, ask = false) => ({ vm, host, ask });

test("the grant line says only what this Mac's offers allow", () => {
  expect(pairingGrant(o(true, true), "mac-b")).toBe("Once paired, mac-b can run VM work and host work on this Mac, the whole Mac included, and pause it. Unpair any time.");
  expect(pairingGrant(o(true, true, true), "mac-b")).toBe("Once paired, mac-b can run VM work and host work on this Mac, the whole Mac included, and pause it. Host work waits for a person here to approve it. Unpair any time.");
  expect(pairingGrant(o(true, false), "mac-b")).toBe("Once paired, mac-b can run VM work on this Mac and pause it. Unpair any time.");
  expect(pairingGrant(o(false, true), "mac-b")).toBe("Once paired, mac-b can run host work on this Mac, the whole Mac included, and pause it. Unpair any time.");
  expect(pairingGrant(o(false, false, true), "mac-b")).toBe("Once paired, mac-b can see this Mac and pause it, but this Mac offers it no work. Unpair any time.");
  // Ask first only matters for host work; the whole Mac only with host work.
  for (const [vm, host, ask] of [[true, false, true], [false, false, false]] as const) {
    expect(pairingGrant(o(vm, host, ask), "mac-b")).not.toMatch(/whole Mac|approve/);
  }
});

test("the CLI's pairing line carries the grant on its own line", () => {
  expect(pairingLine("mac-b", "123456", "G")).toMatch(/Code 123 456 .*\n {2}G$/);
  expect(pairingLine("mac-b", "123456")).not.toContain("\n");
});

test("Taskbox's Unpair confirmation has taskbox unpair's words", () => {
  const swift = readFileSync(join(import.meta.dir, "..", "app", "Sources", "MenuContent.swift"), "utf8");
  expect(swift).toContain(`Text("${unpairEnds("\\(name)")}")`);
});
