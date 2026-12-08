// The updater: the install's effects for Updating (state-machine.md 2.1), run as the user who owns the app, never
// as root. A release is checked and staged as a copy of the app's Contents beside it; when the engine says the
// box is idle (U1) the two Contents folders are swapped in one step and the agent restarts on the new version.
// The engine's proof then keeps it (I5) or swaps it back (U3, I7). Anything the release would place outside
// the app is root's, so the update waits as "Needs you: an admin must approve" and opens its pkg instead.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Clock, hhmm } from "../clock.ts";
import type { Fetch } from "../fetch.ts";
import type { Runner } from "../run.ts";
import { type CheckId, cmpVersion, type Command, type Effect, type Fact, idle, type Model } from "../../engine/index.ts";
import { copies, KEPT, signatureProblem, versionIn } from "./app.ts";
import { firstAct, type Marker, readMarker, writeMarker } from "./marker.ts";
import { checkRelease, download, pkgName } from "./release.ts";
import { swapFolders } from "./swap.ts";
import { BUG } from "../report.ts";

// When this Mac looks for a new release by itself: a little after the agent starts (by then a login or a boot
// has done its own work, and the network is up), a little after the Mac wakes from sleep, and each hour after
// the last check. Never twice within CHECK_GAP_MS whatever asked, and never while GitHub says to wait. A
// person's taskbox update always asks GitHub at once, unless GitHub said to wait.
export const FIRST_CHECK_MS = 2 * 60_000;
export const CHECK_EVERY_MS = 60 * 60_000;
export const CHECK_GAP_MS = 5 * 60_000;
// The schedule's tick. Asleep, a Mac runs no ticks, so the first tick after a wake comes late by about the
// sleep's length: a gap over WOKE_MS between two ticks is a wake. It needs no hook into macOS, and a clock
// set forward reads the same, which only means one more check.
export const TICK_MS = 60_000;
export const WOKE_MS = 3 * TICK_MS;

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
  private next?: string; // partway through setup: a staged version the updater swaps in itself at a quiet turn
  private checking?: Promise<Staged | { ok: true; none: string }>;
  private asked = -Infinity; // when this Mac last asked GitHub for its releases
  private waitUntil = 0; // GitHub limits this network's requests until then

  constructor(readonly d: UpdaterDeps) {}

  async init(): Promise<void> {
    this.fromApp = (await this.installed()) === this.d.version;
    for (const c of await copies(this.d.run, this.d.store)) this.ready.add(c.version);
  }

  // An install (the pkg) replaced the app under this agent: it restarts from the new app once no work runs,
  // the idle moment an update waits for (U1), so a running job is never cut. Not while an update runs: that
  // restarts by itself. Each turn, and only for an agent that started as the app here's version: a build run
  // from elsewhere never restarts for it. Partway through setup the engine runs no update (I4 is from
  // Installed), so a staged version is swapped in here first, as the pkg would place it.
  async replaced(): Promise<void> {
    if (!this.fromApp || !updatable(this.d.model())) return void (this.due = undefined);
    if (this.next && this.d.model().install.state === "setting-up" && quiet(this.d.model())) await this.early(this.next);
    const v = await this.installed();
    this.due = v && v !== this.d.version ? v : undefined;
    if (!this.due || !quiet(this.d.model())) return;
    this.d.log(`the app here is v${this.due} now, installed over v${this.d.version}; restarting on it`);
    this.d.restart();
  }

  // Partway through setup, a checked release staged here is installed at the next quiet turn.
  soon(version: string): void {
    if (cmpVersion(version, this.d.version) > 0 && this.ready.has(version)) this.next = version;
  }

  // The swap the engine's U1 does, with its marker: a new version that can't start is put back by its first
  // act (rescue), and afterStart keeps that marker while setup lasts so the same version isn't taken again.
  private async early(version: string): Promise<void> {
    delete this.next;
    writeMarker(this.d.marker, { to: version, from: this.d.version, since: this.d.clock.now() });
    const why = await this.swapTo(version);
    if (!why) return this.d.log(`swapped in v${version} partway through setup`);
    rmSync(this.d.marker, { force: true });
    this.d.log(`bug: the update to v${version} can't swap: ${why}`);
    this.d.notify(`The update to v${version} is stuck: ${why}. This is ${BUG}.`);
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

  // On the schedule (checkOnSchedule), and for taskbox update: the newest release on this Mac's channel, downloaded, checked and staged.
  // The engine then installs it at an idle moment (I4).
  // One at a time: a check asked while one runs (the hour's, this Mac's, a paired Mac's) gets that one's answer.
  check(o: { want?: string } = {}): Promise<Staged | { ok: true; none: string }> {
    if (o.want) return this.checkNow(o);
    this.checking ??= this.checkNow(o).finally(() => delete this.checking);
    return this.checking;
  }

  // The schedule's own check (checkOnSchedule): none within CHECK_GAP_MS of the last, or while GitHub says to wait.
  mayCheck(): boolean {
    const now = this.d.clock.now();
    return now - this.asked >= CHECK_GAP_MS && now >= this.waitUntil;
  }

  private async checkNow(o: { want?: string }): Promise<Staged | { ok: true; none: string }> {
    const m = this.d.model();
    if (!updatable(m) && !o.want) return { ok: true, none: m.install.state === "updating" ? "an update is already running" : "taskbox isn't set up yet" };
    if (this.d.clock.now() < this.waitUntil) return { ok: false, why: this.waitText() };
    this.asked = this.d.clock.now();
    const got = await download({ fetch: this.d.fetch, work: this.d.store, installed: this.d.version, now: this.d.clock.now, ...(o.want ? { want: o.want } : {}), ...(this.d.repo ? { repo: this.d.repo } : {}) });
    if (!got.ok && got.limited) {
      this.waitUntil = got.limited;
      return { ok: false, why: this.waitText() };
    }
    if (!got.ok) return got.none ? { ok: true, none: got.why } : { ok: false, why: got.why };
    try {
      const back = readMarker(this.d.marker);
      if (m.install.bad.includes(got.version) || (back?.back && back.to === got.version)) return { ok: true, none: `v${got.version} failed its check here before` };
      const s = await this.stage(got.folder);
      if (s.ok && m.install.state === "setting-up") this.soon(s.version);
      else if (s.ok) this.d.fact({ type: "update-downloaded", version: s.version, verified: true });
      else if (s.admin) this.d.notify(`Needs you: an admin must approve. ${s.why}`);
      return s;
    } finally {
      rmSync(got.folder, { recursive: true, force: true });
    }
  }

  private waitText(): string {
    return `GitHub is limiting requests from this network, so taskbox checks for a new release again after ${hhmm(this.waitUntil)}`;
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
    if (mk?.back && !u && this.d.model().install.state === "setting-up") return this.d.notify(`v${mk.to} couldn't start here, so taskbox is back on v${mk.from}. This is ${BUG}.`);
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

// An install the updater acts on: set up, or partway through setup. Not while an update or a removal runs.
const updatable = (m: Model) => m.install.state === "installed" || m.install.state === "setting-up";
// The moment a restart may follow: no work runs, and no setup step is being done right now.
const quiet = (m: Model) => updatable(m) && idle(m) && !(m.install.state === "setting-up" && Object.values(m.install.setup).some((s) => s.state === "doing"));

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

// The schedule of this Mac's own checks (FIRST_CHECK_MS, CHECK_EVERY_MS): one tick a minute decides. A check
// held back by the gap or by GitHub runs at the first tick after. Returns the stop.
export function checkOnSchedule(u: Pick<Updater, "check" | "mayCheck">, clock: Pick<Clock, "now" | "every">, log: (line: string) => void): () => void {
  let last = clock.now();
  let due = last + FIRST_CHECK_MS;
  return clock.every(TICK_MS, () => {
    const now = clock.now();
    if (now - last > WOKE_MS) due = now + TICK_MS; // woke: the next tick checks, once the network is back
    last = now;
    if (now < due || !u.mayCheck()) return;
    due = now + CHECK_EVERY_MS;
    void u.check().then((r) => !r.ok && log(`update check: ${r.why}`), (e) => log(`bug: update check: ${(e as Error).message}`));
  });
}
