// A paired controller reads the box as its agent account: each check's detail and fix, with no secret in them.
// Any other account still reads names and results only.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkAnswer } from "../src/answers.ts";
import { writeRecord } from "../src/accounts.ts";
import { type Check, type CheckContext } from "../src/checks.ts";
import { passFix } from "../src/rows/guard.ts";
import { githubRow } from "../src/awaychecks.ts";
import { KEEPER_FIX } from "../src/keeperback.ts";
import { paths } from "../src/config.ts";
import { checkReader } from "../src/ops.ts";
import { readAnswerOf } from "../src/schema.ts";
import { boxChecksBody } from "../src/controller/screens.ts";
import { FakeSys } from "./fake.ts";
import { CFG, tempRoot, testBox } from "./helpers.ts";

const me = process.getuid!();
const rows: Check[] = [
  { name: "Agent account", status: "FAIL", detail: "remote isn't taken as taskbox's agent yet", fix: "At the box, as your admin user, type taskbox update, and type remote when it asks for the agent." },
  { name: "GitHub", status: "FAIL", detail: `token ghs_${"a".repeat(36)} and tskey-auth-${"b".repeat(20)} in /Users/taskbox/actions-runner`, fix: "x" },
  { name: "Tailscale", status: "OK", detail: "signed in" },
];

describe("what each reader gets", () => {
  test("the agent account: detail and fix, with tokens and the service folder taken out", () => {
    const a = checkAnswer(rows, "agent", "/Users/taskbox");
    expect(a.checks[0]).toEqual({ name: "Agent account", status: "FAIL", detail: rows[0]!.detail, fix: rows[0]!.fix });
    expect(a.checks[1]!.detail).not.toContain("ghs_");
    expect(a.checks[1]!.detail).not.toContain("tskey-");
    expect(a.checks[1]!.detail).not.toContain("/Users/taskbox");
    // The controller reads it, and shows the fix under the row.
    const read = readAnswerOf("check", JSON.stringify(a));
    expect(read.ok).toBe(true);
    expect(boxChecksBody(a.checks as never)).toContain("      Fix: At the box, as your admin user, type taskbox update, and type remote when it asks for the agent.");
  });

  test("anyone else: names and results", () => {
    expect(checkAnswer(rows, "names").checks[0]).toEqual({ name: "Agent account", status: "FAIL" });
    expect(checkAnswer(rows, "names").checks[1]).toEqual({ name: "GitHub", status: "FAIL", asker: true });
  });

  test("root and the service: every row, none marked as the asker's", () => {
    expect(checkAnswer(rows, "all").checks.some((k) => "asker" in k)).toBe(false);
    expect(checkAnswer(rows, "agent").checks.filter((k) => "asker" in k).map((k) => k.name)).toEqual(["GitHub"]);
  });

  test("an admin at the box reads as the agent account does; a standard user reads names", async () => {
    const c = { sys: new FakeSys(), cfg: CFG, paths: paths(tempRoot(), testBox()) } as never;
    const as = (code: number) => {
      const sys = new FakeSys();
      sys.responders.unshift((cmd) => (cmd === "/usr/sbin/dseditgroup" ? { code, stdout: "", stderr: "" } : undefined));
      return { ...(c as object), sys } as never;
    };
    expect(await checkReader(c, { uid: 0, serviceUid: 7 })).toBe("all");
    expect(await checkReader(c, { uid: 7, serviceUid: 7 })).toBe("all");
    expect(await checkReader(as(0), { uid: 501, serviceUid: 7 }, { uid: 501, username: "admin" })).toBe("agent");
    expect(await checkReader(as(67), { uid: 501, serviceUid: 7 }, { uid: 501, username: "jo" })).toBe("names");
    // Another process's uid is never taken for this one's.
    expect(await checkReader(as(0), { uid: 502, serviceUid: 7 }, { uid: 501, username: "admin" })).toBe("names");
  });

  test("the reader is the agent only when accounts.json records it with the caller's uid", async () => {
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.accountsRecord), { recursive: true });
    const sys = new FakeSys();
    sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/id" && args.join(" ") === "-u remote" ? { code: 0, stdout: `${me}\n`, stderr: "" } : undefined));
    // The caller is a standard user here, not an admin (who reads as the agent does).
    sys.responders.unshift((cmd) => (cmd === "/usr/sbin/dseditgroup" ? { code: 67, stdout: "", stderr: "" } : undefined));
    const c = { sys, cfg: { ...CFG, accounts: { ...CFG.accounts, agent: "remote" } }, paths: p, rootUid: me };
    expect(await checkReader(c, { uid: me, serviceUid: me + 1 }, { uid: me, username: "jo" })).toBe("names");
    writeRecord({ chown: () => {}, rootUid: me }, p.accountsRecord, { made: { remote: { role: "placed", uid: me } } });
    expect(await checkReader(c, { uid: me, serviceUid: me + 1 })).toBe("agent");
    expect(await checkReader(c, { uid: me + 7, serviceUid: me + 1 })).toBe("names");
    expect(await checkReader(c, { uid: 0, serviceUid: me + 1 })).toBe("all");
  });
});

describe("each FAIL row's fix is its own", () => {
  const ctx = (o: { record?: boolean; box?: boolean } = {}) => {
    const p = paths(tempRoot(), testBox());
    mkdirSync(dirname(p.accountsRecord), { recursive: true });
    if (o.record) writeRecord({ chown: () => {}, rootUid: me }, p.accountsRecord, { made: { remote: { role: "placed", uid: me } } });
    if (o.box) writeFileSync(p.boxSettings, JSON.stringify({ runnerApp: { appId: 1, app: "a" } }), { mode: 0o644 });
    const sys = new FakeSys();
    sys.responders.unshift((cmd, args) => (cmd === "/usr/bin/id" && args.join(" ") === "-u remote" ? { code: 0, stdout: `${me}\n`, stderr: "" } : undefined));
    return { sys, cfg: { ...CFG, accounts: { ...CFG.accounts, agent: "remote" } }, paths: p, uid: me + 3, serviceUid: me + 1, rootUid: me } as unknown as CheckContext;
  };

  test("Guard passes: the requests pass with the agent not taken names the agent; any other pass names its log", async () => {
    expect(await passFix(ctx(), "the requests pass failed 3 times: the agent spool is closed")).toBe("At the box, as your admin user, type taskbox update, and type remote if it asks for the agent.");
    expect(await passFix(ctx({ record: true }), "the requests pass failed: late")).toContain('--grep "requests pass"');
    expect(await passFix(ctx(), "the keeping pass failed: x")).toContain("--grep keeping");
  });

  test("GitHub and Settings: a key keeper that is gone is said, with the keeper's fix", async () => {
    const c = ctx({ box: true });
    const gh = await githubRow(c);
    expect(gh).toEqual({ status: "FAIL", detail: "the GitHub key keeper's daemon is gone, so the box's GitHub calls fail as network", fix: KEEPER_FIX });
  });
});
