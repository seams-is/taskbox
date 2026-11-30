// Every guard pass, by static import. A package with a pass adds a file here that exports a
// PlacedMaker, one import and one line in the list below, each sorted by file. The guard runs them
// in the order each file gives (its `order`), not their place in this list.
import type { PassMaker, PlacedMaker } from "../core/passes.ts";
import { accountsPass } from "./accounts.ts";
import { beatPass } from "./beat.ts";
import { connectPass } from "./connect.ts";
import { controlPass } from "./control.ts";
import { pfStartsPass } from "../pfstarts.ts";
import { capsPass } from "../workspace/caps.ts";
import { endingPass } from "./ending.ts";
import { gpuPass } from "./gpu.ts";
import { keepingPass } from "./keeping.ts";
import { migratePass } from "./migrate.ts";
import { opsPass } from "./ops.ts";
import { probePass } from "./probe.ts";
import { requestsPass } from "./requests.ts";
import { settingsPass } from "./settings.ts";
import { updatePass } from "./update.ts";
import { loopWatchPass, tailscaledLogPass, tailscaledPass, workspacesPass } from "./v2.ts";

// Built on first use: the passes import the guard, which imports this file.
const placed = (): readonly PlacedMaker[] => [
  pfStartsPass,
  capsPass,
  accountsPass,
  beatPass,
  connectPass,
  controlPass,
  endingPass,
  gpuPass,
  keepingPass,
  migratePass,
  opsPass,
  probePass,
  requestsPass,
  settingsPass,
  updatePass,
  loopWatchPass,
  tailscaledLogPass,
  tailscaledPass,
  workspacesPass,
];

export const passMakers = (): PassMaker[] => {
  const all = placed();
  const orders = all.map((m) => m.order);
  if (new Set(orders).size !== orders.length) throw new Error("two guard passes share one order");
  return [...all].sort((a, b) => a.order - b.order);
};
