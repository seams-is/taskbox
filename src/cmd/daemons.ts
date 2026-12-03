import { BUG } from "../bug.ts";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { readRecord } from "../accounts.ts";
import type { CliDeps, CommandSpec, Ctx } from "../command.ts";
import { boxNames, type Paths } from "../config.ts";
import { INSTALL_NAME } from "../layout.ts";
import type { OpsDeps } from "../ops.ts";
import { SOURCE_TREE } from "../self.ts";

let ownInstall: string | null | undefined;
function own(): string | undefined {
  if (ownInstall === undefined) {
    try {
      if (SOURCE_TREE === undefined) throw new Error("no source tree");
      const dir = realpathSync(join(SOURCE_TREE, ".."));
      ownInstall = INSTALL_NAME.test(basename(dir)) ? dir : null;
    } catch {
      ownInstall = null;
    }
  }
  return ownInstall ?? undefined;
}

export function installMoved(root: string): boolean {
  const mine = own();
  if (!mine) return false;
  try {
    return realpathSync(join(root, "opt/taskbox")) !== mine;
  } catch {
    return true;
  }
}

const V2_SERVICE = "ci";

function loopService(c: Ctx): string {
  try {
    return boxNames(c.app).service;
  } catch {
    return readRecord(join(c.root, "opt/taskbox-state/accounts.json")).inUse?.service ?? V2_SERVICE;
  }
}

// Root's uid and the service account's, so a later release's LaunchAgents in its gui domain are booted out on rollback.
export async function watcherOps(deps: CliDeps, p: Paths): Promise<OpsDeps> {
  return { sys: deps.sys("/var/root"), paths: p, uid: deps.uid, serviceUid: await deps.serviceUid(p.service), say: () => {}, ask: async () => "no" };
}

function fileStamp(lstat: typeof import("node:fs").lstatSync, path: string): string {
  try {
    const st = lstat(path);
    return `${st.size}:${st.mtimeMs}:${st.ino}`;
  } catch {
    return "-";
  }
}

// Written only when it differs from the last line, so a guard that launchd restarts in a loop can't rotate out real events.
export function exitLine(file: string, log: { write(line: string): void }, line: string): void {
  try {
    const { closeSync, fstatSync, openSync, readSync } = require("node:fs") as typeof import("node:fs");
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const n = Math.min(size, 4096);
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, size - n);
      const last = buf.toString("utf8").trimEnd().split("\n").at(-1) ?? "";
      if (last.endsWith(` ${line}`)) return;
    } finally {
      closeSync(fd);
    }
  } catch {}
  log.write(line);
}

// The guard record's inode: each pass renames a new file into place, so a new inode is a new pass and no clock is read. -1 when none.
function recordFile(p: Paths): number {
  try {
    return (require("node:fs") as typeof import("node:fs")).lstatSync(p.guardState).ino;
  } catch {
    return -1;
  }
}

// The current guard works when launchd shows it running with a pid and it has written a guard record of its own since this guard first saw that pid.
// Loaded alone proves nothing: a guard that crashes on start is loaded too.
export function currentProof(sys: import("../sys.ts").Sys, p: Paths, label: string, rootUid = 0): { works: () => Promise<boolean>; running: () => boolean } {
  let seen: { pid: number; file: number } | undefined;
  const works = async () => {
    const { readGuard } = await import("../guard.ts");
    const r = await sys.run("/bin/launchctl", ["print", `system/${label}`], { timeoutMs: 10_000 }).catch(() => ({ code: -1, stdout: "" }));
    const running = r.code === 0 && /^\s*state = running\s*$/m.test(r.stdout);
    const pid = Number(/^\s*pid = (\d{1,7})\s*$/m.exec(r.stdout)?.[1]);
    if (!running || !Number.isInteger(pid) || pid <= 0) {
      seen = undefined;
      return false;
    }
    if (seen?.pid !== pid) {
      seen = { pid, file: recordFile(p) };
      return false;
    }
    return recordFile(p) !== seen.file && recordFile(p) !== -1 && readGuard(p, 0, rootUid, false) !== undefined;
  };
  return { works, running: () => seen !== undefined };
}

// The lone guard's watch: Screen Sharing's pf rules and the fence. Stops before acting when the current guard works.
async function loneGuard(sys: import("../sys.ts").Sys, cfg: import("../config.ts").Config, p: Paths, keepGoing: () => boolean, works: () => Promise<boolean>): Promise<boolean> {
  const { fenceRunner, GUARD_FULL_MS, GUARD_TICK_MS, guardOnce, readGuard, rulesInPlace, tunOf } = await import("../guard.ts");
  const FULL_EVERY = Math.round(GUARD_FULL_MS / GUARD_TICK_MS);
  const fence = fenceRunner({ sys, cfg, p });
  let fencing: Promise<unknown> | undefined;
  const fenceOnce = () => {
    fencing ??= fence()
      .catch(() => undefined)
      .finally(() => (fencing = undefined));
  };
  let last = await guardOnce(sys, cfg, readGuard(p, 0, 0, false));
  fenceOnce();
  let sinceFull = 0;
  while (keepGoing()) {
    await sys.sleep(GUARD_TICK_MS);
    if (await works()) return true;
    if (++sinceFull >= FULL_EVERY || !(last.ok && (await rulesInPlace(sys, tunOf(cfg))))) {
      last = await guardOnce(sys, cfg, last);
      sinceFull = 0;
    }
    fenceOnce();
  }
  return false;
}

