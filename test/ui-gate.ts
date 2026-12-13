// Tests that put a real window on screen (a Swift probe from app/Sources) run only where no person's
// screen is in the way: on CI, or with WORKSHOP_UI_TESTS=1. Elsewhere they are skipped, and say why.
import { describe } from "bun:test";
import { SWIFTC } from "./swift-kit.ts";

const allowed = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true" || process.env.WORKSHOP_UI_TESTS === "1";

export function describeOnScreen(name: string, fn: () => void): void {
  if (!SWIFTC) return describe.skip(`${name} (skipped: needs swiftc)`, fn);
  if (!allowed) return describe.skip(`${name} (skipped: puts a window on screen; runs on CI or with WORKSHOP_UI_TESTS=1)`, fn);
  describe(name, fn);
}
