// The updater's keys and its fallback, on real pkgs built with Apple's tools in temp folders. The release key signs
// releases and nothing else; the root key, an ed25519 key made here with Apple's ssh-keygen, signs a change of the
// release key and nothing else, and each Mac takes that change 7 days after it first sees it. The root key never
// changes by an update. A newer release that can't be taken never holds back an older good one, and checks that
// fail for 14 days raise "updates are stuck".
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRelease, buildApp, type Key, type Pin } from "../release/appkit.ts";
import type { Model } from "../src/engine/index.ts";
import { NAMESPACE, pkgName, RELEASE_APP, SIGNATURE, signerFingerprint, signerLines, STATEMENT } from "../src/release.ts";
import { REVOKES } from "../src/release/revokes.ts";
import { CHANGE_WAIT_MS, ROOT, shaOf } from "../src/release/signers.ts";
import type { Fetch } from "../src/shell/fetch.ts";
import { realRun } from "../src/shell/run.ts";
import { copies } from "../src/shell/update/app.ts";
import { RELEASES_REPO } from "../src/shell/update/release.ts";
import { STUCK_MS, Updater } from "../src/shell/update/updater.ts";
import { FakeClock } from "./shell-kit.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const DAY = 86_400_000;
const KEYGEN = "/usr/bin/ssh-keygen";

