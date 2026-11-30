// Each settings key's class: product (taskbox.json in the settings repo), box (boxes/<box name>.json, one box's own numbers and names),
// local (box.json, facts only this box knows, written by taskbox on the box). The product file may hold a box or local key as the default.
export type KeyClass = "product" | "box" | "local";

const PRODUCT = [
  "org", "repo", "releaseRepo", "publicRepo", "project", "previousLabelPrefix", "appId", "runnerGroup", "jobsFrom", "label", "mergeLabel", "labels",
  "image", "imageName", "imageGB", "slots", "jobTimeoutMinutes", "vmnetPfProven", "approverKey", "approverKeyChange", "screenSharingUsers", "linux",
  "turnIdleMinutes", "quietTurnMinutes", "actionsAppId", "classes", "timings", "away", "engine", "maxAtOnce", "sizes", "warmSize", "tools", "workspaces", "keys",
];
export const RETIRED = ["network"];
const BOX = ["runnerNamePrefix", "vmsAtOnce", "vmsAtMost", "cpuBudget", "boxKeepsGB", "vmCpus", "vmMemoryMB", "minFreeDiskGB", "vmMaxHours", "tailscaleTun", "accounts", "tailnetTag", "adminSsh", "update"];
const LOCAL = ["sources", "runnerApp", "settingsRepo"];
export const BOX_LINUX = ["vmCpus", "vmMemoryMB"] as const;
const CLASSES = new Map<string, KeyClass>([...PRODUCT.map((k) => [k, "product"] as const), ...BOX.map((k) => [k, "box"] as const), ...LOCAL.map((k) => [k, "local"] as const)]);

export function classOf(key: string): KeyClass | undefined {
  return CLASSES.get(key);
}

// Only keys named here are kept, so no key from a file can reach an object's prototype. $comment is the file's own note.
export function within(layer: Record<string, unknown>, cls: KeyClass | readonly KeyClass[]): { kept: [string, unknown][]; ignored: string[] } {
  const want: readonly KeyClass[] = typeof cls === "string" ? [cls] : cls;
  const kept: [string, unknown][] = [];
  const ignored: string[] = [];
  for (const [k, v] of Object.entries(layer)) {
    if (k === "$comment") continue;
    const c = classOf(k);
    if (c !== undefined && want.includes(c)) kept.push([k, v]);
    else ignored.push(k.replace(/[^\x20-\x7e]/g, "").slice(0, 60));
  }
  return { kept, ignored };
}

// Unknown keys in a product file are a WARN, never a refusal, so a settings PR may land before the release that reads it.
export const unknownKeys = (product: Record<string, unknown>): string[] => Object.keys(product).filter((k) => k !== "$comment" && !RETIRED.includes(k) && classOf(k) === undefined).map((k) => k.replace(/[^\x20-\x7e]/g, "").slice(0, 60));
