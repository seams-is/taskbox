// The install's own effects. The updater (src/shell/update/) swaps, proves, swaps back, prunes and trashes
// the app; without one (a checkout, or a test) those are logged and left. Removal ends the work here, then the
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
  updater?: { handle(e: Effect, report: (f: Fact) => void): Promise<boolean> };
}

export const UPDATER_EFFECTS = ["swap-app", "swap-back", "run-proof", "prune-copies", "trash-app"] as const;

export const lifecycle = (d: LifecycleDeps): Lifecycle => ({
  async handle(e: Effect, report: (f: Fact) => void) {
    if (d.updater && (await d.updater.handle(e, report))) return;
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
        if ((UPDATER_EFFECTS as readonly string[]).includes(e.do)) return d.log(`${e.do}: taskbox isn't running from its installed app, so it doesn't update itself`);
        return d.log(`bug: no handler for ${e.do}`);
    }
  },
});
