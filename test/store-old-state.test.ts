// A saved state that is only old is no damaged state: a week off, a reboot with a service live, or an upgrade from
// v4.0.0-rc.5 (which kept no folders' times) loads as it was, and the first step catches it up.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLoaded, type Model, step } from "../src/engine/index.ts";
import { freshShell, load, save } from "../src/shell/store.ts";
import { ACCOUNT, ALL_OFFERS, BOX, H, installed, M, MAC_B, MANY, paired } from "./engine-kit.ts";

const D = 24 * H;
const URL = "https://quiet-river-1234.trycloudflare.com";

// A paired box with a finished job, a finished private job and a live service, saved at its now.
function saved(rc5 = false): { path: string; at: number } {
  const b = paired(installed(ALL_OFFERS, MANY));
  for (const [id, priv] of [["old", false], ["job-0123456789abcdef", true]] as const) {
    b.submit({ id, ...(priv ? { private: true } : {}) }, b.from(MAC_B));
    b.ok({ type: "item-up", id });
    b.ok({ type: "item-finished", id, result: "exit 0" });
    b.ok({ type: "cleaned-up", id });
  }
  b.serve({ id: "web" });
  b.ok({ type: "service-live", id: "web", url: URL });
  const path = join(mkdtempSync(join(tmpdir(), "taskbox-state-")), "state.json");
  save(path, b.m, freshShell());
  if (rc5) {
    // What rc.5 wrote: mid-update, no whole-Mac account step, no Private offer, no folders' times.
    const s = JSON.parse(readFileSync(path, "utf8"));
    s.model.install = { ...s.model.install, state: "updating", updating: { phase: "proving", to: "4.0.0", from: "3.9.0", since: 0, phaseSince: 0, rollback: false } };
    delete s.model.install.setup["whole-mac"];
    delete s.model.settings.offers.private;
    for (const it of Object.values(s.model.items) as { filesGone?: boolean }[]) delete it.filesGone;
    writeFileSync(path, JSON.stringify(s));
  }
  return { path, at: b.now };
}

// Loaded later by then, and started: nothing kept aside, the Mac still set up and paired, and the first step is taken.
function startLater(path: string, at: number, alive: string[] = []) {
  const got = load(path, { name: BOX, uid: ACCOUNT.uid }, "4.0.0", at)!;
  expect(got.damaged).toBeUndefined();
  expect(got.model.install).toMatchObject({ state: "installed", account: ACCOUNT });
  expect(got.model.peers[MAC_B]?.pairing).toBe("paired");
  const r = step(got.model, { type: "agent-started", version: "4.0.0", alive }, at);
  expect(r.refused).toBeUndefined();
  return { m: r.model, effects: r.effects };
}

describe("an old state loads, and the first step catches it up", () => {
  test("an rc.5 state with jobs finished 8 days ago and a live service: folders go, the service ends, nothing else is lost", () => {
    const { path, at } = saved(true);
    const { m, effects } = startLater(path, at + 8 * D);
    for (const id of ["old", "job-0123456789abcdef"]) {
      expect(m.items[id]).toMatchObject({ state: "done", filesGone: true });
      expect(effects).toContainEqual({ do: "remove-folder", id });
    }
    expect(m.services.web!.state).toBe("failed");
    expect(m.install.setup["whole-mac"]).toBeDefined();
  });

  test("taskbox off for a week: the same, from today's state", () => {
    const { path, at } = saved();
    const { m } = startLater(path, at + 7 * D + H);
    expect(m.items.old!.filesGone).toBe(true);
  });

  test("a private job loaded 25 h later: its folder goes, the other job's stays", () => {
    const { path, at } = saved();
    const { m, effects } = startLater(path, at + 25 * H);
    expect(m.items["job-0123456789abcdef"]!.filesGone).toBe(true);
    expect(m.items.old!.filesGone).toBeUndefined();
    expect(effects).not.toContainEqual({ do: "remove-folder", id: "old" });
  });

  test("a reboot with a service live, the agent back 10 min later: the service ends as interrupted, or, if its VM lived on, as no longer checked", () => {
    const { path, at } = saved();
    expect(startLater(path, at + 10 * M).m.services.web).toMatchObject({ state: "failed", reason: "interrupted" });
    const kept = startLater(path, at + 10 * M, ["web"]).m.services.web!;
    expect(kept.state).toBe("closing");
    expect(kept.ending?.to).toBe("failed");
  });

  test("the load check still refuses a state whose shape is broken", () => {
    const b = installed();
    b.submit({ id: "j" });
    const bad: Model = structuredClone(b.m);
    bad.items.j!.holder = "elsewhere";
    expect(checkLoaded(bad, b.now).map((x) => x.n)).toContain(1);
  });
});
