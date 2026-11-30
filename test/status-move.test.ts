// The rc.1 trial: v2.6.1's update placed v3 and its rollback watcher, and the admin typed taskbox
// status before the move's step 1 had run. v2.6.1's taskbox.json is in the kept install, which only
// root can read, and v3 has none. status, as the admin, still shows the box and the move.
import { UPDATE_OR_BUG } from "../src/bug.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, main } from "../src/cli.ts";
import { paths } from "../src/config.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { writeJournal } from "../src/migrate/journal.ts";
import { convertV2, writeV2Copy } from "../src/migrate/v2settings.ts";
import { FakeSys } from "./fake.ts";
import { fakeLaunchd, quietBox, tempRoot } from "./helpers.ts";

const me = process.getuid!();
const ADMIN = me + 1000; // not root, not the service account
const M = 60_000;
const T0 = Date.UTC(2031, 0, 6, 13, 0);
const V2_DOC = { project: "app", org: "example-org", repo: "taskbox", remoteUser: "remote", screenSharingUsers: [] };
const KEPT = "taskbox-c7d2414aaaaa-AAAAAA";
const PLACED = "taskbox-bbbbbbbbbbbb-BBBBBB";

// The box just after v2.6.1's update: /opt/taskbox is v3 with no taskbox.json, /opt/taskbox.prev is
// v2.6.1 with its own, unreadable here as it is to an admin, and v2.6.1's watch file and shared folder.
function trialBox(o: { shared?: boolean } = {}) {
  const root = tempRoot();
  const p = paths(root, { project: "app", service: "ci" });
  const opt = join(root, "opt");
  const v2 = join(opt, KEPT);
  const v3 = join(opt, PLACED);
  for (const d of [v2, v3]) mkdirSync(join(d, "app"), { recursive: true });
  writeFileSync(join(v2, "app/taskbox.json"), JSON.stringify(V2_DOC));
  chmodSync(join(v2, "app/taskbox.json"), 0o000);
  writeFileSync(join(v2, "installed.json"), JSON.stringify({ tag: "v2.6.1", commit: "c".repeat(40) }));
  writeFileSync(join(v3, "installed.json"), JSON.stringify({ tag: "v3.0.0-rc.1", commit: "b".repeat(40) }));
  rmSync(p.opt, { recursive: true, force: true });
  symlinkSync(PLACED, p.opt);
  symlinkSync(KEPT, p.prev);
  mkdirSync(rootStateOf(p).dir, { recursive: true, mode: 0o755 });
  mkdirSync(p.serviceHome, { recursive: true });
  if (o.shared !== false) {
    mkdirSync(p.shared, { recursive: true, mode: 0o755 });
    writeFileSync(join(p.shared, "loop-state.json"), JSON.stringify({ lastJob: "build #7", lastJobResult: "passed" }), { mode: 0o644 });
  }
  mkdirSync(p.tailscaleState, { recursive: true });
  writeFileSync(join(p.tailscaleState, "..", "taskbox-rollback-watch.json"), JSON.stringify({ v: 1, tag: "v3.0.0-rc.1", to: v3, back: v2, placedAt: T0, deadline: T0 + 70 * M }), { mode: 0o644 });
  return { root, p };
}

async function asAdmin(argv: string[], root: string) {
  const sys = new FakeSys();
  sys.clock = T0 + 5 * M;
  quietBox(sys);
  fakeLaunchd(sys);
  const said: string[] = [];
  const errs: string[] = [];
  const deps: CliDeps = {
    sys: () => sys,
    uid: ADMIN,
    serviceUid: async () => me,
    env: { HOME: "/Users/admin" },
    tty: () => 0,
    user: () => "admin",
    ask: async () => "",
    say: (l) => said.push(l),
    err: (l) => errs.push(l),
    root,
    chown: () => {},
    rootUid: me,
  };
  return { code: await main(argv, deps), said, errs };
}

describe("status as the admin while the box moves to v3", () => {
  test("before the guard begins: the box from v2.6.1's shared copies, and the move with its rollback deadline", async () => {
    const { root } = trialBox();
    const r = await asAdmin(["status"], root);
    const text = r.said.join("\n");
    expect(r.code).toBe(0);
    expect(text).not.toContain("can't run");
    expect(text).not.toContain("agents fix it");
    expect(text).toContain("Last job:  build #7, passed");
    expect(text).toContain("Move:      to v3.0.0-rc.1: v3's guard starts the move");
    expect(text).toMatch(/Rollback clock: deadline \d\d:\d\d\./);
  });

  test("once the guard has begun, before step 1: the step the move is on", async () => {
    const { root, p } = trialBox();
    writeJournal(rootStateOf(p).dir, { v: 1, tag: "v3.0.0-rc.1", to: join(root, "opt", PLACED), back: join(root, "opt", KEPT), startedAt: T0, done: { loop: T0 } }, { owner: me });
    const r = await asAdmin(["status"], root);
    const text = r.said.join("\n");
    expect(r.code).toBe(0);
    expect(text).not.toContain("agents fix it");
    expect(text).toContain("Move:      to v3.0.0-rc.1: reading v2.6.1's settings");
  });

  test("after step 1, the 0644 copy names the box, as before", async () => {
    const { root, p } = trialBox();
    mkdirSync(join(rootStateOf(p).dir, "settings"), { recursive: true });
    writeV2Copy(p.app, convertV2(V2_DOC), { owner: me });
    const r = await asAdmin(["status"], root);
    expect(r.said.join("\n")).toContain("Move:      to v3.0.0-rc.1");
    expect(r.said.join("\n")).not.toContain("agents fix it");
  });

  test("with no shared folder to name the project, status still says the move is under way, and nothing for anyone to fix", async () => {
    const { root } = trialBox({ shared: false });
    const r = await asAdmin(["status"], root);
    const text = r.said.join("\n");
    expect(r.code).toBe(0);
    expect(r.said[0]).toBe("The box is moving to v3, and its settings can be read once the move has read v2.6.1's.");
    expect(text).toContain("Move:      to v3.0.0-rc.1: v3's guard starts the move");
    expect(text).toMatch(/Rollback clock: deadline \d\d:\d\d\./);
    expect(text).not.toContain("agents fix it");
    // With --json it succeeds too, the move its result.
    const j = await asAdmin(["status", "--json"], root);
    const e = JSON.parse(j.said[0]!);
    expect([j.code, e.ok, e.error, e.result.moving, e.lines[0]]).toEqual([0, true, null, true, "The box is moving to v3, and its settings can be read once the move has read v2.6.1's."]);
    expect(e.result.move[0]).toBe("Move:      to v3.0.0-rc.1: v3's guard starts the move");
  });

  test("with no move under way, a settings file nobody can read says what to do", async () => {
    const { root } = trialBox({ shared: true });
    rmSync(join(root, "private/var/db/taskbox-rollback-watch.json"));
    const r = await asAdmin(["status"], root);
    // An error line: stderr, and nothing on stdout.
    expect([r.code, r.said, r.errs]).toEqual([1, [], [`taskbox.json can't be read, so taskbox can't run. ${UPDATE_OR_BUG}`]]);
  });
});
