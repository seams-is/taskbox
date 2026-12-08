// A release runs only from /Applications/Taskbox.app: the pkg places Softnet and the CLI link beside that copy,
// and macOS's background item is one per bundle ID, so a second copy (a build folder, a download) would take it
// over without them. The engine in any other Taskbox.app signed by a team refuses to start, the CLI and the
// background process alike. A dev build (dev.ts) runs anywhere, whoever signed it, as do one signed ad hoc (a
// test's) and bun in a checkout.
import type { Runner } from "./run.ts";
import { APP, CODESIGN } from "./update/app.ts";

const IN_APP = /^(\/.+\.app)\/Contents\/Helpers\/taskbox$/;

// The app exe is the engine of, if it is one.
export const bundleOf = (exe: string): string | undefined => IN_APP.exec(exe)?.[1];

// The bundle exe sits in, when it is the engine inside an app other than the installed one; else undefined.
export const otherBundle = (exe: string): string | undefined => {
  const app = bundleOf(exe);
  return app && app !== APP ? app : undefined;
};

// Why the background process at exe should stop, or undefined: its app was deleted (launchd would otherwise
// keep a process from a bundle in the Trash), or it isn't a dev build and runs from an app other than the
// installed one. Once it exits, the app it belongs to registers it again from where it is now.
export function vanished(exe: string, dev: boolean, exists: (p: string) => boolean): string | undefined {
  if (!exists(exe)) return `stopping: this background process's file, ${exe}, is gone (its app was moved or deleted). Taskbox registers it again when it opens.`;
  const other = dev ? undefined : otherBundle(exe);
  return other ? `stopping: this background process runs from ${other}, not ${APP}. Taskbox in Applications registers it again from there.` : undefined;
}

// The team that signed a file, "" when it is signed ad hoc or not at all.
export async function teamOf(run: Runner, path: string): Promise<string> {
  const r = await run([CODESIGN, "-dv", "--verbose=2", path], { limitMs: 30_000, maxBytes: 64_000 });
  const t = /^TeamIdentifier=(.+)$/m.exec(`${r.stdout}\n${r.stderr}`)?.[1]?.trim();
  return t && t !== "not set" ? t : "";
}

// Why the engine at exe (its real path) must not run, or undefined when it may.
export async function misplaced(run: Runner, exe: string): Promise<string | undefined> {
  const app = otherBundle(exe);
  if (!app || !(await teamOf(run, exe))) return undefined;
  return `This taskbox is a release in ${app}, and a release runs only from ${APP}, so it did nothing. Use the taskbox command, or open Taskbox from Applications; if it isn't there, install taskbox from its pkg.`;
}
