// The install's own effects. Workshop.app updates itself (Sparkle), so none of them updates. Removal ends the work here,
// deletes Workshop's VMs and images when the person chose Remove everything (remove-data.ts), then the app's --remove (app/Sources/Remove.swift) removes this account's files and keys, and the pkg's root parts
// (Softnet, the CLI link, the machine-wide binding) with one admin approval.
import type { Log } from "./diagnose.ts";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Effect, Fact } from "../engine/index.ts";
import type { Lifecycle } from "./agent.ts";
import type { Paths } from "./store.ts";
import { type DataDeps, plan, removeData } from "./remove-data.ts";
import { say } from "../copy/copy.ts";

export interface LifecycleDeps {
  paths: Paths;
  unregister(): Promise<void>; // the app unregisters its SMAppService agent (launchagent.ts)
  log: Log;
  notify(text: string): void;
  data?: DataDeps; // Tart, for Remove's VMs and images (remove-data.ts)
  ending?(): number; // how many jobs and services are still ending
  wait?(ms: number): Promise<void>; // the clock's sleep: without it, Remove doesn't wait for work to end
  githubKey?: { forget(): void }; // the GitHub App's key in the login keychain (setup/github.ts): Remove deletes it
}

// What Remove did with the VMs and images, for the app's --remove to list (app/Sources/Remove.swift), which reads
// it before this folder goes.
export const removedDataFile = (p: Paths) => join(p.dir, "removed-data.json");

export const lifecycle = (d: LifecycleDeps): Lifecycle => ({
  // What Remove would delete and what stays, with sizes, for its choice (the remove-plan op).
  plan: async () => (d.data ? plan(d.data) : { ours: [], notOurs: [], running: [], unread: say("remove.data-unread") }),
  async handle(e: Effect, report: (f: Fact) => void) {
    switch (e.do) {
      case "open-setup":
        return d.notify(say("lifecycle.set-up"));
      case "run-removal": {
        // The engine's own effects end its jobs and services; Remove goes on once they have.
        for (let n = d.ending?.() ?? 0, said = 0; n > 0 && d.wait; n = d.ending?.() ?? 0) {
          if (n !== said) report({ type: "removal-step", text: say("remove.data-ending", { n: String((said = n)) }) });
          await d.wait(1_000);
        }
        if (d.data) {
          const r = await removeData(d.data, e.everything, (text) => report({ type: "removal-step", text }));
          writeFileSync(removedDataFile(d.paths), JSON.stringify(r), { mode: 0o600 });
          if (r.deleted.length) d.log(say("lifecycle.removed-data", { n: r.deleted.length, names: r.deleted.map((x) => x.name).join(", ") }));
          for (const x of r.left) d.log(say("lifecycle.not-removed-data", { name: x.name, why: x.why ?? "" }), "error");
        }
        // The App's key goes with workshop; the App itself stays on GitHub, and Remove names the page that deletes it.
        try {
          d.githubKey?.forget();
        } catch (x) {
          d.log(say("lifecycle.github-key-left", { why: (x as Error).message }), "error");
        }
        return report({ type: "removal-done" });
      }
      case "unregister-agent":
        return d.unregister();
      case "delete-own-files":
        rmSync(d.paths.items, { recursive: true, force: true });
        rmSync(d.paths.binding, { force: true });
        return;
      default:
        return d.log(say("lifecycle.no-handler", { effect: e.do }), "bug");
    }
  },
});
