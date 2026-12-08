// The updater: the install's effects for Updating (state-machine.md 2.1), run as the user who owns the app, never
// as root. A release is checked and staged as a copy of the app's Contents beside it; when the engine says the
// box is idle (U1) the two Contents folders are swapped in one step and the agent restarts on the new version.
// The engine's proof then keeps it (I5) or swaps it back (U3, I7). Anything the release would place outside
// the app is root's, so the update waits as "Needs you: an admin must approve" and opens its pkg instead.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../clock.ts";
import type { Fetch } from "../fetch.ts";
import type { Runner } from "../run.ts";
import { type CheckId, cmpVersion, type Command, type Effect, type Fact, idle, type Model } from "../../engine/index.ts";
import { copies, KEPT, signatureProblem, versionIn } from "./app.ts";
import { firstAct, type Marker, readMarker, writeMarker } from "./marker.ts";
import { checkRelease, download, pkgName } from "./release.ts";
import { swapFolders } from "./swap.ts";
import { BUG } from "../report.ts";

export const CHECK_EVERY_MS = 60 * 60_000;

export interface UpdaterDeps {
  run: Runner;
  fetch: Fetch;
  clock: Pick<Clock, "now">;
  app: string; // Taskbox.app
  store: string; // the user's folder for kept and staged copies, on the app's volume
  marker: string;
  version: string; // the running engine's
  pinned: string; // the release key this engine carries
  team: string; // the Developer ID team this engine pins (TEAM), "" in a build that isn't a release
  root?: string; // "/", or a test's stand-in
  repo?: string;
  log(line: string): void;
  notify(text: string): void;
  restart(): void; // stop cleanly and exit: launchd starts the agent again, from the app as it now is
  // The new version's proof beyond the app itself: this Mac's facts read, and Tart and Softnet when VM work is offered.
  probe(): Promise<string | undefined>;
  model(): Model;
  fact(f: Fact): void;
}

export type Staged = { ok: true; version: string } | { ok: false; why: string; admin?: true };

export class Updater {
  private proving = false;
  private ready = new Set<string>(); // versions with a copy of their Contents kept here
  private admin?: { version: string; pkg: string; parts: string[] };
  private due?: string; // the version the app here holds now, when it isn't this agent's
  private fromApp = false; // the app here was this agent's version when it started: it runs from that app

  constructor(readonly d: UpdaterDeps) {}

  async init(): Promise<void> {
    this.fromApp = (await this.installed()) === this.d.version;
    for (const c of await copies(this.d.run, this.d.store)) this.ready.add(c.version);
  }

  // An install (the pkg) replaced the app under this agent: it restarts from the new app once no work runs,
  // the idle moment an update waits for (U1), so a running job is never cut. Not while an update runs: that
  // restarts by itself. Each turn, and only for an agent that started as the app here's version: a build run
  // from elsewhere never restarts for it.
  async replaced(): Promise<void> {
    if (!this.fromApp || this.d.model().install.state !== "installed") return void (this.due = undefined);
    const v = await this.installed();
    this.due = v && v !== this.d.version ? v : undefined;
    if (!this.due || !idle(this.d.model()) || this.d.model().install.state !== "installed") return;
    this.d.log(`the app here is v${this.due} now, installed over v${this.d.version}; restarting on it`);
    this.d.restart();
  }

  // The version this agent restarts on once no work runs, if the app here was replaced.
  restartDue(): string | undefined {
    return this.due;
  }

  // Health: an update that needs an admin.
  failing(): CheckId[] {
    return this.admin ? ["admin"] : [];
  }

