// A few places in the code still recognise a line by its words. If an edit in src/copy/ breaks one of
// these, change the words back here and in the code together, or ask for the code to stop matching text.
import { expect, test } from "bun:test";
import { availability, jobs, setup, update, workspaces } from "../src/copy/index.ts";

test("lines the code recognises by their words still carry those words", () => {
  // src/gate.ts cuts this prefix off.
  expect(workspaces.gateNoWorkspaces.startsWith("taskbox: ")).toBe(true);
  // src/state.ts reads a failing loop as a Softnet problem by this start.
  expect(jobs.softnetRunsAsRoot("x")).toMatch(/^Softnet runs as root/);
  // src/cmd/install.ts tells a stop the person chose apart from a bug.
  expect(setup.installTypedStopped("x")).toMatch(/You typed/);
  // src/layout.ts commandLinkFix and src/checks.ts pick the fix for /usr/local/bin by these words.
  expect(setup.dirChangeable("x")).toMatch(/can be changed/);
  expect(setup.linkNotOurs("x")).toMatch(/isn't taskbox's link/);
  expect(setup.dirNotFolder("x")).toMatch(/isn't a folder/);
  // src/help.ts text output: a Did line starting "Nothing" is left out; a next step starting "Nothing to do." or
  // "Nothing to do:" shows without those words; a bare "taskbox ..." command gets "Type" in front.
  expect(setup.didNothingChanged).toMatch(/^Nothing\b/);
  expect(update.didNothingInstalled).toMatch(/^Nothing\b/);
  expect(availability.nothingChanged).toMatch(/^Nothing\b/);
  // src/tui/view.ts reads a paused box from status's "Available: paused since" line.
  expect(availability.lineState("paused", "11:00", "x", "", "", "")).toMatch(/^paused /);
  expect(setup.statusAvailable("paused").trim()).toBe("Available: paused");
});