export const PROOF_WAIT_TICKS = 5;

export const commands: CommandSpec[] = [
  {
    path: ["guard"],
    summary: "The guard: keeps Screen Sharing to Tailscale and runs root's passes.",
    who: ["launchd"],
    internal: true,
    async run(c) {
      if (c.uid !== 0) {
        c.say("The guard runs by itself. Type taskbox check to see it.");
        return 1;
      }
      const { GUARD_LABEL, loadConfig } = await import("../config.ts");
      const { Log } = await import("../log.ts");
      const { guardWatch, labelProblem, workspaceRunner } = await import("../guard.ts");
      const { guardAgent } = await import("../install.ts");
      const p = c.p;
      const chown = c.chown;
      const glog = new Log(p.guardLog, undefined, 1_000_000);
      const sys = c.deps.sys("/var/root");
      const keepGoing = c.deps.guardTicks ?? (() => true);
      const xpc = c.env.XPC_SERVICE_NAME;
      const was = xpc ? xpc.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 60) : "";
      const launchctl = (args: string[]) => sys.run("/bin/launchctl", args, { timeoutMs: 10_000 }).catch(() => ({ code: -1 }));
      // A guard under another label boots its own job out so KeepAlive doesn't restart it every 10 s.
      const goOut = async () => {
        if (xpc && /^[A-Za-z0-9._-]{1,128}$/.test(xpc) && xpc !== GUARD_LABEL) await launchctl(["bootout", `system/${xpc}`]);
      };
      if (labelProblem(xpc) !== undefined) {
        const proof = currentProof(sys, p, GUARD_LABEL, c.ops.rootUid ?? 0);
        const works = proof.works;
        const { GUARD_TICK_MS } = await import("../guard.ts");
        for (let i = 0; i < PROOF_WAIT_TICKS && keepGoing(); i++) {
          if (await works()) {
            exitLine(p.guardLog, glog, `A guard ${was ? `under ${was}` : "that launchd didn't start"} exited: the guard under ${GUARD_LABEL} works, so there is one writer.`);
            c.say(`The guard runs only as ${GUARD_LABEL}, started by launchd. This one exits.`);
            await goOut();
            return 1;
          }
          if (!proof.running()) break;
          await sys.sleep(GUARD_TICK_MS);
        }
        // The only working guard, under an old label: keeps the pf rules and the fence so the box is never left with no guard.
        // Writes no workspace or guard record.
        exitLine(p.guardLog, glog, `This guard runs as ${was || "no label"}, and no working guard runs as ${GUARD_LABEL}: it keeps Screen Sharing's rules and the fence, and writes no workspace, until the guard under ${GUARD_LABEL} works.`);
        const cfg = loadConfig(p.app, p.boxSettings);
        if (await loneGuard(sys, cfg, p, keepGoing, works)) {
          exitLine(p.guardLog, glog, `The guard under ${GUARD_LABEL} works now: this one exits, so there is one writer.`);
          await goOut();
        }
        return 1;
      }
      const cfg = loadConfig(p.app, p.boxSettings);
      await Promise.all([guardAgent({ sys, paths: p, chown }, cfg.accounts.agent, glog), guardWatch(sys, cfg, p, keepGoing, workspaceRunner({ sys, cfg, p, chown }, glog))]);
      return 1;
    },
  },
  {
    path: ["loop"],
    summary: "The loop: takes jobs and runs their VMs, in the service account's session.",
    who: ["launchd"],
    internal: true,
    // Only the service account's LaunchAgent runs the loop, and only from the install /opt/taskbox names; others exit for launchd to start that one.
    async first(c) {
      own();
      const service = loopService(c);
      const cu = await c.deps.serviceUid(service);
      if (cu === undefined) return c.env.USER === service ? 1 : 0;
      if (c.uid !== cu) return 0;
      if (installMoved(c.root)) return (await import("../loop.ts")).RESTART;
      const { loopGate } = await import("../migrate/gate.ts");
      const { homedir } = await import("node:os");
      const { Log } = await import("../log.ts");
      const { realClock } = await import("../clock.ts");
      return loopGate({
        root: c.root,
        serviceHome: c.env.HOME ?? homedir(),
        serviceUid: cu,
        pid: process.pid,
        install: own(),
        now: () => realClock.now(),
        sleep: (ms) => realClock.sleep(ms),
        moved: () => installMoved(c.root),
        settingsReadable: () => {
          try {
            boxNames(c.app);
            return true;
          } catch {
            return false;
          }
        },
        log: (l) => new Log(join(c.env.HOME ?? homedir(), ".taskbox", "gate.log")).write(l),
      });
    },
    async run(c) {
      const { lstatSync, mkdirSync, readFileSync } = await import("node:fs");
      const { loadConfig, sourceAppId, sourceKeyPath, timingsOf } = await import("../config.ts");
      const { GitHub } = await import("../github.ts");
      const { Log } = await import("../log.ts");
      const { loopStopped, runLoop } = await import("../loop.ts");
      const { QueueReader, queueReaderFor } = await import("../queue.ts");
      const { mirrorLogLine } = await import("../shared.ts");
      const { sourceFor } = await import("../source.ts");
      const { stateHold } = await import("../workspace/hold.ts");
      const { uid, cu, S, p } = c;
      if (cu === undefined) return c.env.USER === S ? 1 : 0;
      if (uid !== cu) return 0;
      // launchd sends the loop's output nowhere, so an error escaping the try would restart the loop every 30 s with no trace.
      const log = new Log(p.log, (line) => mirrorLogLine(p, line));
      const crash = (e: unknown) => process.exit(loopStopped(p, log, e));
      process.on("uncaughtException", crash);
      process.on("unhandledRejection", crash);
      try {
        mkdirSync(p.projectState, { recursive: true, mode: 0o700 });
        const cfg = loadConfig(p.app, p.boxSettings);
        const sys = c.deps.sys(p.serviceHome);
        const { askerFor, BrokerGitHub, brokerHere, brokerSourceTokens } = await import("../broker.ts");
        const { brokerPathsOf } = await import("../keys.ts");
        const keeper = brokerHere(brokerPathsOf(p).socket) ? askerFor(brokerPathsOf(p).socket) : undefined;
        // Once box.json names the runner App, the keeper holds it: the loop never falls back to an old key.
        if (!keeper && cfg.runnerApp) throw new Error("the GitHub key keeper isn't running, so the loop waits for it");
        const pem = keeper ? "" : readFileSync(p.key, "utf8");
        if (pem) log.secret(pem);
        const gh = keeper ? new BrokerGitHub(sys, cfg, log, keeper) : new GitHub(sys, cfg, pem, log);
        const checks = { sys, cfg, paths: p, uid, serviceUid: cu };
        const keyPath = sourceKeyPath(p, sourceAppId(cfg));
        const reader = keeper ? (await import("../queue.ts")).brokerQueueReader(sys, cfg, log, brokerSourceTokens(keeper)) : queueReaderFor(sys, cfg, p.actionsKeyDir, keyPath, cu, log);
        const { recordQueued, startJobFiles } = await import("../jobs.ts");
        startJobFiles(p);
        const { recordRate } = await import("../sourcerate.ts");
        const source = recordQueued(recordRate(sourceFor(cfg, reader, timingsOf(cfg).sourcePollSeconds * 1000), reader instanceof QueueReader ? reader : undefined, p, cu), p);
        const { settingsFilesForApp } = await import("../settings/inforce.ts");
        const stamp = () => [p.boxSettings, settingsFilesForApp(p.app).inForce, sourceKeyPath(p, sourceAppId(cfg)), p.key].map((f) => fileStamp(lstatSync, f)).join("|");
        const settingsAt = stamp();
        let saidSettings = false;
        const relabel = () => {
          if (installMoved(c.root)) return true;
          if (stamp() === settingsAt) return false;
          if (!saidSettings) log.write("This box's own settings, its settings commit or an App's key changed: the loop restarts once no job runs, and reads them.");
          saidSettings = true;
          return true;
        };
        const workspaces = stateHold(p.workspaces, 0, () => sys.now(), { on: cfg.approverKey !== undefined /* not trust: whether a stale state is a problem */ });
        const tokens = reader instanceof QueueReader ? reader : undefined;
        return await runLoop({ sys, cfg, paths: p, gh, log, checks, slot: 1, source, relabel, workspaces, tokens });
      } catch (e) {
        return loopStopped(p, log, e);
      }
    },
  },
  {
    path: ["rollback-watch"],
    summary: "The rollback watcher the upgrade to v3 leaves, as root.",
    who: ["launchd"],
    internal: true,
    // Runs as root from its own install folder and reads that folder's settings, never /opt/taskbox's.
    async early(c) {
      if (c.uid !== 0) {
        c.say("taskbox rollback-watch is launchd's, run as root after the upgrade to v3. Nothing to do.");
        return 1;
      }
      const { boxNames, paths } = await import("../config.ts");
      const { Log } = await import("../log.ts");
      const { rollbackWatch } = await import("../ops.ts");
      let n: ReturnType<typeof boxNames>;
      try {
        if (SOURCE_TREE === undefined) throw new Error("The compiled engine has no install folder of its own");
        n = boxNames(SOURCE_TREE);
      } catch (e) {
        c.say(`${(e as Error).message}, so the rollback watcher can't run. ${BUG}`);
        return 1;
      }
      const wp = paths(c.root, n);
      const log = new Log(wp.guardLog, undefined, 1_000_000);
      return rollbackWatch(await watcherOps(c.deps, wp), (l) => log.write(l));
    },
  },
];
