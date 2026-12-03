// Every guard pass, by static import. A package adds a file here exporting a PlacedMaker and one line below, sorted. Passes run in each file's `order`.
import type { PassMaker, PlacedMaker } from "../core/passes.ts";
import { accountsPass } from "./accounts.ts";
import { beatPass } from "./beat.ts";
import { checksPass } from "./checks.ts";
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
import { guard as guardText } from "../copy/index.ts";

// Built on first use: the passes import the guard, which imports this file.
const placed = (): readonly PlacedMaker[] => [
  pfStartsPass,
  capsPass,
  accountsPass,
  beatPass,
  checksPass,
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
  if (new Set(orders).size !== orders.length) throw new Error(guardText.passesShareOrder);
  return [...all].sort((a, b) => a.order - b.order);
};
