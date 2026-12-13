// The background process is registered one way only: by Workshop.app, with SMAppService.agent, from the plist
// inside the app (Contents/Library/LaunchAgents/is.seams.workshop.agent.plist). It runs as the logged-in user,
// in their GUI session, needs no admin, and updates with the app. Nothing here writes a plist of its own: the
// CLI starts the agent by opening the app, and Remove unregisters it through the app.
import type { Log } from "./diagnose.ts";
import { existsSync } from "node:fs";
import type { Runner } from "./run.ts";
import { DEV } from "./dev.ts";
import { APP } from "./update/app.ts";
import { say } from "../copy/copy.ts";

export const LABEL = DEV ? "is.seams.workshop.dev.agent" : "is.seams.workshop.agent";
export const CLI_LINK = "/usr/local/bin/workshop"; // placed by the pkg
const OPEN = "/usr/bin/open";

export interface AppRoute {
  run: Runner;
  app?: string;
}

// Opens Workshop.app in the background. On launch it registers the agent if it isn't, and macOS starts it.
export async function startViaApp(p: AppRoute): Promise<{ ok: true } | { ok: false; why: string }> {
  const app = p.app ?? APP;
  if (!existsSync(app)) return { ok: false, why: say("launch.no-app", { app }) };
  const r = await p.run([OPEN, "-g", "-j", app], { limitMs: 30_000, maxBytes: 16_000 });
  return r.code === 0 ? { ok: true } : { ok: false, why: say("launch.open-failed", { app, code: String(r.code), why: r.stderr.trim().slice(0, 160) }) };
}

// Asks a new instance of the app to unregister the agent and put itself in the Trash. LaunchServices starts
// it, not this process, so it finishes after the agent it unregisters has stopped.
export async function unregisterViaApp(p: AppRoute, log: Log): Promise<void> {
  const app = p.app ?? APP;
  if (!existsSync(app)) return log(say("launch.unregister-gone", { app }));
  const r = await p.run([OPEN, "-n", "-g", "-j", app, "--args", "--remove"], { limitMs: 30_000, maxBytes: 16_000 });
  if (r.code !== 0) log(say("launch.unregister-failed", { app, code: String(r.code), why: r.stderr.trim().slice(0, 160) }), "error");
}
