// The updater's release keys and its fallback, on real pkgs built with Apple's tools in temp folders: a box pins
// one or two release keys; a release signed by any of them is taken, but a change of the keys must be signed by
// every pinned key and waits 7 days from when this Mac first saw it. A newer release that can't be taken never
// holds back an older good one, and checks that fail for 14 days raise "updates are stuck".
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRelease, buildApp, type Key, type Pin } from "../release/appkit.ts";
import type { Model } from "../src/engine/index.ts";
import { NAMESPACE, pkgName, RELEASE_APP, SIGNATURE, signerFingerprint, signerLines, STATEMENT } from "../src/release.ts";
import { REVOKES } from "../src/release/revokes.ts";
import { CHANGE_WAIT_MS } from "../src/release/signers.ts";
import type { Fetch } from "../src/shell/fetch.ts";
import { realRun } from "../src/shell/run.ts";
import { copies } from "../src/shell/update/app.ts";
import { RELEASES_REPO } from "../src/shell/update/release.ts";
import { STUCK_MS, Updater } from "../src/shell/update/updater.ts";
import { FakeClock } from "./shell-kit.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const DAY = 86_400_000;

// A box on 4.0.0, set up, that pins the keys given; releases are built in its folder.
function box(pins: Key[]) {
  const dir = mkdtempSync(join(tmpdir(), "taskbox-keys-"));
  const root = join(dir, "root"); // stands in for "/": the CLI link the installed pkg placed
  mkdirSync(join(root, "usr", "local", "bin"), { recursive: true });
  symlinkSync("/Applications/Taskbox.app/Contents/Helpers/taskbox", join(root, "usr", "local", "bin", "taskbox"));
  const app = buildApp(join(dir, "installed"), "/bin/echo", "4.0.0");
  const store = join(dir, "store");
  const clock = new FakeClock();
  const log: string[] = [];
  const pinned = pins.map((k) => k.line).join("");
  let fetch: Fetch = async () => new Response("", { status: 404 });
  const fetched: string[] = [];
  const model = { install: { state: "installed", bad: [] } } as unknown as Model;
  // One start of the agent: a new Updater reads what the last one kept.
  const start = async () => {
    const u = new Updater({
      run: realRun, fetch: (url, i) => (fetched.push(url), fetch(url, i)), clock, app, store, marker: join(dir, "marker"), version: "4.0.0", pinned, team: "", root,
      log: (l) => void log.push(l), notify: (l) => void log.push(`notice: ${l}`), restart: () => {}, probe: async () => undefined, model: () => model, fact: () => {},
    });
    await u.init();
    return u;
  };
  const release = (by: Key, version: string, name: string, pin: Pin = { signers: pinned }) => appRelease(by, "/bin/echo", version, join(dir, name), { pin });
  const pinsOf = async (version: string) => {
    const kept = (await copies(realRun, store)).find((c) => c.version === version);
    return kept && signerLines(readFileSync(join(kept.dir, "Kept", "Resources", "signers", "allowed_signers"), "utf8"));
  };
  return { clock, log, pinned, start, release, pinsOf, fetched, setFetch: (f: Fetch) => void (fetch = f) };
}

// GitHub's list of releases and their files, as the updater reads them. A release with no folder has a stand-in byte
// for each file: unsigned.
function github(releases: { version: string; folder?: string }[]): Fetch {
  return async (url) => {
    if (url === `https://api.github.com/repos/${RELEASES_REPO}/releases?per_page=50`)
      return Response.json(releases.map((r) => ({ tag_name: `v${r.version}`, draft: false, prerelease: false, assets: [STATEMENT, SIGNATURE, REVOKES, pkgName(r.version)].map((name) => ({ name, browser_download_url: `https://github.com/${RELEASES_REPO}/releases/download/v${r.version}/${name}` })) })));
    const m = /\/releases\/download\/v([^/]+)\/([^/]+)$/.exec(url);
    const r = m && releases.find((x) => x.version === m[1]);
    if (!m || !r) return new Response("", { status: 404 });
    return new Response(r.folder ? readFileSync(join(r.folder, m[2]!)) : "x");
  };
}

// A change of the release keys from the pinned ones to next, signed by each key in by, one signature after another.
function change(pinned: Key[], next: Key[], by: Key[], fromVersion = "4.1.0"): Pin {
  const transition = `${JSON.stringify({ v: 1, type: "signers", old: pinned.map((k) => signerFingerprint(k.line)!).sort(), new: next.map((k) => k.line.trim()), fromVersion })}\n`;
  const sig = by.map((k) => sshsig(k, new TextEncoder().encode(transition), { namespace: NAMESPACE, flags: 0x05 })).join("");
  return { signers: next.map((k) => k.line).join(""), transition, sig };
}

const why = (s: { ok: boolean; why?: string }) => (s.ok ? "" : s.why ?? "");

test.serial("S1: one key's signature never changes the release keys", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const offline = keyPair({ app: RELEASE_APP });
  const thief = keyPair({ app: RELEASE_APP });
  const b = box([owner, offline]);
  const u = await b.start();
  // Signed by the owner's key alone, in a release the owner's key signed: refused, whatever the change.
  for (const next of [[thief], [owner, thief], [owner]]) {
    const s = await u.stage(b.release(owner, "4.1.0", `one-${next.length}-${next.includes(thief)}`, change([owner, offline], next, [owner])));
    expect(why(s)).toContain(`the change isn't signed by every key this version pins (not by ${signerFingerprint(offline.line)})`);
  }
  // The same signature twice is still one key's.
  const twice = await u.stage(b.release(owner, "4.1.0", "twice", change([owner, offline], [thief], [owner, owner])));
  expect(why(twice)).toContain("isn't signed by every key");
  expect(await b.pinsOf("4.1.0")).toBeUndefined();
}, 120_000);

