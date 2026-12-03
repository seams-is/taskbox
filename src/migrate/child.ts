// The move's child, started by the guard through runChild (core/child.ts); it resumes from the journal after a restart.
import { dirname, join } from "node:path";
import { type Report, reporterFromEnv } from "../core/child.ts";
import { readOp } from "../core/ops.ts";
import { rootStateIn } from "../core/paths.ts";
import { boxNames, loadConfig, paths } from "../config.ts";
import { monotonicMs } from "../clock.ts";
import { realSys, type Sys } from "../sys.ts";
import { migrateEnv } from "./box.ts";
import { readJournal } from "./journal.ts";
import { runMigration } from "./run.ts";

export const MIGRATE_CHILD = "/opt/taskbox/app/src/migrate/child.ts";
export const MIGRATE_EVENTS = ["takeover."];

export interface MigrateChildRun {
  sys: Sys;
  root: string;
  op: string;
  send(r: Report): void;
  out(line: string): void;
  rootUid?: number;
  chown?: (path: string, uid: number, gid: number) => void;
  clock?: () => number;
}

export async function runMigrateChild(c: MigrateChildRun): Promise<number> {
  const app = join(c.root, "opt/taskbox/app");
  const p = paths(c.root, boxNames(app, c.rootUid ?? 0));
  const state = rootStateIn(dirname(p.installId));
  const rec = readOp({ dir: state.ops, owner: c.rootUid ?? 0 }, c.op);
  if (rec.kind !== "ok" || rec.value.type !== "migrate-v3" || rec.value.state !== "running") {
    c.send({ end: { state: "failed", why: "the child's op isn't a running migrate-v3" } });
    return 1;
  }
  const j = readJournal(state.dir, c.rootUid ?? 0);
  if (j.kind !== "ok" || j.value.tag !== rec.value.params.tag) {
    c.send({ end: { state: "failed", why: "the child's op is for another upgrade than the journal's" } });
    return 1;
  }
  try {
    const cfg = loadConfig(p.app, p.boxSettings, c.rootUid ?? 0);
    const env = migrateEnv({ sys: c.sys, p, cfg, state, op: c.op, report: c.send, log: c.out, clock: c.clock ?? monotonicMs, ...(c.rootUid !== undefined ? { rootUid: c.rootUid } : {}), ...(c.chown ? { chown: c.chown } : {}) });
    const end = await runMigration(env);
    c.send({ end });
    return end.state === "succeeded" ? 0 : 1;
  } catch (e) {
    const why = String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, " ").slice(0, 200);
    c.out(`the upgrade to v3 stopped: ${why}`);
    c.send({ end: { state: "failed", why: `the upgrade to v3 stopped: ${why}` } });
    return 1;
  }
}

if (import.meta.main) {
  void (async () => {
    const r = reporterFromEnv();
    process.exit(await runMigrateChild({ sys: realSys("/var/root"), root: "/", op: process.env.TASKBOX_OP!, send: (x) => r.send(x), out: (l) => console.log(l) }));
  })();
}
