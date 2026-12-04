// The install's own effects. The updater (swap, proof, swap back, prune) and the app's windows come with
// the signed app and its pkg, so here they are logged and left: an update never starts, because nothing
// reports a downloaded release yet. Removal does the user's part (the agent and its files) and reports done;
// the pkg's root parts (Softnet, the CLI link, the machine-wide binding) need the uninstall pkg (gap 4).
import { rmSync } from "node:fs";
import type { Effect, Fact } from "../engine/index.ts";
import type { Lifecycle } from "./agent.ts";
import type { Paths } from "./store.ts";

export interface LifecycleDeps {
  paths: Paths;
  unregister(): Promise<void>; // launchagent.remove
  log(line: string): void;
  notify(text: string): void;
}

export const NOT_BUILT = ["swap-app", "swap-back", "run-proof", "prune-copies", "trash-app"] as const;

export const lifecycle = (d: LifecycleDeps): Lifecycle => ({
  async handle(e: Effect, report: (f: Fact) => void) {
    switch (e.do) {
      case "open-setup":
        return d.notify("Set up taskbox on this Mac: taskbox setup");
      case "run-removal":
        // Its VMs and runners are stopped by the engine's own effects before this; nothing else of the user's remains.
        return report({ type: "removal-done" });
      case "unregister-agent":
        return d.unregister();
      case "delete-own-files":
        rmSync(d.paths.items, { recursive: true, force: true });
        rmSync(d.paths.binding, { force: true });
        return;
      case "ask-keep-images":
        return d.notify("taskbox is removed. Its Tart images stay in ~/.tart: delete them there if you don't need them.");
      default:
        if ((NOT_BUILT as readonly string[]).includes(e.do)) return d.log(`${e.do}: the updater isn't built in this version`);
        return d.log(`bug: no handler for ${e.do}`);
    }
  },
});
