// Each machine as every screen shows it: the light, the word, its jobs, and the stale rule.
import { describe, expect, test } from "bun:test";
import { tui } from "../src/copy/index.ts";
import { jobsSummary, type PeerInput, peerState, type Read, STALE_MS } from "../src/peers.ts";

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const status = (state: string, o: Partial<Read> = {}, jobs: unknown[] = []): Read => ({ ok: state !== "Needs you" && state !== "Failing", result: { state, release: "3.0.0-rc.9", jobs, slots: { total: 2, busy: jobs.length } }, lines: [`taskbox: ${state}. Detail here.`], ...o });
const peer = (r: Read | undefined, o: Partial<PeerInput> = {}) => peerState({ name: "taskbox-1", status: r, checkedAt: NOW, now: NOW, ...o });
const JOBS = [{ name: "build-ios", kind: "macos", since: NOW - 60_000 }, { name: "test-linux", kind: "linux", since: NOW - 30_000 }];

describe("the light", () => {
  test("green: Ready or Running", () => {
    expect(peer(status("Ready"))).toMatchObject({ light: "green", word: tui.ready, detail: "Detail here.", version: "v3.0.0-rc.9" });
    expect(peer(status("Running", {}, JOBS))).toMatchObject({ light: "green", word: tui.running(2) });
  });
  test("amber: Paused, Updating or Waiting", () => {
    expect(peer(status("Waiting", { lines: ["taskbox: Waiting.", " Available: paused since 11:00 UTC, by admin"] })).light).toBe("amber");
    expect(peer(status("Waiting", { lines: ["taskbox: Waiting.", " Available: paused since 11:00 UTC, by admin"] })).word).toBe(tui.paused);
    expect(peer(status("Updating"), { step: { n: 3, of: 9 } })).toMatchObject({ light: "amber", word: tui.updatingStep(3, 9) });
    expect(peer(status("Waiting")).light).toBe("amber");
  });
  test("red: Needs you or Failing", () => {
    expect(peer(status("Needs you")).light).toBe("red");
    expect(peer(status("Failing")).light).toBe("red");
  });
  test("grey: offline, not yet read, or stale", () => {
    expect(peer({ ok: false, offline: true, result: null, lines: ["taskbox-1 isn't reachable."] })).toMatchObject({ light: "grey", word: tui.offline, detail: "taskbox-1 isn't reachable." });
    expect(peer(undefined)).toMatchObject({ light: "grey", word: tui.reading });
  });
});

describe("stale", () => {
  test("no answer for two reads is stale: grey, never green, and no jobs counted", () => {
    const old = peer(status("Running", {}, JOBS), { checkedAt: NOW - STALE_MS });
    expect(old).toMatchObject({ light: "grey", stale: true, jobs: [], word: tui.noAnswerFor(40) });
    expect(peer(status("Ready"), { checkedAt: undefined })).toMatchObject({ light: "grey", stale: true, checkedAt: null });
    const fresh = peer(status("Running", {}, JOBS), { checkedAt: NOW - STALE_MS + 1 });
    expect(fresh).toMatchObject({ light: "green", stale: false });
    expect(fresh.jobs).toEqual([{ name: "build-ios", kind: "macOS", since: NOW - 60_000 }, { name: "test-linux", kind: "Linux", since: NOW - 30_000 }]);
  });
  test("the total counts fresh jobs only, and the machines they run on", () => {
    const a = peer(status("Running", {}, JOBS));
    const b = peerState({ name: "taskbox-2", status: status("Running", {}, JOBS.slice(0, 1)), checkedAt: NOW, now: NOW });
    const c = peerState({ name: "taskbox-3", status: status("Running", {}, JOBS), checkedAt: NOW - STALE_MS, now: NOW });
    expect(jobsSummary([a, b, c])).toBe("3 jobs running on 2 machines");
    expect(jobsSummary([b])).toBe("1 job running on 1 machine");
    expect(jobsSummary([c])).toBe(tui.noJobsRunning);
  });
});

test("this Mac: its own release and whether it is up to date; it offers no jobs yet", () => {
  const me = peerState({ name: "studio", thisMac: true, status: { ok: true, result: { release: "3.0.0-rc.9", jobs: [] }, lines: [tui.offersNoJobs] }, checkedAt: NOW, now: NOW, fresh: { installed: "v3.0.0-rc.9", newest: "v3.0.0-rc.10" } });
  expect(me).toMatchObject({ thisMac: true, light: "green", word: tui.noJobsYet, detail: tui.offersNoJobs, version: "v3.0.0-rc.9", upToDate: false, jobs: [] });
});
