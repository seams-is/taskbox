// Shared by the benchmarks: a model with many finished items, made by cloning one the engine finished itself.
import { type Item } from "../src/engine/index.ts";
import { installed } from "./engine-kit.ts";

export function bigItems(n: number): Record<string, Item> {
  const b = installed();
  b.submit({ id: "seed" });
  b.tick();
  b.ok({ type: "item-up", id: "seed" });
  b.ok({ type: "item-finished", id: "seed", result: "exit 0" });
  b.ok({ type: "cleaned-up", id: "seed" });
  const seed = b.item("seed");
  const out: Record<string, Item> = {};
  for (let i = 0; i < n; i++) out[`job-${i.toString(16).padStart(8, "0")}`] = { ...structuredClone(seed), id: `job-${i.toString(16).padStart(8, "0")}` };
  return out;
}
