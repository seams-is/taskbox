// The host-work account's client side (src/shell/work/hostwork.ts): what the helper's answers mean, the homes host
// work could read in, and the checks the turn's facts carry. The helper itself is app/Host/main.swift, proved in a
// macOS VM; nothing here touches accounts or launchd.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { say } from "../src/copy/copy.ts";
import type { RunOut } from "../src/shell/work/proc.ts";
import { HOST_EVERY_MS, HOST_FAILING_EVERY_MS, HostWatch, hostClient, openHomes, statusOf, type HostState } from "../src/shell/work/hostwork.ts";
import { tmp } from "./tmpclean.ts";

const out = (code: number, stdout = "", stderr = ""): RunOut => ({ exit: { code }, ok: code === 0, stdout, stderr }) as RunOut;

describe("the helper's status", () => {
  test("an account, unreachable, not started, a refusal with what to do, and anything else as a bug", () => {
    expect(statusOf(out(0, "mac-host 401 /Users/mac-host 4.0.0.9\n"))).toEqual({ ok: true, account: { name: "mac-host", uid: 401, home: "/Users/mac-host" } });
    expect(statusOf(out(210, "unreachable\n"))).toEqual({ ok: false, check: "host-helper", why: say("hostwork.unreachable") });
    expect(statusOf(out(213, "not-started\n"))).toEqual({ ok: false, check: "host-start", why: say("hostwork.not-started") });
    expect(statusOf(out(211, "error name-taken mac-host\n"))).toEqual({ ok: false, check: "host-account", why: say("hostwork.name-taken", { name: "mac-host" }) });
    expect(statusOf(out(211, "error home /Users/mac-host\n"))).toEqual({ ok: false, check: "host-account", why: say("hostwork.home", { path: "/Users/mac-host" }) });
    expect(statusOf(out(211, "error dscl create\n"))).toEqual({ ok: false, check: "host-account", why: say("hostwork.bug", { code: "dscl create" }) });
    const odd = statusOf(out(0, "garbage"));
    expect([odd.ok, odd.ok ? "" : odd.check]).toEqual([false, "host-account"]);
  });

  test("the client is beside the engine in the app, or in the installed app from a checkout", () => {
    expect(hostClient("/Applications/Taskbox.app/Contents/Helpers/taskbox", "/x")).toBe("/Applications/Taskbox.app/Contents/Helpers/taskbox-host");
    expect(hostClient("/opt/bun/bin/bun", "/Applications/Taskbox.app")).toBe("/Applications/Taskbox.app/Contents/Helpers/taskbox-host");
  });
});

test("homes others can open are named, the host's own, Shared, links and closed homes left out", () => {
  const root = tmp("homes-");
  for (const [n, mode] of [["open", 0o755], ["closed", 0o750], ["Shared", 0o1777], ["mac-host", 0o755]] as const) {
    mkdirSync(join(root, n));
    chmodSync(join(root, n), mode);
  }
  symlinkSync(join(root, "open"), join(root, "link"));
  expect(openHomes(join(root, "mac-host"), root)).toEqual([join(root, "open")]);
  expect(openHomes("/x", join(root, "missing"))).toEqual([]);
});

describe("the checks host work adds to the facts", () => {
  const rig = (states: HostState[]) => {
    let t = 0;
    const logs: [string, string | undefined][] = [];
    let asked = 0;
    const w = new HostWatch({ state: async () => states[Math.min(asked++, states.length - 1)]! }, () => t, (text, level) => logs.push([text, level]));
    return { w, logs, asked: () => asked, at: (ms: number) => (t = ms) };
  };
  const ok: HostState = { ok: true, account: { name: "mac-host", uid: 401, home: "/Users/mac-host" } };
  const off: HostState = { ok: false, check: "host-helper", why: "off" };
  const taken: HostState = { ok: false, check: "host-account", why: "taken" };

  test("a helper macOS refused to start: its own check, which a reinstall fixes", async () => {
    const r = rig([{ ok: false, check: "host-start", why: "refused" }]);
    expect(await r.w.failing(true)).toEqual(["host-start"]);
  });

  test("nothing when host jobs aren't offered, and the helper isn't asked", async () => {
    const r = rig([off]);
    expect(await r.w.failing(false)).toEqual([]);
    expect(r.asked()).toBe(0);
  });

  test("failing: asked again every few seconds, logged once per why; then all well: asked once a minute", async () => {
    const r = rig([off, off, taken, ok, ok]);
    expect(await r.w.failing(true)).toEqual(["host-helper"]);
    expect(await r.w.failing(true)).toEqual(["host-helper"]);
    expect(r.asked()).toBe(1);
    r.at(HOST_FAILING_EVERY_MS);
    expect(await r.w.failing(true)).toEqual(["host-helper"]);
    r.at(2 * HOST_FAILING_EVERY_MS);
    expect(await r.w.failing(true)).toEqual(["host-account"]);
    r.at(3 * HOST_FAILING_EVERY_MS);
    expect(await r.w.failing(true)).toEqual([]);
    r.at(3 * HOST_FAILING_EVERY_MS + HOST_EVERY_MS - 1);
    expect(await r.w.failing(true)).toEqual([]);
    expect(r.asked()).toBe(4);
    expect(r.logs).toEqual([["off", "warn"], ["taken", "warn"], [say("hostwork.ready", { name: "mac-host" }), "info"]]);
  });
});