test.serial("S1: with one key pinned, a change it signed waits 7 days, and none is staged meanwhile", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const thief = keyPair({ app: RELEASE_APP });
  const b = box([owner]);
  const u = await b.start();
  const s = await u.stage(b.release(owner, "4.1.0", "takeover", change([owner], [thief], [owner])));
  expect(s.ok).toBe(false);
  expect(why(s)).toContain("7 days to go here");
  expect(await b.pinsOf("4.1.0")).toBeUndefined();
}, 120_000);

test.serial("a release signed by either pinned key is taken", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const offline = keyPair({ app: RELEASE_APP });
  const b = box([owner, offline]);
  const u = await b.start();
  expect(await u.stage(b.release(offline, "4.1.0", "offline"))).toEqual({ ok: true, version: "4.1.0" });
  expect(await u.stage(b.release(owner, "4.2.0", "owner"))).toEqual({ ok: true, version: "4.2.0" });
  const stranger = keyPair({ app: RELEASE_APP });
  expect(why(await u.stage(b.release(stranger, "4.3.0", "stranger")))).toContain("isn't signed by taskbox's release key");
}, 120_000);

test.serial("a change signed by every pinned key is taken 7 days after this Mac first saw it, across restarts", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const offline = keyPair({ app: RELEASE_APP });
  const next = keyPair({ app: RELEASE_APP });
  const b = box([owner, offline]);
  const folder = b.release(owner, "4.1.0", "rotate", change([owner, offline], [owner, next], [offline, owner]));
  let u = await b.start();
  expect(why(await u.stage(folder))).toContain("7 days to go here");
  b.clock.t += 6 * DAY;
  u = await b.start();
  expect(why(await u.stage(folder))).toContain("1 day to go here");
  // A clock set back starts the wait again; it never ends it early.
  b.clock.t -= 30 * DAY;
  expect(why(await u.stage(folder))).toContain("7 days to go here");
  b.clock.t += CHANGE_WAIT_MS;
  u = await b.start();
  expect(await u.stage(folder)).toEqual({ ok: true, version: "4.1.0" });
  expect(await b.pinsOf("4.1.0")).toEqual([owner.line.trim(), next.line.trim()]);
}, 120_000);

test.serial("S2: a bogus higher release doesn't block a good one, and its pkg isn't downloaded", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const b = box([owner]);
  const u = await b.start();
  b.setFetch(github([{ version: "4.1.0", folder: b.release(owner, "4.1.0", "good") }, { version: "99.0.0" }]));
  expect(await u.check()).toEqual({ ok: true, version: "4.1.0" });
  expect(b.fetched.some((url) => url.endsWith(pkgName("99.0.0")))).toBe(false);
  expect(b.log.some((l) => l.startsWith("update check: skipped: v99.0.0 on GitHub isn't signed by taskbox's release key"))).toBe(true);
  expect(u.failing()).toEqual([]);
}, 120_000);

test.serial("a newer release whose key change waits doesn't hold back an older good one", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const offline = keyPair({ app: RELEASE_APP });
  const b = box([owner, offline]);
  const u = await b.start();
  const rotate = b.release(owner, "4.2.0", "rotate", change([owner, offline], [owner], [owner, offline], "4.2.0"));
  b.setFetch(github([{ version: "4.1.0", folder: b.release(owner, "4.1.0", "good") }, { version: "4.2.0", folder: rotate }]));
  expect(await u.check()).toEqual({ ok: true, version: "4.1.0" });
  // Its pkg isn't fetched again while the wait lasts.
  const pkgs = () => b.fetched.filter((url) => url.endsWith(pkgName("4.2.0"))).length;
  const before = pkgs();
  b.clock.t += 2 * 60 * 60_000;
  expect(await u.check()).toEqual({ ok: true, version: "4.1.0" });
  expect(pkgs()).toBe(before);
  b.clock.t += CHANGE_WAIT_MS;
  expect(await u.check()).toEqual({ ok: true, version: "4.2.0" });
}, 120_000);

test.serial("checks that fail for 14 days in a row raise updates are stuck; the newest here, or a good check, never does", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const b = box([owner]);
  let u = await b.start();
  // Nothing newer than what is installed: fine for as long as it lasts.
  b.setFetch(github([{ version: "4.0.0" }]));
  expect(await u.check()).toEqual({ ok: true, none: "v4.0.0 is the newest" });
  b.clock.t += 30 * DAY;
  expect(await u.check()).toEqual({ ok: true, none: "v4.0.0 is the newest" });
  expect(u.failing()).toEqual([]);
  // Only a bogus release, or no answer from GitHub: stuck once that lasts STUCK_MS, across a restart.
  b.setFetch(github([{ version: "99.0.0" }]));
  expect((await u.check()).ok).toBe(false);
  b.clock.t += STUCK_MS - DAY;
  b.setFetch(async () => new Response("", { status: 500 }));
  expect((await u.check()).ok).toBe(false);
  expect(u.failing()).toEqual([]);
  b.clock.t += DAY;
  u = await b.start();
  expect(u.failing()).toEqual(["updates"]);
  // A good release ends it.
  b.setFetch(github([{ version: "4.1.0", folder: b.release(owner, "4.1.0", "good") }, { version: "99.0.0" }]));
  expect(await u.check()).toEqual({ ok: true, version: "4.1.0" });
  expect(u.failing()).toEqual([]);
}, 120_000);
