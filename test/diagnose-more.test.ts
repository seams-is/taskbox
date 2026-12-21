// Diagnosing, part two, end to end over the real socket and HTTP: taskbox report, restart, log --since and
// --follow, and check MAC read fresh; each here and from a paired Mac, and each saying plainly when that Mac's
// version can't do it.
import { describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LOG_MAX, readLog, REPORTS_KEPT, saveReport } from "../src/shell/diagnose.ts";
import { scrub } from "../src/shell/secrets.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { cli, e2e, twoMacs, until } from "./e2e-kit.ts";
import { tmp } from "./tmpclean.ts";

const GH = `ghs_${"A1b2".repeat(9)}`;
const write = (path: string, text: string) => (mkdirSync(dirname(path), { recursive: true }), appendFileSync(path, text));
const at = (t: number, text: string) => `${new Date(t).toISOString()} ${text}\n`;
const older = (peer: string, what: string) => new RegExp(`^${peer} runs taskbox .*, which can't ${what}\\. Update it: taskbox update, on ${peer}`);

describe("taskbox report", () => {
  e2e("for a paired Mac: one file here with its about, check, VMs, log and the versions; no token; audited there", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    write(box.agent.d.paths.log, `box's own line\ngithub said ${GH}\n`);
    expect(await cli(fm, here, ["report", "box"])).toBe(0);
    const path = /^Saved box's report: (.+)$/.exec(here.out[0]!)![1]!;
    expect(dirname(path)).toBe(join(dirname(here.agent.d.paths.log), "reports"));
    expect(here.out[1]).toMatch(/cut out of it, and it went nowhere/);
    const text = readFileSync(path, "utf8");
    for (const s of ["taskbox report for box, made on mac-a", "== versions", `mac-a (made here): taskbox ${here.agent.d.version}, asked by the CLI`, `box: taskbox ${box.agent.d.version}, read `, "== taskbox about box", `box: taskbox ${box.agent.d.version}, installed`, "== taskbox check box", "box: every check passes.", "== taskbox vm list box", "No taskbox VMs on box.", "== taskbox log box", "box's own line"])
      expect(text).toContain(s);
    expect(text).not.toContain(GH);
    expect(box.logs).toContain("mac-a read about this Mac");
    expect(box.logs).toContain("mac-a listed this Mac's VMs");

    // --json: the same text, and where it is.
    here.out.length = 0;
    expect(await cli(fm, here, ["report", "--json"])).toBe(0);
    const j = JSON.parse(here.out.at(-1)!);
    expect(readFileSync(j.path, "utf8")).toBe(`${j.text}\n`);
    expect(j.text).toStartWith("taskbox report for mac-a, made on mac-a");
  }, 30_000);

  e2e("a part that can't be read says why, and the rest is still there", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    here.agent.peers.ops.set(box.agent.model.self.id, ["vm-list"]);
    expect(await cli(fm, here, ["report", "box"])).toBe(0);
    const text = readFileSync(/^Saved box's report: (.+)$/.exec(here.out[0]!)![1]!, "utf8");
    expect(text).toMatch(/== taskbox about box\ncouldn't read it: box runs taskbox .*, which can't answer taskbox about\./);
    expect(text).toContain("== taskbox log box (its last lines)\n(empty)"); // a log's last lines come from any version
    expect(text).toContain("No taskbox VMs on box.");

    box.stop();
    here.out.length = 0;
    expect(await cli(fm, here, ["report", "box"])).toBe(0);
    const gone = readFileSync(/^Saved box's report: (.+)$/.exec(here.out[0]!)![1]!, "utf8");
    expect(gone).toMatch(/== taskbox check box\ncouldn't read it: taskbox couldn't read box just now\. box is on the network, but taskbox there didn't answer/);
  }, 30_000);

  test(`only the newest ${REPORTS_KEPT} reports are kept`, () => {
    const dir = tmp("tb-reports-");
    try {
      for (let i = 0; i < REPORTS_KEPT + 3; i++) saveReport(dir, "box", Date.UTC(2026, 11, 8, 10, 0, i), `report ${i}`);
      const kept = readdirSync(dir).sort();
      expect(kept.length).toBe(REPORTS_KEPT);
      expect(kept[0]).toBe("taskbox-report-box-20261208-100003.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("taskbox restart", () => {
  e2e("with no work running it restarts at once, here or from a paired Mac, and says so there", async (fm) => {
    const { here, box } = await twoMacs(fm);
    expect(await cli(fm, here, ["restart", "box"])).toBe(0);
    expect(here.out.at(-1)).toBe("box: restarting taskbox now.");
    await until(fm, "box to restart", () => box.restarts.length === 1);
    expect(box.agent.notices.map((n) => n.text)).toContain("mac-a restarted taskbox");
    expect(await cli(fm, here, ["restart"])).toBe(0);
    await until(fm, "this Mac to restart", () => here.restarts.length === 1);
  }, 30_000);

  e2e("with work running it waits for it to end, unless --now", async (fm) => {
    const { here, box } = await twoMacs(fm);
    fm.commands.set("long", (_a, c) => c.line(STARTED));
    expect(await cli(fm, here, ["run", "--kind", "host", "--id", "held", "--on", "box", "--detach", "--", "long"])).toBe(0);
    await until(fm, "the job to run", () => box.agent.model.items.held?.state === "running");
    here.out.length = 0;
    expect(await cli(fm, here, ["restart", "box"])).toBe(0);
    expect(here.out.at(-1)).toBe("box: taskbox restarts once job held ends. taskbox restart --now restarts it at once and ends it.");
    await fm.advance(30_000);
    expect(box.restarts).toEqual([]);
    expect(await cli(fm, here, ["job", "cancel", "held", "box"])).toBe(0);
    await until(fm, "box to restart once the job ended", () => box.restarts.length === 1);

    fm.commands.set("long2", (_a, c) => c.line(STARTED));
    expect(await cli(fm, box, ["run", "--kind", "host", "--id", "held2", "--detach", "--", "long2"])).toBe(0);
    await until(fm, "the second job to run", () => box.agent.model.items.held2?.state === "running");
    here.out.length = 0;
    expect(await cli(fm, here, ["restart", "box", "--now"])).toBe(0);
    expect(here.out.at(-1)).toBe("box: restarting taskbox now; job held2 ends as interrupted.");
    await until(fm, "box to restart at once", () => box.restarts.length === 2);
  }, 30_000);

  e2e("a Mac that can't restart itself, or whose version can't, says so", async (fm) => {
    const { here, box } = await twoMacs(fm);
    (box.agent.d as { restart?: () => void }).restart = undefined;
    expect(await cli(fm, here, ["restart", "box"])).toBe(1);
    expect(here.out.at(-1)).toBe("taskbox on box was started by hand, so it can't restart itself: quit it there, then open Taskbox to start it again");
    here.agent.peers.ops.set(box.agent.model.self.id, ["about"]);
    expect(await cli(fm, here, ["restart", "box"])).toBe(1);
    expect(here.out.at(-1)).toMatch(older("box", "restart taskbox from another Mac"));
  }, 30_000);
});

describe("taskbox log --since and --follow", () => {
  e2e("--since keeps the lines in the window, a line without a time with the one before; here and from a paired Mac", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    const t = fm.now();
    for (const m of [here, box]) write(m.agent.d.paths.log, at(t - 2 * 3_600_000, "two hours ago") + at(t - 1_800_000, "half an hour ago") + "  its second line\n" + at(t - 60_000, "a minute ago"));
    expect(await cli(fm, here, ["log", "box", "--since", "1h"])).toBe(0);
    expect(here.out.join("\n").split("\n").map((l) => l.replace(/^\S+Z /, ""))).toEqual(["half an hour ago", "  its second line", "a minute ago"]);
    expect(box.logs).toContain("mac-a read this Mac's log");
    box.out.length = 0;
    expect(await cli(fm, box, ["log", "--since", "5m"])).toBe(0);
    expect(box.out.join("\n")).toEndWith("a minute ago");
    expect(box.out.join("\n")).not.toContain("half an hour");
    here.out.length = 0;
    expect(await cli(fm, here, ["log", "box", "--since", "10s"])).toBe(0);
    expect(here.out).toEqual(["Nothing in taskbox's log on box in the last 10s."]);
    expect(await cli(fm, here, ["log", "--since", "yesterday"])).toBe(1);
    expect(here.out.at(-1)).toBe("--since yesterday isn't a time: use 90s, 30m or 2h");
  }, 30_000);

  e2e("--follow prints each new line from a paired Mac as it comes, logged there once, until it stops answering", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    write(box.agent.d.paths.log, "before\n");
    let code: number | undefined;
    const p = here.cli(["log", "box", "--follow"]).then((c) => void (code = c));
    await until(fm, "the first lines", () => here.out.includes("before"), 3_000);
    write(box.agent.d.paths.log, `after\ngithub said ${GH}\n`);
    await until(fm, "the new lines", () => here.out.some((l) => l.includes("github said")), 3_000);
    expect(here.out.join("\n")).toContain("after");
    expect(here.out.join("\n")).not.toContain(GH);
    expect(box.logs.filter((l) => l === "mac-a read this Mac's log").length).toBe(1);
    box.stop();
    await until(fm, "the follow to end", () => code !== undefined, 3_000);
    await p;
    expect(code).toBe(1);
    expect(here.out.at(-1)).toMatch(/^box is on the network, but taskbox there didn't answer: .*open Taskbox there, then try again$/);
  }, 30_000);

  // The race the test above meets only by chance under load: that Mac quits while a read is open, before it
  // answers or after. Its network answered (the connection was reset), so it says so, never "couldn't be reached".
  for (const when of ["before", "after"] as const)
    e2e(`--follow ends the same when that Mac quits with a read open, ${when} it answers`, async (fm) => {
      const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
      write(box.agent.d.paths.log, "before\n");
      let code: number | undefined;
      const p = here.cli(["log", "box", "--follow"]).then((c) => void (code = c));
      await until(fm, "the first lines", () => here.out.includes("before"), 3_000);
      // The read held on its way, before that Mac answers it or after: here's own transport, whichever agent runs.
      const t = here.agent.d.transport;
      const post = t.post.bind(t);
      let open = false;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      spyOn(t, "post").mockImplementation(async (...a: Parameters<typeof post>) => {
        if ((JSON.parse(a[1].m) as { kind: string }).kind !== "read-log") return post(...a);
        open = true;
        if (when === "before") await held;
        const r = await post(...a);
        if (when === "after") await held;
        return r;
      });
      await until(fm, "a read to be open", () => open, 3_000);
      box.stop();
      release();
      await until(fm, "the follow to end", () => code !== undefined, 3_000);
      await p;
      expect(code).toBe(1);
      expect(here.out.at(-1)).toMatch(/^box is on the network, but taskbox there didn't answer: /);
    }, 30_000);

  e2e("a Mac whose version reads only its last lines says so", async (fm) => {
    const { here, box } = await twoMacs(fm, "vm,host,diagnostics");
    here.agent.peers.ops.set(box.agent.model.self.id, ["about"]);
    expect(await cli(fm, here, ["log", "box", "--since", "1h"])).toBe(1);
    expect(here.out.at(-1)).toMatch(older("box", "read its log by time or follow it"));
    expect(await cli(fm, here, ["log", "box"])).toBe(0); // its last lines still come
  }, 30_000);

  test("readLog: whole lines only, at most 64 KB, and a follow starts again when the log is replaced", () => {
    const dir = tmp("tb-log-");
    const f = join(dir, "agent.log");
    try {
      const t = Date.UTC(2026, 11, 8, 12);
      for (let i = 0; i < 2000; i++) appendFileSync(f, at(t + i * 1000, `${i} ${"x".repeat(60)}`));
      const r = readLog(f, { since: t });
      expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(LOG_MAX);
      expect(r.cut).toBe(true);
      expect(r.text.split("\n").at(-1)).toContain(" 1999 ");
      appendFileSync(f, "a part line with no end");
      const next = readLog(f, { offset: r.end });
      expect(next).toEqual({ text: "", end: r.end });
      writeFileSync(f, "new\n");
      expect(readLog(f, { offset: r.end })).toEqual({ text: "new\n", end: 4 });
      expect(readLog(join(dir, "none"), { lines: 100 })).toEqual({ text: "", end: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a read that begins inside a private key still holds none of it", () => {
    const tail = "MIIEowIBAAKCAQEA0zv1example\nabcdefABCDEF0123+/=\n-----END RSA PRIVATE KEY-----\n2026-12-08T12:00:00.000Z next line";
    const t = scrub(tail);
    expect(t).not.toContain("MIIEow");
    expect(t).not.toContain("abcdefABCDEF");
    expect(t).toContain("next line");
    expect(scrub("2026-12-08T12:00:00.000Z a line\n-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE")).toBe("2026-12-08T12:00:00.000Z a line\n[private key removed]");
  });
});

describe("taskbox check MAC", () => {
  e2e("asks that Mac now rather than showing the last read, and says when it doesn't answer", async (fm) => {
    const { here, box } = await twoMacs(fm);
    // Read now: a status read goes to that Mac while the command waits.
    const t = here.agent.d.transport;
    const post = t.post.bind(t);
    const kinds: string[] = [];
    spyOn(t, "post").mockImplementation(async (...a: Parameters<typeof post>) => (kinds.push((JSON.parse(a[1].m) as { kind: string }).kind), post(...a)));
    expect(await cli(fm, here, ["check", "box"])).toBe(0);
    expect(kinds).toContain("status");
    expect(here.out.at(-1)).toBe("box: every check passes.");
    box.stop();
    expect(await cli(fm, here, ["check", "box"])).toBe(1);
    expect(here.out.at(-1)).toBe("taskbox couldn't read box just now. box is on the network, but taskbox there didn't answer: its account may not be logged in, or Taskbox was quit there. Log in on box (Screen Sharing works) or open Taskbox there, then try again");
    expect(existsSync(box.agent.d.paths.state)).toBe(true);
  }, 30_000);
});
