// The updater: the install's effects for Updating (state-machine.md 2.1), run as the user who owns the app, never
// as root. A release is checked and staged as a copy of the app's Contents beside it; when the engine says the
// box is idle (U1) the two Contents folders are swapped in one step and the agent restarts on the new version.
// The engine's proof then keeps it (I5) or swaps it back (U3, I7). Anything the release would place outside
// the app is root's, so the update waits as "Needs you: an admin must approve" and opens its pkg instead.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Clock, hhmm } from "../clock.ts";
import type { Fetch } from "../fetch.ts";
import type { Runner } from "../run.ts";
import { type CheckId, cmpVersion, type Command, type Effect, type Fact, idle, type Model } from "../../engine/index.ts";
import { copies, KEPT, signatureProblem, versionIn } from "./app.ts";
import { firstAct, type Marker, readMarker, writeMarker } from "./marker.ts";
import { CHANGE_WAIT_MS } from "../../release/signers.ts";
import { checkRelease, fetchRelease, pkgName, releases, signedHere } from "./release.ts";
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
// Checks that fail this long in a row, with no newer release taken, raise "updates are stuck". Twice the wait for
// a change of the release keys, so a rightful change never raises it, and long enough that a GitHub outage, a
// release pulled and published again, or a week away from the network don't; short enough that a Mac doesn't run
// old code unseen for long.
export const STUCK_MS = 2 * CHANGE_WAIT_MS;
// What the updater keeps across restarts, in its store: since when checks have failed in a row, and when this
// Mac first saw each change of the release keys (by SHA-256), the start of that change's wait.
const STATE = ".updates.json";
interface State {
  failingSince?: number;
  changes: Record<string, number>;
}

export interface UpdaterDeps {
  run: Runner;
  fetch: Fetch;
  clock: Pick<Clock, "now">;
  app: string; // Taskbox.app
  store: string; // the user's folder for kept and staged copies, on the app's volume
  marker: string;
  version: string; // the running engine's
  pinned: string; // the release key this engine carries
  rootKey?: string; // the root key file this engine carries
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

export type Staged = { ok: true; version: string } | { ok: false; why: string; admin?: true; waitMs?: number };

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
  private waits = new Map<string, number>(); // a version whose key change waits, and until when: not fetched before
  private st?: State;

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

  // Health: an update that needs an admin, and checks that have failed for STUCK_MS.
  failing(): CheckId[] {
    const failing: CheckId[] = this.admin ? ["admin"] : [];
    const since = this.state().failingSince;
    if (since !== undefined && this.d.clock.now() - since >= STUCK_MS) failing.push("updates");
    return failing;
  }

  private state(): State {
    if (this.st) return this.st;
    try {
      const v = JSON.parse(readFileSync(join(this.d.store, STATE), "utf8")) as State;
      const ok = (n: unknown) => Number.isSafeInteger(n);
      if (v && typeof v.changes === "object" && Object.values(v.changes).every(ok) && (v.failingSince === undefined || ok(v.failingSince))) return (this.st = v);
    } catch {}
    return (this.st = { changes: {} });
  }

  private save(change: (s: State) => void): void {
    const s = this.state();
    change(s);
    try {
      mkdirSync(this.d.store, { recursive: true, mode: 0o700 });
      const tmp = join(this.d.store, `${STATE}.${randomBytes(4).toString("hex")}`);
      writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
      renameSync(tmp, join(this.d.store, STATE));
    } catch (e) {
      this.d.log(`bug: the updater's state can't be kept: ${(e as Error).message}`);
    }
  }

  // A change of the release keys waits CHANGE_WAIT_MS from when this Mac first saw it. A clock set back starts it again.
  private changeWait(sha: string): number {
    const now = this.d.clock.now();
    const seen = this.state().changes[sha];
    if (seen === undefined || seen > now) {
      this.save((s) => {
        s.changes[sha] = now;
        const keep = Object.entries(s.changes).sort((a, b) => b[1] - a[1]).slice(0, 8);
        s.changes = Object.fromEntries(keep);
      });
      return CHANGE_WAIT_MS;
    }
    return Math.max(0, seen + CHANGE_WAIT_MS - now);
  }