// A root key as the owner makes it (with no passphrase here): its signers/root_key text, and a signer of text.
function rootKey() {
  const dir = mkdtempSync(join(tmpdir(), "taskbox-root-"));
  const file = join(dir, "key");
  spawnSync(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", "taskbox-root", "-f", file]);
  const pub = readFileSync(`${file}.pub`, "utf8").split(" ")[1];
  const sign = (text: string) => {
    const t = join(mkdtempSync(join(dir, "sign-")), "transition.json");
    writeFileSync(t, text);
    const r = spawnSync(KEYGEN, ["-Y", "sign", "-n", ROOT, "-f", file, t]);
    if (r.status !== 0) throw new Error(`ssh-keygen didn't sign: ${r.stderr}`);
    return readFileSync(`${t}.sig`, "utf8");
  };
  return { text: `# the root key\n${ROOT} namespaces="${ROOT}" ssh-ed25519 ${pub} root\n`, sign };
}
type Root = ReturnType<typeof rootKey>;

// A box on 4.0.0, set up, that pins the release key given and the root key, if any; releases are built in its folder.
function box(key: Key, root?: Root) {
  const dir = mkdtempSync(join(tmpdir(), "taskbox-keys-"));
  const fsRoot = join(dir, "root"); // stands in for "/": the CLI link the installed pkg placed
  mkdirSync(join(fsRoot, "usr", "local", "bin"), { recursive: true });
  symlinkSync("/Applications/Taskbox.app/Contents/Helpers/taskbox", join(fsRoot, "usr", "local", "bin", "taskbox"));
  const app = buildApp(join(dir, "installed"), "/bin/echo", "4.0.0");
  const store = join(dir, "store");
  const clock = new FakeClock();
  const log: string[] = [];
  let fetch: Fetch = async () => new Response("", { status: 404 });
  const fetched: string[] = [];
  const model = { install: { state: "installed", bad: [] } } as unknown as Model;
  // One start of the agent: a new Updater reads what the last one kept.
  const start = async () => {
    const u = new Updater({
      run: realRun, fetch: (url, i) => (fetched.push(url), fetch(url, i)), clock, app, store, marker: join(dir, "marker"), version: "4.0.0", pinned: key.line, rootKey: root?.text ?? "", team: "", root: fsRoot,
      log: (l) => void log.push(l), notify: (l) => void log.push(`notice: ${l}`), restart: () => {}, probe: async () => undefined, model: () => model, fact: () => {},
    });
    await u.init();
    return u;
  };
  // Signed by `by`; its app pins this box's keys unless pin says otherwise.
  const release = (by: Key, version: string, name: string, pin: Partial<Pin> = {}, revokes: string[] = []) => appRelease(by, "/bin/echo", version, join(dir, name), { pin: { signers: key.line, root: root?.text ?? "", ...pin }, revokes });
  const pinsOf = async (version: string) => {
    const kept = (await copies(realRun, store)).find((c) => c.version === version);
    return kept && signerLines(readFileSync(join(kept.dir, "Kept", "Resources", "signers", "allowed_signers"), "utf8"));
  };
  return { clock, log, start, release, pinsOf, fetched, setFetch: (f: Fetch) => void (fetch = f) };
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

// A change of the release key from `from` to `to`, signed by sign.
function transition(from: Key, to: Key, fromVersion = "4.1.0") {
  return `${JSON.stringify({ v: 1, type: "signers", old: [signerFingerprint(from.line)!], new: [to.line.trim()], fromVersion })}\n`;
}
function change(from: Key, to: Key, sign: (text: string) => string, fromVersion = "4.1.0"): Partial<Pin> {
  const text = transition(from, to, fromVersion);
  return { signers: to.line, transition: text, sig: sign(text) };
}
const byKey = (k: Key) => (text: string) => sshsig(k, new TextEncoder().encode(text), { namespace: ROOT, flags: 0x05 });

const why = (s: { ok: boolean; why?: string }) => (s.ok ? "" : s.why ?? "");

test.serial("S1: a release signed by the release key never changes the keys", async () => {
  const key = keyPair({ app: RELEASE_APP });
  const thief = keyPair({ app: RELEASE_APP });
  const root = rootKey();
  const b = box(key, root);
  const u = await b.start();
  // The change signed by the release key, in either namespace, or by another root key: refused.
  for (const [name, sign] of [["by-release-key", byKey(key)], ["release-namespace", (t: string) => sshsig(key, new TextEncoder().encode(t), { namespace: NAMESPACE, flags: 0x05 })], ["other-root", rootKey().sign]] as const)
    expect(why(await u.stage(b.release(key, "4.1.0", name, change(key, thief, sign))))).toContain("the change isn't signed by the root key this version pins");
  expect(why(await u.stage(b.release(key, "4.1.0", "bare", { signers: thief.line })))).toContain("without a change signed by the root key");
  // Nor the root key: an app that pins another, or none, is refused.
  expect(why(await u.stage(b.release(key, "4.1.0", "new-root", { root: rootKey().text })))).toContain("pins another root key, and the root key never changes by an update");
  expect(why(await u.stage(b.release(key, "4.1.0", "no-root", { root: "" })))).toContain("pins another root key");
  expect(await b.pinsOf("4.1.0")).toBeUndefined();
}, 120_000);

test.serial("S1: with no root key pinned, the release key never changes", async () => {
  const key = keyPair({ app: RELEASE_APP });
  const thief = keyPair({ app: RELEASE_APP });
  const b = box(key);
  const u = await b.start();
  expect(why(await u.stage(b.release(key, "4.1.0", "takeover", change(key, thief, byKey(key)))))).toContain("this version pins no root key");
  // The first root key pinned comes with a release, as any release does.
  expect(await u.stage(b.release(key, "4.1.0", "first-root", { root: rootKey().text }))).toEqual({ ok: true, version: "4.1.0" });
}, 120_000);

test.serial("a release signed by the release key is taken, and by any other key refused", async () => {
  const key = keyPair({ app: RELEASE_APP });
  const b = box(key, rootKey());
  const u = await b.start();
  expect(await u.stage(b.release(key, "4.1.0", "good"))).toEqual({ ok: true, version: "4.1.0" });
  expect(why(await u.stage(b.release(keyPair({ app: RELEASE_APP }), "4.2.0", "stranger")))).toContain("isn't signed by taskbox's release key");
}, 120_000);

test.serial("a change the root key signed is taken 7 days after this Mac first saw it, across restarts, unless revoked", async () => {
  const key = keyPair({ app: RELEASE_APP });
  const next = keyPair({ app: RELEASE_APP });
  const root = rootKey();
  const b = box(key, root);
  const pin = change(key, next, root.sign);
  const folder = b.release(key, "4.1.0", "rotate", pin);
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
  expect(why(await u.stage(b.release(key, "4.1.0", "revoked", pin, [shaOf(pin.transition!)])))).toContain("a change that was revoked");
  expect(await u.stage(folder)).toEqual({ ok: true, version: "4.1.0" });
  expect(await b.pinsOf("4.1.0")).toEqual([next.line.trim()]);
}, 120_000);

test.serial("S2: a bogus higher release doesn't block a good one, and its pkg isn't downloaded", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const b = box(owner, rootKey());
  const u = await b.start();
  b.setFetch(github([{ version: "4.1.0", folder: b.release(owner, "4.1.0", "good") }, { version: "99.0.0" }]));
  expect(await u.check()).toEqual({ ok: true, version: "4.1.0" });
  expect(b.fetched.some((url) => url.endsWith(pkgName("99.0.0")))).toBe(false);
  expect(b.log.some((l) => l.startsWith("update check: skipped: v99.0.0 on GitHub isn't signed by taskbox's release key"))).toBe(true);
  expect(u.failing()).toEqual([]);
}, 120_000);

test.serial("a newer release whose key change waits doesn't hold back an older good one", async () => {
  const owner = keyPair({ app: RELEASE_APP });
  const root = rootKey();
  const b = box(owner, root);
  const u = await b.start();
  const rotate = b.release(owner, "4.2.0", "rotate", change(owner, keyPair({ app: RELEASE_APP }), root.sign, "4.2.0"));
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
  const b = box(owner, rootKey());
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
