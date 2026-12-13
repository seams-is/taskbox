// Workshop.app updates itself with Sparkle (app/Sources/Updates.swift). The background process runs from inside the
// app, so once the app here holds a new version this one restarts on it at the first turn no work runs, never
// cutting a job; launchd then starts it from the app as it now is. A pkg installed over a running Workshop is the
// same. workshop update, here or asked by a paired Mac, has the app's Sparkle check now.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { idle, type Model } from "../../engine/index.ts";
import type { Runner } from "../run.ts";
import { versionIn } from "./app.ts";
import { say } from "../../copy/copy.ts";

// The Darwin notification Updates.swift listens for. Anyone may post it: it only makes Sparkle check now.
export const CHECK_NOW = "is.seams.workshop.check-for-updates";
export const NOTIFYUTIL = "/usr/bin/notifyutil";

export interface RestartDeps {
  run: Runner;
  app: string; // Workshop.app
  version: string; // the running engine's
  model(): Model;
  log(line: string): void;
  restart(): void; // stop cleanly and exit: launchd starts the agent again, from the app as it now is
}

export class Restarter {
  private fromApp = false; // the app here was this agent's version when it started: it runs from that app
  private due?: string; // the version the app here holds now, when it isn't this agent's

  constructor(readonly d: RestartDeps) {}

  async init(): Promise<void> {
    this.fromApp = (await this.installed()) === this.d.version;
  }

  // Each turn, and only for an agent that started as the app here's version: a build run from elsewhere never
  // restarts for it. Partway through setup it waits for no step to be running.
  async turn(): Promise<void> {
    const m = this.d.model();
    if (!this.fromApp || !(m.install.state === "installed" || m.install.state === "setting-up")) return void (this.due = undefined);
    const v = await this.installed();
    this.due = v && v !== this.d.version ? v : undefined;
    if (!this.due || !quiet(m)) return;
    this.d.log(say("update.restarting", { version: this.due, from: this.d.version }));
    this.d.restart();
  }

  // The version this agent restarts on once no work runs, if the app here was updated.
  restartDue(): string | undefined {
    return this.due;
  }

  private installed(): Promise<string | undefined> {
    return versionIn(this.d.run, join(this.d.app, "Contents"));
  }
}

// The moment a restart may follow: no work runs, and no setup step is being done right now.
const quiet = (m: Model) => idle(m) && !(m.install.state === "setting-up" && Object.values(m.install.setup).some((s) => s.state === "doing"));

// workshop update: the app's Sparkle checks now, and installs a newer release at once.
export async function checkNow(run: Runner): Promise<{ ok: true; checking: true } | { ok: false; why: string }> {
  const r = await run([NOTIFYUTIL, "-p", CHECK_NOW], { limitMs: 10_000, maxBytes: 4_096 });
  return r.code === 0 ? { ok: true, checking: true } : { ok: false, why: say("update.check-not-passed", { why: r.stderr.trim().slice(0, 120) || say("words.exit", { code: String(r.code) }) }) };
}

// What Workshop's own updater kept, up to v4.0.0-rc.5: its staged and kept copies of the app, its state and its
// marker. Gone at the first start of a version Sparkle updates.
export function dropOldUpdater(store: string, marker: string): void {
  rmSync(store, { recursive: true, force: true });
  rmSync(marker, { force: true });
}