  // A check that found the newest release here, or took a newer one, ends a run of failed ones.
  private checked(good: boolean): void {
    const since = this.state().failingSince;
    if (good && since !== undefined) this.save((s) => delete s.failingSince);
    if (!good && since === undefined) this.save((s) => void (s.failingSince = this.d.clock.now()));
  }

  // A release folder (statement.json, its signature, the revoke list, Taskbox-vX.pkg) checked and kept beside the app.
  async stage(folder: string): Promise<Staged> {
    if (!existsSync(join(this.d.app, "Contents"))) return { ok: false, why: `taskbox isn't installed at ${this.d.app}, so it can't update itself. Install it from its pkg.` };
    const c = await checkRelease({ run: this.d.run, pinned: this.d.pinned, rootKey: this.d.rootKey ?? "", team: this.d.team, work: this.d.store, ...(this.d.root ? { root: this.d.root } : {}), changeWait: (sha) => this.changeWait(sha) }, folder, this.d.version);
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

  // Newest first, and on to the next newer release when one can't be taken, so one bad release (unsigned, broken,
  // or a key change still waiting) never holds back a good one. A release that fails its signature costs no pkg download.
  private async checkNow(o: { want?: string }): Promise<Staged | { ok: true; none: string }> {
    const m = this.d.model();
    if (!updatable(m) && !o.want) return { ok: true, none: m.install.state === "updating" ? "an update is already running" : "taskbox isn't set up yet" };
    if (this.d.clock.now() < this.waitUntil) return { ok: false, why: this.waitText() };
    this.asked = this.d.clock.now();
    const l = await releases({ fetch: this.d.fetch, installed: this.d.version, now: this.d.clock.now, ...(o.want ? { want: o.want } : {}), ...(this.d.repo ? { repo: this.d.repo } : {}) });
    if (!l.ok && l.limited) {
      this.waitUntil = l.limited;
      return { ok: false, why: this.waitText() };
    }
    if (!l.ok) {
      if (!o.want) this.checked(!!l.none);
      return l.none ? { ok: true, none: l.why } : { ok: false, why: l.why };
    }
    const back = readMarker(this.d.marker);
    const vet = (version: string) => (folder: string) => signedHere({ run: this.d.run, pinned: this.d.pinned, work: this.d.store }, folder, version);
    const missed: string[] = [];
    let tried = false; // a release other than one that failed here before
    for (const r of l.list) {
      if (m.install.bad.includes(r.version) || (back?.back && back.to === r.version)) {
        missed.push(`v${r.version} failed its check here before`);
        continue;
      }
      tried = true;
      const until = this.waits.get(r.version);
      if (until !== undefined && this.d.clock.now() < until) {
        missed.push(`v${r.version} changes taskbox's release keys, and this Mac takes that change after ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC`);
        continue;
      }
      const got = await fetchRelease({ fetch: this.d.fetch, work: this.d.store, vet: vet(r.version) }, r);
      if (!got.ok) {
        missed.push(got.why);
        continue;
      }
      let s: Staged;
      try {
        s = await this.stage(got.folder);
      } finally {
        rmSync(got.folder, { recursive: true, force: true });
      }
      if (!s.ok && !s.admin) {
        if (s.waitMs) this.waits.set(r.version, this.d.clock.now() + s.waitMs);
        missed.push(s.why);
        continue;
      }
      for (const why of missed) this.d.log(`update check: skipped: ${why}`);
      if (!o.want) this.checked(true);
      if (s.ok && m.install.state === "setting-up") this.soon(s.version);
      else if (s.ok) this.d.fact({ type: "update-downloaded", version: s.version, verified: true });
      else this.d.notify(`Needs you: an admin must approve. ${s.why}`);
      return s;
    }
    // Nothing newer could be taken. Only releases that failed here before: nothing to do but wait for a newer one.
    if (!o.want) this.checked(false);
    for (const why of missed.slice(1)) this.d.log(`update check: skipped: ${why}`);
    return tried ? { ok: false, why: missed[0]! } : { ok: true, none: missed[0]! };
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
