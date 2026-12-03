// The box's update env on a temp root with the real tar: stage, install, swap, prune.
import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { hashTree, treeProblem } from "../src/checks.ts";
import { settler } from "../src/guard.ts";
import { judge, type BeatName } from "../src/update/prove.ts";
import { rootStateOf } from "../src/core/paths.ts";
import { tidyRetired } from "../src/retired.ts";
import { TART_KIT } from "../src/tart.ts";
import { paths } from "../src/config.ts";
import { gitTreeSha } from "../src/hop.ts";
import { prune } from "../src/layout.ts";
import { type Statement, statementText } from "../src/release.ts";
import { REVOKES, revokeListText } from "../src/release/revokes.ts";
import type { SignerState } from "../src/release/signers.ts";
import { changeControl, readControl } from "../src/availability.ts";
import { begin, writeOp } from "../src/core/ops.ts";
import { opType } from "../src/optypes/index.ts";
import { beforeFile } from "../src/update/before.ts";
import { boxEnv, readSigners, runningOf, updateFiles } from "../src/update/box.ts";
import { runUpdateChild } from "../src/update/child.ts";
import { readInstallRecord, writeInstallRecord } from "../src/update/records.ts";
import type { Downloaded } from "../src/update/run.ts";
import { FakeSys } from "./fake.ts";
import { CFG, tempRoot, testBox } from "./helpers.ts";
import { sha, statementFor } from "./release-fixture.ts";
import { keyPair } from "./sshsig.ts";

const me = process.getuid!();
const realTar = (cmd: string, args: string[]) => {
  if (cmd !== "/usr/bin/tar") return undefined;
  const r = Bun.spawnSync([cmd, ...args], { env: { PATH: "/usr/bin:/bin" } });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};
const realChmod = (cmd: string, args: string[]) => {
  if (cmd !== "/bin/chmod" && !(cmd === "/bin/ls" && args[0] === "-led")) return undefined;
  const r = Bun.spawnSync([cmd, ...args], { env: { PATH: "/usr/bin:/bin" } });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};
const quiet = (cmd: string) => (["/usr/sbin/chown", "/bin/launchctl"].includes(cmd) ? { code: 0, stdout: "", stderr: "" } : cmd === "/usr/bin/id" ? { code: 1, stdout: "", stderr: "no such user" } : undefined);

// The running install carries Softnet as install.ts and the guard's settle leave it: setuid, in a folder
// closed to all but the service by an ACL entry. The service is this user, and chmod is the real one.
function box() {
  const root = tempRoot();
  const p = { ...paths(root, testBox()), service: userInfo().username };
  const s = rootStateOf(p);
  mkdirSync(s.dir, { recursive: true, mode: 0o755 });
  chmodSync(s.dir, 0o755);
  mkdirSync(join(root, "Library/LaunchDaemons"), { recursive: true, mode: 0o755 });
  chmodSync(join(root, "Library/LaunchDaemons"), 0o755);
  // The running install: 3.0.0, with bin/ and a tool beside its app.
  const key = keyPair();
  rmSync(p.opt, { recursive: true, force: true });
  const cur = join(root, "opt", "taskbox-3.0.0-aaaaaa");
  mkdirSync(join(cur, "app/signers"), { recursive: true });
  mkdirSync(join(cur, "bin"));
  mkdirSync(join(cur, "tools/tart"), { recursive: true });
  writeFileSync(join(cur, "tools/tart/tart"), "tart");
  symlinkSync("../app/src/cli.ts", join(cur, "bin/taskbox"));
  writeFileSync(join(cur, "app/signers/allowed_signers"), key.line);
  writeFileSync(join(cur, "app/taskbox.json"), JSON.stringify(CFG));
  writeFileSync(join(cur, "installed.json"), JSON.stringify({ commit: "c".repeat(40), tag: "v3.0.0", pr: 1, title: "taskbox 3.0.0", mergedAt: "2026-11-01T00:00:00Z", files: {} }));
  mkdirSync(join(cur, "softnet"));
  writeFileSync(join(cur, "softnet/softnet"), "softnet");
  for (const args of [["4755", join(cur, "softnet/softnet")], ["700", join(cur, "softnet")], ["+a", `user:${p.service} allow list,search`, join(cur, "softnet")]]) expect(realChmod("/bin/chmod", args)!.code).toBe(0);
  symlinkSync("taskbox-3.0.0-aaaaaa", p.opt);
  const sys = new FakeSys();
  sys.responders.push(realTar, realChmod, quiet);
  const env = boxEnv({ sys, p, cfg: CFG, state: s, op: "op_01JD8Q4ZZZZZZZZZZZZZZZZZZZ", type: "update", actor: "an admin", rootUid: me, chown: () => {}, report: () => {}, log: () => {} });
  return { root, p, s, sys, env, cur, key };
}

