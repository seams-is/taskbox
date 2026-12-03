// taskbox diagnose: one bundle of logs, daemons, accounts, folders, settings sources and records, with no secret in it.
// The guard leaves it for the agent account alone, which reads it once; the controller keeps it and says where.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeRecord } from "../src/accounts.ts";
import { paths } from "../src/config.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { diagnoseBundle } from "../src/diagnose.ts";
import { handlers } from "../src/handlers/diagnose.ts";
import { commands } from "../src/cmd/diagnose.ts";
import { brokerPathsOf } from "../src/keys.ts";
import { diagnoseFromController } from "../src/controller/diagnose.ts";
import { home } from "../src/controller/home.ts";
import { FakeSys } from "./fake.ts";
import { CFG, fakeLaunchd, tempRoot, testBox } from "./helpers.ts";

const me = process.getuid!();
const T = Date.UTC(2026, 11, 3, 17, 0, 0);
const TOKEN = `ghs_${"Z".repeat(36)}`;

function box() {
  const p = paths(tempRoot(), testBox());
  const s = rootStateOf(p);
  mkdirSync(s.dir, { recursive: true, mode: 0o755 });
  chmodSync(s.dir, 0o755);
  mkdirSync(dirname(p.guardLog), { recursive: true });
  writeFileSync(p.guardLog, [`${new Date(T - 48 * 3_600_000).toISOString()} too old`, `${new Date(T - 60_000).toISOString()} requests: the agent spool is closed ${TOKEN}`].join("\n"));
  mkdirSync(dirname(p.log), { recursive: true });
  writeFileSync(p.log, `${new Date(T - 30_000).toISOString()} error: the GitHub key keeper isn't running\n`);
  mkdirSync(brokerPathsOf(p).keys, { recursive: true });
  writeFileSync(join(brokerPathsOf(p).keys, "runner-1234.pem"), "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n");
  writeFileSync(p.boxSettings, JSON.stringify({ runnerApp: { appId: 1234, app: "a" } }), { mode: 0o644 });
  writeRecord({ chown: () => {}, rootUid: me }, p.accountsRecord, { made: { "taskbox-agent": { role: "agent", uid: me } } });
  const sys = new FakeSys();
  sys.clock = T;
  fakeLaunchd(sys, new Set(["local.taskbox.guard"]));
  sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/id" ? (args[1] === "taskbox-agent" ? { code: 0, stdout: `${me}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "no such user\n" }) : undefined));
  return { p, s, sys };
}

describe("the bundle", () => {
  test("logs of the hours asked for, daemons, accounts, folders and settings sources, with no key or token", async () => {
    const { p, sys } = box();
    const b = await diagnoseBundle({ sys, cfg: CFG, p, rootUid: me }, 24);
    const text = JSON.stringify(b);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("secret");
    expect((b.logs as { guard: string[] }).guard).toHaveLength(1);
    expect((b.logs as { loop: string[] }).loop[0]).toContain("the GitHub key keeper isn't running");
    const daemons = b.daemons as { label: string; loaded: boolean; plist: boolean }[];
    expect(daemons.find((x) => x.label === "local.taskbox.broker")).toMatchObject({ loaded: false, plist: false });
    expect(daemons.find((x) => x.label === "local.taskbox.guard")).toMatchObject({ loaded: true });
    expect(b.accounts).toMatchObject({ agent: { name: "taskbox-agent", uid: me, recorded: "agent" }, keeper: { name: "_taskboxgh", uid: null } });
    expect((b.folders as { path: string; mode?: string }[]).find((f) => f.path === brokerPathsOf(p).keys)?.mode).toBeDefined();
    expect((b.settings as { boxKeys: string[] }).boxKeys).toEqual(["runnerApp"]);
  });
});

describe("from the controller", () => {
  test("the guard leaves it at 0400 for the agent; the signed command reads it once and the file goes", async () => {
    const { p, s, sys } = box();
    const id = "rq_01JD8Q4ZZZZZZZZZZZZZZZZZZZ";
    const h = handlers.signed[0]!;
    expect(h.check!({ hours: "6" })).toBeUndefined();
    expect(h.check!({ hours: "999" })).toBeDefined();
    const a = await h.apply({ sys, cfg: CFG, p, state: s, rootUid: me, chown: () => {}, events: { write: () => {} } as never, log: () => {}, now: T }, { id, statement: { args: { hours: "6" } } as never, by: {} as never });
    expect(a.ok).toBe(true);
    const file = join(s.dir, "diagnose", `${id}.json`);
    expect(lstatSync(file).mode & 0o777).toBe(0o400);
    const spec = commands[0]!;
    const out = await spec.afterSigned!({ own: p, say: () => {} } as never, { exit: 0, result: { request: id, said: a.said } });
    expect(typeof out === "object" && (out.result?.bundle as { hours: number }).hours).toBe(6);
    expect(existsSync(file)).toBe(false);
  });

  test("the controller keeps the bundle in its folder and says where, never on the screen", async () => {
    const { p, sys } = box();
    const b = await diagnoseBundle({ sys, cfg: CFG, p, rootUid: me });
    const h = home(mkdtempSync(join(tmpdir(), "tb-home-")));
    const said: string[] = [];
    const envelope = { answers: 4, command: "diagnose", box: { name: "taskbox-1", installId: null, release: null }, at: "2026-12-03T17:00:00Z", ok: true, exit: 0, changed: true, op: null, result: { request: "rq_x", said: "ready", bundle: b }, lines: [], error: null, next: [], final: true };
    const code = await diagnoseFromController({ home: h, now: () => T } as never, ["diagnose", "--box", "taskbox-1"], { out: (l) => void said.push(l), draw: () => {} }, async (_d, argv, io) => (expect(argv).toContain("--json"), io.out(JSON.stringify(envelope)), 0));
    expect(code).toBe(0);
    const dir = join(h.dir, "diagnose", "taskbox-1-2026-12-03T17-00-00Z");
    expect(said).toEqual([`Saved taskbox-1's diagnose bundle to ${dir}`]);
    expect(readFileSync(join(dir, "loop.log"), "utf8")).toContain("the GitHub key keeper isn't running");
    expect(JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8")).release).toBeDefined();
  });
});
