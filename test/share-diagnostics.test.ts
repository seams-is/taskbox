// Share health and logs (telemetry.md §6), end to end over the real socket and HTTP: off by default, a paired
// Mac reads neither this Mac's own log nor about's telemetry, and says in one line where to turn it on; the logs of
// its own jobs, about's other parts and vm list stay as they were. Turned on here (with the person's yes), the next
// request is answered; turned off, the next one isn't, a follow included. Each answered read is logged here.
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ask } from "../src/shell/socket.ts";
import { offersOf } from "../src/shell/main.ts";
import { offersId } from "../src/shell/person.ts";
import { STARTED } from "../src/shell/work/launch.ts";
import { cli, e2e, twoMacs, until } from "./e2e-kit.ts";

const NOT_SHARED = "box doesn't share its health and logs: on box, turn on Share health and logs in Taskbox's Settings";
const write = (path: string, text: string) => (mkdirSync(dirname(path), { recursive: true }), appendFileSync(path, text));

describe("Share health and logs", () => {
  test("the CLI's offer list takes diagnostics, and a person's yes names it", () => {
    expect(offersOf("vm,diagnostics")).toEqual({ vm: true, host: false, github: false, noSecrets: false, diagnostics: true });
    // A yes to the other settings is no yes to sharing too.
    expect(offersId({ vm: true, host: false, github: false, noSecrets: false, diagnostics: true })).toBe("vm+diagnostics");
    expect(offersId({ vm: true, host: false, github: false, noSecrets: false })).toBe("vm");
  });

  e2e("off by default: the log and about's health are refused with one line, the rest is as before; nothing logged for the log", async (fm) => {
    const { here, box } = await twoMacs(fm);
    write(box.agent.d.paths.log, "2026-12-12T08:00:00.000Z box's own line\n");
    for (const argv of [["log", "box"], ["log", "box", "--since", "1h"], ["log", "box", "--follow"]]) {
      here.out.length = 0;
      expect(await cli(fm, here, argv)).toBe(1);
      expect(here.out).toEqual([NOT_SHARED]);
    }
    here.out.length = 0;
    expect(await cli(fm, here, ["log", "box", "--json"])).toBe(1);
    expect(JSON.parse(here.out.at(-1)!)).toEqual({ ok: false, why: NOT_SHARED });
    // Taskbox's Log panel asks the same way, and shows the same words.
    expect(await ask(here.agent.d.paths.socket, { op: "log", on: "box" })).toMatchObject({ ok: false, why: NOT_SHARED, code: "not-shared" });
    expect(box.logs).not.toContain("mac-a read this Mac's log");

    // about: everything but its telemetry, then the line; still logged there.
    here.out.length = 0;
    expect(await cli(fm, here, ["about", "box", "--json"])).toBe(0);
    const a = JSON.parse(here.out.at(-1)!);
    expect(a).toMatchObject({ name: "box", shares: false });
    expect(a.telemetry).toBeUndefined();
    here.out.length = 0;
    expect(await cli(fm, here, ["about", "box"])).toBe(0);
    expect(here.out).toContain("  sharing    health and logs not shared with paired Macs");
    expect(here.out.at(-1)).toBe(NOT_SHARED);
    expect(box.logs).toContain("mac-a read about this Mac");
    // Here, about is whole, and says what this Mac shares.
    box.out.length = 0;
    expect(await cli(fm, box, ["about", "--json"])).toBe(0);
    expect(JSON.parse(box.out.at(-1)!).telemetry).toBeDefined();

    // The report: the same words where its log would be, and about without telemetry.
    here.out.length = 0;
    expect(await cli(fm, here, ["report", "box", "--json"])).toBe(0);
    const text = String(JSON.parse(here.out.at(-1)!).text);
    expect(text).toContain(`couldn't read it: ${NOT_SHARED}`);
    expect(text).not.toContain("box's own line");
    expect(text).not.toContain('{"telemetry"');

    // The log of its own job, VMs: as before.
    fm.commands.set("says", (_a, c) => (c.err(STARTED), c.line("its own job's line"), c.exit({ code: 0 })));
    here.out.length = 0;
    expect(await cli(fm, here, ["exec", "box", "--", "says"])).toBe(0);
    const id = Object.keys(box.agent.model.items).find((i) => i.startsWith("task_"))!;
    here.out.length = 0;
    expect(await cli(fm, here, ["job", "logs", id, "box"])).toBe(0);
    expect(here.out).toContain("its own job's line");
    expect(await cli(fm, here, ["vm", "list", "box"])).toBe(0);
  }, 30_000);

  e2e("turned on at that Mac with its person's yes, the next request is answered; turned off, the next is refused, a follow too", async (fm) => {
    const { here, box } = await twoMacs(fm);
    write(box.agent.d.paths.log, "2026-12-12T08:00:00.000Z before\n");
    // Only that Mac turns it on: never a paired Mac.
    expect(await cli(fm, here, ["offer", "vm,host,diagnostics", "box"])).toBe(1);
    expect(await cli(fm, box, ["offer", "vm,host,diagnostics"])).toBe(0);
    expect(box.agent.model.settings.offers.diagnostics).toBe(true);
    // Its status says so, and this Mac says it beside what box offers.
    await here.agent.readPeer(box.agent.model.self.id);
    expect(here.agent.model.machines[box.agent.model.self.id]?.read?.status.diagnostics).toBe(true);
    expect(here.agent.view().peers.find((p) => p.name === "box")?.offers).toContain("Shares health and logs");
    box.out.length = 0;
    expect(await cli(fm, box, ["about"])).toBe(0);
    expect(box.out).toContain("  sharing    health and logs shared with paired Macs");

    here.out.length = 0;
    expect(await cli(fm, here, ["log", "box"])).toBe(0);
    expect(here.out.join("\n")).toContain("before");
    expect(box.logs).toContain("mac-a read this Mac's log");
    here.out.length = 0;
    expect(await cli(fm, here, ["about", "box", "--json"])).toBe(0);
    expect(JSON.parse(here.out.at(-1)!).telemetry).toBeDefined();

    // A follow, then sharing off there: its next read is refused, and it ends with the words.
    here.out.length = 0;
    let code: number | undefined;
    const p = here.cli(["log", "box", "--follow"]).then((c) => void (code = c));
    await until(fm, "the first lines", () => here.out.join("\n").includes("before"), 3_000);
    expect(await box.cli(["offer", "vm,host"])).toBe(0); // turning it off needs no yes
    expect(box.agent.model.settings.offers.diagnostics).toBeFalsy();
    write(box.agent.d.paths.log, "2026-12-12T08:01:00.000Z after it was turned off\n");
    await until(fm, "the follow to end", () => code !== undefined, 3_000);
    await p;
    expect(code).toBe(1);
    expect(here.out.at(-1)).toBe(NOT_SHARED);
    expect(here.out.join("\n")).not.toContain("after it was turned off");
    here.out.length = 0;
    expect(await cli(fm, here, ["log", "box"])).toBe(1);
    expect(here.out).toEqual([NOT_SHARED]);
  }, 30_000);
});
