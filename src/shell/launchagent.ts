// The background process is registered one way only: by Taskbox.app, with SMAppService.agent, from the plist
// inside the app (Contents/Library/LaunchAgents/is.seams.taskbox.agent.plist). It runs as the logged-in user,
// in their GUI session, needs no admin, and updates with the app. Nothing here writes a plist of its own: the
// CLI starts the agent by opening the app, and Remove unregisters it through the app.
import { existsSync } from "node:fs";
import type { Runner } from "./run.ts";
import { DEV } from "./dev.ts";
import { APP } from "./update/app.ts";

export const LABEL = DEV ? "is.seams.taskbox.dev.agent" : "is.seams.taskbox.agent";
export const CLI_LINK = "/usr/local/bin/taskbox"; // placed by the pkg
const OPEN = "/usr/bin/open";

export interface AppRoute {
  run: Runner;
  app?: string;
}

// Opens Taskbox.app in the background. On launch it registers the agent if it isn't, and macOS starts it.
export async function startViaApp(p: AppRoute): Promise<{ ok: true } | { ok: false; why: string }> {
  const app = p.app ?? APP;
  if (!existsSync(app)) return { ok: false, why: `Taskbox.app isn't in ${app}: install taskbox from its pkg` };
  const r = await p.run([OPEN, "-g", "-j", app], { limitMs: 30_000, maxBytes: 16_000 });
  return r.code === 0 ? { ok: true } : { ok: false, why: `macOS couldn't open ${app} (exit ${r.code}): ${r.stderr.trim().slice(0, 160)}` };
}

// Asks a new instance of the app to unregister the agent and put itself in the Trash. LaunchServices starts
// it, not this process, so it finishes after the agent it unregisters has stopped.
export async function unregisterViaApp(p: AppRoute, log: (l: string) => void): Promise<void> {
  const app = p.app ?? APP;
  if (!existsSync(app)) return log(`unregister: ${app} isn't there, so nothing registered the agent from it`);
  const r = await p.run([OPEN, "-n", "-g", "-j", app, "--args", "--remove"], { limitMs: 30_000, maxBytes: 16_000 });
  if (r.code !== 0) log(`unregister: macOS couldn't open ${app} --remove (exit ${r.code}): ${r.stderr.trim().slice(0, 160)}. Turn taskbox off in System Settings, Login Items.`);
}