// A release tree for 3.0.1 under one top folder, pinning `pin`, its tarball by the real tar.
function release(root: string, pin: string, extra: Record<string, string> = {}, list: string | null = revokeListText([])) {
  const dir = join(root, "rel");
  const top = join(dir, "taskbox");
  mkdirSync(join(top, "src"), { recursive: true });
  mkdirSync(join(top, "signers"), { recursive: true });
  writeFileSync(join(top, "src/cli.ts"), "#!/usr/bin/env bun\n");
  chmodSync(join(top, "src/cli.ts"), 0o755);
  writeFileSync(join(top, "signers/allowed_signers"), pin);
  for (const [k, v] of Object.entries(extra)) writeFileSync(join(top, k), v);
  const tgz = join(dir, "taskbox-v3.0.1.tar.gz");
  Bun.spawnSync(["/usr/bin/tar", "-czf", tgz, "-C", dir, "taskbox"], { env: { PATH: "/usr/bin:/bin" } });
  const st = statementFor("3.0.1", { tree: gitTreeSha(top), sha256: sha(readFileSync(tgz)), assets: { [REVOKES]: sha(revokeListText([])) } });
  const d: Downloaded = { statement: new TextEncoder().encode(statementText(st)), signature: new TextEncoder().encode("sig"), tarball: tgz, tarballSha256: st.sha256, assets: {}, ...(list === null ? {} : { revokes: new TextEncoder().encode(list) }) };
  return { st, d };
}

