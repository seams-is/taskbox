// The engine's copy of the model (engine.ts copy): what step works on and what stored() hands out. It must be what
// structuredClone gives, sharing nothing with the original.
import { expect, test } from "bun:test";
import { copy, step, stored, storedView } from "../src/engine/index.ts";
import { bigItems } from "./bench-kit.ts";
import { answer, installed, MAC_B, paired, NAME_B, KEY_B } from "./engine-kit.ts";

const model = () => {
  const b = paired(installed(), [[NAME_B, KEY_B]]);
  Object.assign(b.m.items, bigItems(50));
  answer(b, MAC_B, { items: [] });
  return b;
};

test("a copy equals structuredClone's, undefined fields too, and shares no object with the original", () => {
  const { m } = model();
  const c = copy(m);
  expect(Bun.deepEquals(c, structuredClone(m), true)).toBe(true);
  const objects = (v: unknown, seen = new Set<object>()): Set<object> => {
    if (typeof v === "object" && v !== null && !seen.has(v)) {
      seen.add(v);
      for (const x of Object.values(v)) objects(x, seen);
    }
    return seen;
  };
  const mine = objects(m);
  for (const o of objects(c)) expect(mine.has(o)).toBe(false);
  expect(copy({ a: undefined, b: [1, undefined, { c: null }] })).toEqual({ a: undefined, b: [1, undefined, { c: null }] });
});

test("a step that fires leaves the model it was given as it was", () => {
  const b = model();
  const before = structuredClone(b.m);
  const r = step(b.m, { type: "facts", facts: { ramGB: 63 } }, b.now);
  expect(r.fired.length).toBeGreaterThan(0);
  expect(r.model).not.toBe(b.m);
  expect(Bun.deepEquals(b.m, before, true)).toBe(true);
});

test("what is saved is what stored() copies: no reads, no progress", () => {
  const { m } = model();
  expect(JSON.stringify(storedView(m))).toBe(JSON.stringify(stored(m)));
  expect(JSON.stringify(storedView(m))).not.toContain('"read"');
});
