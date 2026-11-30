// Every job hook, by static import (core/hooks.ts). A package adds a file here exporting a PlacedHook and one line below, sorted. The loop runs them in each file's `order`.
import type { JobHook, PlacedHook } from "../core/hooks.ts";
import { identityHook } from "./identity.ts";
import { measureHook } from "./measure.ts";

const placed: readonly PlacedHook[] = [
  identityHook,
  measureHook(),
];

export const jobHooks = (): JobHook[] => {
  const orders = placed.map((h) => h.order);
  if (new Set(orders).size !== orders.length) throw new Error("two job hooks share one order");
  return [...placed].sort((a, b) => a.order - b.order);
};
