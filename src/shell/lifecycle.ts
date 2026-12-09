// The install's own effects. Taskbox.app updates itself (Sparkle), so none of them updates. Removal ends the work here, then the
// app's --remove (app/Sources/Remove.swift) removes this account's files and keys, and the pkg's root parts
// (Softnet, the CLI link, the machine-wide binding) with one admin approval.
import { rmSync } from "node:fs";
import type { Effect, Fact } from "../engine/index.ts";
import type { Lifecycle } from "./agent.ts";
import type { Paths } from "./store.ts";

export interface LifecycleDeps {
  paths: Paths;
  unregister(): Promise<void>; // the app unregisters its SMAppService agent (launchagent.ts)
  log(line: string): void;
  notify(text: string): void;
}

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
        return d.log(`bug: no handler for ${e.do}`);
    }
  },
});