describe("the box's update env", () => {
  test("paused: says why no job VM starts, from control.json, so the proof waives the selftest and the test job", () => {
    const b = box();
    const put = (v: Record<string, unknown>) => writeFileSync(b.s.control, `${JSON.stringify({ v: 1, gen: 3, since: 1, actor: "ci", ...v })}\n`, { mode: 0o644 });
    expect(b.env.paused!()).toBeUndefined();
    put({ availability: "active" });
    expect(b.env.paused!()).toBeUndefined();
    put({ availability: "paused", reason: "rendering" });
    expect(b.env.paused!()).toBe("the box is paused");
    put({ availability: "drained", reason: "update op_01JD8Q4ZZZZZZZZZZZZZZZZZZZ" });
    expect(b.env.paused!()).toBe("the box is drained for this update");
    put({ availability: "stopped" });
    expect(b.env.paused!()).toBe("the box is stopped");
  });

  test("the running install reads from its link and its record, or v2's tag", () => {
    const b = box();
    expect(runningOf(b.p, me)).toMatchObject({ version: "3.0.0", dir: b.cur });
  });

  test("stage: the tree must be the statement's, and pin the box's keys", async () => {
    const b = box();
    const r = release(b.root, b.key.line);
    expect(await b.env.stage(r.d, r.st)).toMatchObject({ dir: expect.stringContaining("app") });
    const c = box();
    const other = release(c.root, b.key.line);
    expect(await c.env.stage(other.d, { ...other.st, tree: "f".repeat(40) })).toEqual({ why: "the unpacked tree isn't the one its statement names" });
    const e = box();
    const k = release(e.root, keyPair().line);
    expect(await e.env.stage(k.d, k.st)).toEqual({ why: "it pins other release keys and carries no signed transition" });
  });

  test("stage: a release whose revoke list can't be read, or isn't its statement's, isn't installed, and the reason is kept for status", async () => {
    for (const [list, why] of [
      [null, "3.0.1's revoke list can't be read"],
      [revokeListText(["9".repeat(64)]), "3.0.1's revoke list isn't the one its statement names"],
    ] as const) {
      const b = box();
      const r = release(b.root, b.key.line, {}, list);
      expect(await b.env.stage(r.d, r.st)).toEqual({ why });
      expect((JSON.parse(readFileSync(updateFiles(rootStateOf(b.p)).signers, "utf8")) as SignerState).revokeProblem).toBe(why);
    }
  });

  test("install: the tree as app beside the running install's tools and bin links, with both records; the swap moves both links", async () => {
    const b = box();
    const r = release(b.root, b.key.line);
    const st = await b.env.stage(r.d, r.st);
    if ("why" in st) throw new Error(st.why);
    const dir = await b.env.install(st, r.st, r.d);
    expect(dir).toMatch(/taskbox-3\.0\.1-[A-Za-z0-9]{6}$/);
    expect(readFileSync(join(dir, "tools/tart/tart"), "utf8")).toBe("tart");
    expect(readlinkSync(join(dir, "bin/taskbox"))).toBe("../app/src/cli.ts");
    expect(lstatSync(join(dir, "app/src/cli.ts")).mode & 0o111).not.toBe(0);
    expect(readInstallRecord(dir, me)).toMatchObject({ kind: "ok", value: { version: "3.0.1", from: "3.0.0", ended: "installing" } });
    expect(JSON.parse(readFileSync(join(dir, "installed.json"), "utf8"))).toMatchObject({ tag: "v3.0.1", format: 2 });
    await b.env.swap(dir);
    expect(readlinkSync(b.p.opt)).toBe(dir.split("/").pop()!);
    expect(readlinkSync(b.p.prev)).toBe("taskbox-3.0.0-aaaaaa");
    // The guard's reload goes through launchd's one-shot.
    expect(b.sys.calls.some((c) => c.cmd === "/bin/launchctl" && c.args[0] === "bootstrap" && c.args[2]!.endsWith("local.taskbox.guard-update-reload.plist"))).toBe(true);
  });

  // taskbox-1, 3.0.0-rc.5 to rc.7: the proof failed on check's Installed files match row. The copy of the running
  // install's entries kept neither Softnet's setuid bit nor its folder's ACL entry, so the service, which runs check,
  // could no longer enter softnet/ and saw it as a closed folder, where root had recorded softnet/softnet.
  test("install: the service sees the files root recorded, after everything the new release does at its first start", async () => {
    const b = box();
    const r = release(b.root, b.key.line);
    const st = await b.env.stage(r.d, r.st);
    if ("why" in st) throw new Error(st.why);
    const dir = await b.env.install(st, r.st, r.d);
    await b.env.swap(dir);
    // The new release's first start: the guard's settle of Softnet, and the retired tidy of the keeping pass and the migrate tidy.
    expect(await TART_KIT.settle(dir, b.p.service, async (cmd, args) => (cmd === "/bin/ls" ? Bun.spawnSync([cmd, ...args]).stdout.toString() : void expect(realChmod(cmd, args)!.code).toBe(0)))).toBe(false);
    await tidyRetired({ sys: b.sys, paths: b.p, rootUid: me });
    const folder = join(dir, "softnet");
    // In life softnet/ is root's, mode 700, and the service enters it by its ACL entry alone. Here this user owns it,
    // so its owner bits are taken away to stand for root's, and the check reads it as the service does.
    const files = (JSON.parse(readFileSync(join(dir, "installed.json"), "utf8")) as { files: Record<string, string> }).files;
    expect(files["softnet/softnet"]).toBeDefined();
    chmodSync(folder, 0o000);
    try {
      expect(treeProblem(dir, files, me)).toBeUndefined();
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(Bun.spawnSync(["/bin/ls", "-led", folder]).stdout.toString()).toContain(`user:${b.p.service} allow list,search`);
    expect(statSync(join(folder, "softnet")).mode & 0o7777).toBe(0o4755);
  });

  // taskbox-1 takes rc.8 through rc.5's updater, which is released and can't change. Its install, as v3.0.0-rc.5's
  // src/update/box.ts has it: copy the running install's other entries, put the stage in as app/, own it as root, record.
  async function rc5Install(b: ReturnType<typeof box>, stage: string, s: Statement): Promise<string> {
    const version = s.version;
    const cur = join(b.root, "opt", "taskbox-3.0.0-aaaaaa");
    const dir = mkdtempSync(join(b.root, "opt", `taskbox-${version}-`));
    for (const name of readdirSync(cur)) {
      if (["app", "installed.json", "install.json"].includes(name)) continue;
      cpSync(join(cur, name), join(dir, name), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    }
    renameSync(stage, join(dir, "app"));
    expect(realChmod("/bin/chmod", ["-R", "go-w", dir])!.code).toBe(0);
    expect(realChmod("/bin/chmod", ["755", dir])!.code).toBe(0);
    writeInstallRecord(dir, { v: 1, version, statement: statementText(s), signature: "s", sha256: s.sha256, settingsCommit: null, at: 1, by: "update", from: "3.0.0", ended: "installing" }, { rootUid: me });
    writeFileSync(join(dir, "installed.json"), JSON.stringify({ commit: "d".repeat(40), tag: `v${version}`, pr: 3, title: `taskbox ${version}`, mergedAt: "2026-12-01T00:00:00Z", files: hashTree(dir), format: 2 }));
    return dir;
  }

  test("rc.5's updater installs rc.8, rc.8's guard starts, and the files check and the proof pass", async () => {
    const b = box();
    const r = release(b.root, b.key.line);
    const st = await b.env.stage(r.d, r.st);
    if ("why" in st) throw new Error(st.why);
    const dir = await rc5Install(b, st.dir, r.st);
    await b.env.swap(dir);
    const folder = join(dir, "softnet");
    const files = (JSON.parse(readFileSync(join(dir, "installed.json"), "utf8")) as { files: Record<string, string> }).files;
    // As the service sees it: root's folder, entered by its ACL entry alone (this user's owner bits taken away).
    const asService = () => {
      chmodSync(folder, 0o000);
      try {
        return treeProblem(dir, files, me);
      } finally {
        chmodSync(folder, 0o700);
      }
    };
    expect(asService()).toBe("changed since install: softnet/softnet, softnet/");
    // rc.8's first start: the guard's settle, then the keeping pass's retired tidy.
    const said: string[] = [];
    await settler(b.sys, b.p, { write: (l: string) => void said.push(l) })();
    await tidyRetired({ sys: b.sys, paths: b.p, rootUid: me });
    expect(said).toEqual([`put back Softnet's setuid bit and closed its folder to all but root and ${b.p.service}: the update that laid out this install had dropped them`]);
    expect(statSync(join(folder, "softnet")).mode & 0o7777).toBe(0o4755);
    expect(asService()).toBeUndefined();
    // The proof: the row that passed before passes now. Until the guard has settled, it waits rather than fails.
    const at = { swappedAt: 0, need: ["guard", "keeper", "loop"] as BeatName[], before: { "Installed files match": "OK" }, proveMs: 0, testJob: false };
    const beats = { guard: true, keeper: true, loop: true };
    expect(judge({ ...at, now: 60_000, s: { beats, rows: { "Installed files match": "FAIL" }, selftest: "none" } })).toMatchObject({ kind: "wait" });
    expect(judge({ ...at, now: 60_000, s: { beats: { guard: true, loop: true }, selftest: "none" } })).toMatchObject({ kind: "wait" });
    expect(judge({ ...at, now: 120_000, s: { beats, rows: { "Installed files match": asService() ? "FAIL" : "OK" }, selftest: "none" } })).toMatchObject({ kind: "pass" });
  });

  // taskbox-1 was left drained after its rc.7 update rolled back: the child that proved and went back was started
  // again after the swap, and how the box was before lived only in the first child's memory.
  describe("a failed update puts the box back as it was", () => {
    const OP = "op_01JD8Q4ZZZZZZZZZZZZZZZZZZZ";
    const ctl = (b: ReturnType<typeof box>) => ({ sys: b.sys, state: b.s, rootUid: me, events: { write: () => ({}) } as never, log: () => {} });
    const control = (b: ReturnType<typeof box>) => {
      const r = readControl(b.s.control, me);
      return r.kind === "ok" ? { availability: r.value.availability, reason: r.value.reason, actor: r.value.actor } : r.kind;
    };
    // The update drains the box, and the guard reports it empty.
    async function drained(b: ReturnType<typeof box>) {
      expect(await b.env.drain({ force: false })).toBeUndefined();
      const r = readControl(b.s.control, me);
      if (r.kind !== "ok") throw new Error("no control");
      await changeControl(ctl(b), { kind: "empty", gen: r.value.gen });
      expect(control(b)).toMatchObject({ availability: "drained", actor: `update ${OP}` });
    }
    const again = (b: ReturnType<typeof box>) => boxEnv({ sys: b.sys, p: b.p, cfg: CFG, state: b.s, op: OP, type: "update", actor: "an admin", rootUid: me, chown: () => {}, report: () => {}, log: () => {} });

    test("active before: the child started again after the swap resumes it", async () => {
      const b = box();
      await drained(b);
      await again(b).resume();
      expect(control(b)).toMatchObject({ availability: "active" });
      expect(existsSync(beforeFile(b.s))).toBe(false);
    });

    test("paused before: it is paused again, with its own reason", async () => {
      const b = box();
      await changeControl(ctl(b), { kind: "pause", actor: "an admin", reason: "rendering" });
      await drained(b);
      expect(again(b).paused!()).toBe("the box is paused");
      await again(b).resume();
      expect(control(b)).toMatchObject({ availability: "paused", reason: "rendering" });
    });

    test("drained before, or changed by someone else since: it is left as it is", async () => {
      const b = box();
      await changeControl(ctl(b), { kind: "drain", actor: "an admin", reason: "maintenance" });
      await changeControl(ctl(b), { kind: "empty", gen: (readControl(b.s.control, me) as { value: { gen: number } }).value.gen });
      expect(await b.env.drain({ force: false })).toBeUndefined();
      await again(b).resume();
      expect(control(b)).toMatchObject({ availability: "drained", reason: "maintenance" });
      const c = box();
      await drained(c);
      await changeControl(ctl(c), { kind: "resume", actor: `update ${OP}` });
      await changeControl(ctl(c), { kind: "pause", actor: "the controller" });
      await again(c).resume();
      expect(control(c)).toMatchObject({ availability: "paused", actor: "the controller" });
    });

    test("drained by a release that kept no record: it stays drained and says so", async () => {
      const b = box();
      await drained(b);
      rmSync(beforeFile(b.s));
      const said: string[] = [];
      await boxEnv({ sys: b.sys, p: b.p, cfg: CFG, state: b.s, op: OP, type: "update", actor: "an admin", rootUid: me, chown: () => {}, report: () => {}, log: (l) => said.push(l) }).resume();
      expect(control(b)).toMatchObject({ availability: "drained" });
      expect(said).toEqual([`the box stays drained: update ${OP} began under a release that kept no record of whether the box was paused before. taskbox resume at the box takes jobs again`]);
    });

    test("a child that stops on an error before its swap puts the box back", async () => {
      const b = box();
      // A kept install to go back to, so the rollback op drains, then stops at its swap.
      const kept = join(b.root, "opt", "taskbox-2.9.0-cccccc");
      mkdirSync(kept);
      writeInstallRecord(kept, { v: 1, version: "2.9.0", statement: statementText(statementFor("2.9.0")), signature: "s", sha256: statementFor("2.9.0").sha256, settingsCommit: null, at: 1, by: "x", from: null, ended: "installed" }, { rootUid: me });
      const ops = { dir: b.s.ops, owner: me };
      const started = begin([], opType("rollback"), { subject: "box", params: {}, actor: "an admin" }, b.sys.now());
      if (started.kind !== "start") throw new Error("no op");
      writeOp(ops, started.op);
      const id = started.op.id;
      b.sys.sleep = async () => {
        const r = readControl(b.s.control, me);
        if (r.kind === "ok" && r.value.availability === "draining") await changeControl(ctl(b), { kind: "empty", gen: r.value.gen });
      };
      const ends: unknown[] = [];
      const atSwap: unknown[] = [];
      const code = await runUpdateChild({
        sys: b.sys,
        root: b.root,
        op: id,
        rootUid: me,
        chown: () => {},
        out: () => {},
        send: (r) => {
          if (r.phase === "swap") {
            atSwap.push(control(b));
            throw new Error("the report pipe closed");
          }
          if (r.end) ends.push(r.end);
        },
      });
      expect(code).toBe(1);
      expect(atSwap).toEqual([expect.objectContaining({ availability: "drained", actor: `rollback ${id}` })]);
      expect(ends).toEqual([{ state: "failed", why: expect.stringContaining("the report pipe closed") }]);
      expect(control(b)).toMatchObject({ availability: "active" });
    });
  });

  test("the pin starts as the running release's signers file", () => {
    const b = box();
    expect(readSigners(updateFiles(b.s).signers, b.key.line, me)).toEqual({ v: 1, pinned: b.key.line });
  });

  test("prune keeps the newest three installs, with the one in use and the kept one", () => {
    const b = box();
    for (const v of ["2.9.0", "3.0.1", "3.0.2", "3.0.3"]) {
      const dir = join(b.root, "opt", `taskbox-${v}-bbbbbb`);
      mkdirSync(dir);
      writeInstallRecord(dir, { v: 1, version: v, statement: statementText(statementFor(v)), signature: "s", sha256: statementFor(v).sha256, settingsCommit: null, at: 1, by: "x", from: null, ended: "installed" }, { rootUid: me });
    }
    symlinkSync("taskbox-3.0.1-bbbbbb", b.p.prev);
    const gone = prune(b.p, 3, me).sort();
    expect(gone).toEqual(["taskbox-2.9.0-bbbbbb", "taskbox-3.0.2-bbbbbb"]);
    expect(existsSync(join(b.root, "opt", "taskbox-3.0.3-bbbbbb"))).toBe(true);
  });
});