  // A release folder (statement.json, its signature, the revoke list, Taskbox-vX.pkg) checked and kept beside the app.
  async stage(folder: string): Promise<Staged> {
    if (!existsSync(join(this.d.app, "Contents"))) return { ok: false, why: `taskbox isn't installed at ${this.d.app}, so it can't update itself. Install it from its pkg.` };
    const c = await checkRelease({ run: this.d.run, pinned: this.d.pinned, team: this.d.team, work: this.d.store, ...(this.d.root ? { root: this.d.root } : {}) }, folder, this.d.version);
    if (!c.ok) return c;
    try {
      if (c.system.length) {
        const kept = join(this.d.store, `.pkg-v${c.version}`);
        rmSync(kept, { recursive: true, force: true });
        mkdirSync(kept, { recursive: true, mode: 0o700 });
        renameSync(join(folder, pkgName(c.version)), join(kept, pkgName(c.version)));
        this.admin = { version: c.version, pkg: join(kept, pkgName(c.version)), parts: c.system };
        return { ok: false, admin: true, why: this.adminText() };
      }
      if (!this.ready.has(c.version)) {
        const dir = join(this.d.store, randomBytes(6).toString("hex"));
        mkdirSync(dir, { mode: 0o700 });
        renameSync(c.contents, join(dir, KEPT));
        this.ready.add(c.version);
      }
      if (this.admin && cmpVersion(this.admin.version, c.version) <= 0) delete this.admin;
      return { ok: true, version: c.version };
    } finally {
      rmSync(c.incoming, { recursive: true, force: true });
    }
  }

  private adminText(): string {
    const a = this.admin!;
    return `v${a.version} changes taskbox's system parts (${a.parts.join(", ")}), which only an admin may replace. Open ${a.pkg} and approve it in Installer.`;
  }

  // Each hour, and for taskbox update: the newest release on this Mac's channel, downloaded, checked and staged.
  // The engine then installs it at an idle moment (I4).
  async check(o: { want?: string } = {}): Promise<Staged | { ok: true; none: string }> {
    const m = this.d.model();
    if (m.install.state !== "installed" && !o.want) return { ok: true, none: "taskbox isn't set up yet" };
    const got = await download({ fetch: this.d.fetch, work: this.d.store, installed: this.d.version, ...(o.want ? { want: o.want } : {}), ...(this.d.repo ? { repo: this.d.repo } : {}) });
    if (!got.ok) return got.none ? { ok: true, none: got.why } : { ok: false, why: got.why };
    try {
      if (m.install.bad.includes(got.version)) return { ok: true, none: `v${got.version} failed its check here before` };
      const s = await this.stage(got.folder);
      if (s.ok) this.d.fact({ type: "update-downloaded", version: s.version, verified: true });
      else if (s.admin) this.d.notify(`Needs you: an admin must approve. ${s.why}`);
      return s;
    } finally {
      rmSync(got.folder, { recursive: true, force: true });
    }
  }

  // Every update-now, from here or a paired Mac, is judged here: "verified" means a checked copy is kept on
  // this Mac, never what the sender says.
  vet(c: Command): Command | string {
    if (c.type !== "update-now") return c;
    if (this.admin?.version === c.version) return `Needs you: an admin must approve. ${this.adminText()}`;
    if (!this.ready.has(c.version)) return c.rollback ? `no copy of v${c.version} is kept on ${this.d.model().self.name} to roll back to` : `v${c.version} isn't downloaded on ${this.d.model().self.name} yet: taskbox update there fetches it`;
    return { ...c, verified: true };
  }

  // After the agent has started: a swap back done by firstAct is reported, and a marker the engine is done with goes.
  // A swap back before the new version reached the engine leaves it at "replacing": the swap did happen, so
  // it is told so, and then that the proof failed.
  afterStart(): void {
    const mk = readMarker(this.d.marker);
    const u = this.d.model().install.updating;
    if (mk && !u) return void rmSync(this.d.marker, { force: true });
    if (!mk?.back || !u || u.to !== mk.to) return;
    if (u.phase === "replacing") this.d.fact({ type: "swapped", version: mk.to });
    if (this.d.model().install.updating?.phase === "proving") this.d.fact({ type: "proof-failed" });
  }

  private async installed(): Promise<string | undefined> {
    return versionIn(this.d.run, join(this.d.app, "Contents"));
  }

  // Puts the kept copy of version in the app's place, in one step. The copy that was there takes its folder.
  private async swapTo(version: string): Promise<string | undefined> {
    const c = (await copies(this.d.run, this.d.store)).find((x) => x.version === version);
    if (!c) return `no copy of v${version} is kept`;
    const was = await this.installed();
    swapFolders(join(this.d.app, "Contents"), join(c.dir, KEPT));
    this.ready.delete(version);
    if (was) this.ready.add(was);
    return undefined;
  }

