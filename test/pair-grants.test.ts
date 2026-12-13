// What pairing grants and what unpairing ends: computed from this Mac's offers and Ask first, and the same
// words in the CLI and Workshop's menu.
import { expect, test } from "bun:test";
import { say } from "../src/copy/copy.ts";
import { pairingGrant, unpairEnds } from "../src/engine/index.ts";
import { pairingLine } from "../src/shell/main.ts";

const o = (vm: boolean, host: boolean, ask = false) => ({ vm, host, ask });

test("the grant line says only what this Mac's offers allow", () => {
  expect(pairingGrant(o(true, true), "mac-b")).toBe("Once paired, mac-b can run VM jobs and host jobs on this Mac, the whole Mac included, and pause it. Unpair any time.");
  expect(pairingGrant(o(true, true, true), "mac-b")).toBe("Once paired, mac-b can run VM jobs and host jobs on this Mac, the whole Mac included, and pause it. Host jobs waits for a person here to approve it. Unpair any time.");
  expect(pairingGrant(o(true, false), "mac-b")).toBe("Once paired, mac-b can run VM jobs on this Mac and pause it. Unpair any time.");
  expect(pairingGrant(o(false, true), "mac-b")).toBe("Once paired, mac-b can run host jobs on this Mac, the whole Mac included, and pause it. Unpair any time.");
  expect(pairingGrant(o(false, false, true), "mac-b")).toBe("Once paired, mac-b can see this Mac and pause it, but this Mac offers it no work. Unpair any time.");
  // Ask first only matters for host jobs; the whole Mac only with host jobs.
  for (const [vm, host, ask] of [[true, false, true], [false, false, false]] as const) {
    expect(pairingGrant(o(vm, host, ask), "mac-b")).not.toMatch(/whole Mac|approve/);
  }
});

test("the CLI's pairing line carries the grant on its own line", () => {
  expect(pairingLine("mac-b", "123456", "G")).toMatch(/Code 123 456 .*\n {2}G$/);
  expect(pairingLine("mac-b", "123456")).not.toContain("\n");
});

test("Workshop's Unpair confirmation has workshop unpair's words", () => {
  expect(say("app.row.unpair-ends", { mac: "mac-b" })).toBe(unpairEnds("mac-b"));
});
