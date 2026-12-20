// A saved state that is only old is no damaged state: a week off, a reboot with a service live, or an upgrade from
// v4.0.0-rc.5 (which kept no folders' times) loads as it was, and the first step catches it up.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkLoaded, machineId, type Model, step } from "../src/engine/index.ts";
import { say } from "../src/copy/copy.ts";
import { freshShell, load, save } from "../src/shell/store.ts";
import { tmp } from "./tmpclean.ts";
import { ACCOUNT, ALL_OFFERS, BOX, BOX_NAME, H, installed, KEY_B, KEY_C, M, MAC_B, MAC_C, MANY, NAME_B, NAME_C, paired } from "./engine-kit.ts";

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
  const path = join(tmp("taskbox-state-"), "state.json");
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
  const got = load(path, { id: BOX, name: BOX_NAME, uid: ACCOUNT.uid }, "4.0.0", at)!;
  expect(got.damaged).toBeUndefined();
  expect(got.model.install).toMatchObject({ state: "installed", account: ACCOUNT });
  expect(got.model.machines[MAC_B]?.state).toBe("ready");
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
    const bad = { ...structuredClone(b.m), capacity: "full" } as Model;
    expect(checkLoaded(bad, b.now).map((x) => x.n)).toContain(1);
  });
});

// Until v4.0.0-rc.8 a Mac knew each other Mac by its name. Its pairings carry on by the id each pinned key gives,
// with nothing for the person to do; Ask first is gone, so what was asking, with no yes, is cancelled, saying so.
describe("an rc.7 state, which knew each Mac by its name", () => {
  test("loads by id: paired Macs, their work and addresses carry over; GitHub's jobs are this Mac's; asking work is cancelled", () => {
    const b = paired(installed(ALL_OFFERS, MANY));
    b.ok({ type: "pause", by: b.me() });
    b.submit({ id: "ask", kind: "host" }, b.from(MAC_B));
    const path = join(tmp("taskbox-state-"), "state.json");
    save(path, b.m, freshShell());
    const s = JSON.parse(readFileSync(path, "utf8"));
    const item = s.model.items.ask;
    delete s.model.machines;
    s.model.self = { name: BOX_NAME, uid: ACCOUNT.uid };
    s.model.peers = {
      [NAME_B]: { name: NAME_B, pairing: "paired", key: KEY_B, personKey: "person-b", watchingSince: 0 },
      [NAME_C]: { name: NAME_C, pairing: "key-changed", key: KEY_C, newKey: "key-c-2", watchingSince: 0 },
      "mac-gone": { name: "mac-gone", pairing: "not-paired", watchingSince: 0 },
      // Paired Macs whose names were this Mac's and GitHub's: neither takes this Mac's work.
      [BOX_NAME]: { name: BOX_NAME, pairing: "paired", key: "key-same-name", watchingSince: 0 },
      github: { name: "github", pairing: "paired", key: "key-github", watchingSince: 0 },
    };
    s.model.settings.offers.ask = true;
    s.model.items = {
      ask: { ...item, from: NAME_B, holder: BOX_NAME, state: "asking", lease: b.now + H },
      gh: { ...item, id: "gh", from: "github", holder: BOX_NAME, github: true },
      mine: { ...item, id: "mine", from: BOX_NAME, holder: BOX_NAME },
    };
    s.model.admission.by = NAME_B;
    s.shell.addresses = { [NAME_B]: "100.64.0.2", [NAME_C]: "100.64.0.3", "mac-gone": "100.64.0.4" };
    writeFileSync(path, JSON.stringify(s));
    const got = load(path, { id: BOX, name: "renamed", uid: ACCOUNT.uid }, "4.0.0", b.now)!;
    expect(got.damaged).toBeUndefined();
    expect(got.model.self).toEqual({ id: BOX, name: BOX_NAME, uid: ACCOUNT.uid });
    expect(Object.keys(got.model.machines).sort()).toEqual([MAC_B, MAC_C, machineId("key-same-name"), machineId("key-github")].sort());
    expect(got.model.machines[MAC_B]).toMatchObject({ id: MAC_B, name: NAME_B, via: "paired", state: "ready", key: KEY_B, personKey: "person-b" });
    // A key that changed under rc.7 stays on the key it pinned: the new one is another machine.
    expect(got.model.machines[MAC_C]).toMatchObject({ state: "ready", key: KEY_C });
    expect(got.model.items.ask).toMatchObject({ from: MAC_B, state: "cancelled", reason: say("item.asking-dropped") });
    expect(got.model.items.ask!.reason).toMatch(/Send it again/);
    expect(got.model.items.ask).not.toHaveProperty("holder");
    expect(got.model.items.ask!.lease).toBeUndefined();
    expect(got.model.items.gh!.from).toBe(BOX);
    expect(got.model.items.mine!.from).toBe(BOX);
    expect(got.model.admission.by).toBe(MAC_B);
    expect(got.model.settings.offers).not.toHaveProperty("ask");
    expect(got.shell.addresses).toEqual({ [MAC_B]: "100.64.0.2", [MAC_C]: "100.64.0.3" });
    expect(step(got.model, { type: "agent-started", version: "4.0.0", alive: [] }, b.now).refused).toBeUndefined();
  });
});