  async handle(e: Effect, report: (f: Fact) => void): Promise<boolean> {
    switch (e.do) {
      case "swap-app": {
        if (readMarker(this.d.marker)?.back) return true; // swapped back already (rescue): afterStart moves the engine on
        if ((await this.installed()) !== e.to) {
          let why = await this.swapTo(e.to);
          if (why) {
            // Its staged copy is gone: fetch that release again.
            const s = await this.check({ want: e.to });
            why = s.ok && !("none" in s) ? await this.swapTo(e.to) : `v${e.to} couldn't be fetched again (${"why" in s ? s.why : s.none})`;
          }
          if (why) {
            this.d.log(`bug: the update to v${e.to} can't swap: ${why}`);
            this.d.notify(`The update to v${e.to} is stuck: ${why}. This is ${BUG}.`);
            return true;
          }
          this.d.log(`swapped in v${e.to}; restarting on it`);
        }
        if (this.d.version !== e.to) this.d.restart();
        return true;
      }
      case "swap-back": {
        if ((await this.installed()) !== e.to) {
          const why = await this.swapTo(e.to);
          if (why) {
            this.d.log(`bug: the swap back to v${e.to} can't happen: ${why}`);
            this.d.notify(`taskbox can't go back to v${e.to}: ${why}. This is ${BUG}.`);
            return true;
          }
          this.d.log(`swapped back to v${e.to}; restarting on it`);
        }
        if (this.d.version !== e.to) this.d.restart();
        else report({ type: "swapped-back" });
        return true;
      }
      case "run-proof": {
        // One proof at a time: the start that enters proving and the restart that re-emits it can ask twice.
        if (readMarker(this.d.marker)?.back || this.proving) return true;
        this.proving = true;
        try {
          const why = await this.proof();
          if (why) this.d.log(`v${this.d.version} failed its proof: ${why}`);
          if (this.d.model().install.updating?.phase === "proving") report(why ? { type: "proof-failed" } : { type: "proof-passed" });
        } finally {
          this.proving = false;
        }
        return true;
      }
      case "prune-copies": {
        // One copy is kept for a swap back; a newer one staged meanwhile stays for its own update.
        for (const c of await copies(this.d.run, this.d.store)) {
          if (c.version === e.keep || cmpVersion(c.version, this.d.version) > 0) continue;
          rmSync(c.dir, { recursive: true, force: true });
          this.ready.delete(c.version);
        }
        return true;
      }
      case "trash-app": {
        // The app puts itself in the Trash when it unregisters the agent; whichever comes first moves it.
        const trash = join(homedir(), ".Trash");
        try {
          renameSync(this.d.app, join(trash, `Taskbox ${new Date(this.d.clock.now()).toISOString().slice(0, 19).replace(/:/g, ".")}.app`));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.d.notify(`Taskbox.app stays in Applications: drag it to the Trash (moving it may need an admin).`);
        }
        rmSync(this.d.store, { recursive: true, force: true });
        return true;
      }
      default:
        return false;
    }
  }

  // The new version proves itself: it is what the app holds, the app is signed by the pinned team (never ad hoc
  // in a release), and it reads this Mac.
  private async proof(): Promise<string | undefined> {
    const v = await this.installed();
    if (v !== this.d.version) return `the app holds v${v ?? "nothing"}, and v${this.d.version} is running`;
    const bad = await signatureProblem(this.d.run, this.d.app, this.d.team);
    if (bad) return `the app isn't taskbox's: ${bad}`;
    return this.d.probe();
  }
}

// The first act of every start, before the agent reads its state: a new version that keeps failing to start
// is put back by its own code, and launchd then starts the old one.
export async function rescue(o: { run: Runner; app: string; store: string; marker: string; version: string; now: number }): Promise<"go" | "restart"> {
  const f = firstAct(o.marker, o.version, o.now);
  if (f.go) return "go";
  const m: Marker = f.marker;
  const c = (await copies(o.run, o.store)).find((x) => x.version === m.from);
  if (!c) return "go"; // nothing to go back to: carry on, and the engine's proof decides
  swapFolders(join(o.app, "Contents"), join(c.dir, KEPT));
  writeMarker(o.marker, { ...m, back: true });
  return "restart";
}
