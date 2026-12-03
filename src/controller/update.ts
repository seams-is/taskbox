// The controller's install, self update and self rollback. verifyRelease checks each release before anything is unpacked; the person says yes.
import { BUG, BUG_IF_STAYS } from "../bug.ts";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { relink } from "../layout.ts";
import { compareVersions, describeStatement, parseStatement, signerLines, signerPrints as releaseSignerPrints, signersProblem, type Statement, type Verdict, verifyRelease } from "../release.ts";
import { listOf, listProblem, REVOKES, REVOKES_MAX, takeList } from "../release/revokes.ts";
import { changeLine, confirm, meet, removalShows, type SignerState, TRANSITION, TRANSITION_SIG, waitingOf } from "../release/signers.ts";
import { clockNow, pinFile, readCarrying, readPin, savePin, type SignedCheck, settled } from "./signers.ts";
import type { Deps } from "./reach.ts";
import { appendEvent } from "./events.ts";
import { type Home, readConfig, readSmall, setUpController, type Source, writeConfig, writePrivateFile } from "./home.ts";
import { type Fetch, findRelease, get, MAX, newer, RELEASE_TAG, releaseNext, releaseProblem, SIGNATURE, STATEMENT, tarballName } from "./releases.ts";
import { footer, header, type Screen } from "./screens.ts";
import { Refused, refuseOdd, unpack } from "./unpack.ts";
import { controller } from "../copy/index.ts";

export type Verify = (o: Parameters<typeof verifyRelease>[1]) => Promise<Verdict>;
export type { Statement, Verdict };

export interface UpdateDeps extends Deps {
  fetch: Fetch;
  verify: Verify;
  signed: SignedCheck;
  arch: string;
}

export const BUN_URL = /^https:\/\/github\.com\/oven-sh\/bun\/releases\/download\/bun-v\d{1,3}\.\d{1,3}\.\d{1,3}\/bun-darwin-aarch64\.zip$/;
const DITTO = "/usr/bin/ditto";

export const signersIn = (app: string) => join(app, "signers", "allowed_signers");
// The release keys this controller pins: signers.json, made from the folder the admin checked at its first install, and moved only by a signed transition (./signers.ts).
export { pinFile };

export const describe = (s: Statement): string[] => describeStatement(s).filter((l) => !/^(Tarball|Asset):/.test(l.trimStart()));

// The taskbox command in a folder on the person's PATH, so typing taskbox works in their next Terminal tab.
export function linkCommand(userHome: string, target: string, userPath: string): string[] {
  const onPath = new Set(userPath.split(":").filter(Boolean));
  const dirs = [join(userHome, ".local", "bin"), join(userHome, "bin")];
  const dir = dirs.find((x) => onPath.has(x)) ?? dirs[0]!;
  const link = join(dir, "taskbox");
  const out: string[] = [];
  try {
    if (isLink(link) && readlinkSync(link) === target) return out;
    if (existsSync(link) || isLink(link)) return [controller.linkNotOurs(link, target)];
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    symlinkSync(target, link);
  } catch (e) {
    return [controller.linkFailed(dir, (e as Error).message.slice(0, 80), target)];
  }
  out.push(controller.linkDone(dir));
  if (!onPath.has(dir)) {
    const profile = join(userHome, ".zprofile");
    const line = `export PATH="${dir}:$PATH" # added by taskbox`;
    let text = "";
    try {
      text = readFileSync(profile, "utf8");
    } catch {}
    if (!text.includes(line)) appendFileSync(profile, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
    out.push(controller.linkAddedToPath(dir, profile));
  }
  return out;
}

export function wrapper(h: Home): string {
  const q = `'${h.dir.replace(/'/g, `'\\''`)}'`;
  return [
    "#!/bin/sh",
    "# taskbox on this controller. Written by taskbox's install: it runs the release in use.",
    `d=${q}`,
    'exec "$d/current/bun" --no-install --no-env-file --cwd=/ --config="$d/current/app/bunfig.run.toml" "$d/current/app/src/controller/main.ts" "$@"',
    "",
  ].join("\n");
}

interface BunPin {
  version: string;
  url: string;
  sha256: string;
}

export function bunPin(app: string): BunPin | undefined {
  try {
    const v = JSON.parse(readFileSync(join(app, "versions.json"), "utf8"))?.bun;
    if (typeof v?.version === "string" && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v.version) && typeof v.url === "string" && BUN_URL.test(v.url) && v.url.includes(`/bun-v${v.version}/`) && typeof v.sha256 === "string" && /^[0-9a-f]{64}$/.test(v.sha256)) return { version: v.version, url: v.url, sha256: v.sha256 };
  } catch {}
  return undefined;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

class Stop extends Error {
  constructor(
    msg: string,
    readonly next = controller.updateDontByHand(BUG),
  ) {
    super(msg);
  }
}

// bun beside the release by its pin: the bun in use if the pin matches, else downloaded and checked against the pin's SHA-256 before unpacking.
async function placeBun(d: UpdateDeps, app: string, stage: string, work: string): Promise<void> {
  if (d.arch !== "arm64") throw new Stop(controller.updateNotAppleSilicon, controller.updateUseAppleSilicon);
  const pin = bunPin(app);
  if (!pin) throw new Stop(controller.updateNoBunPin);
  const cur = join(d.home.current, "bun");
  try {
    if (readFileSync(`${cur}.sha256`, "utf8").trim() === pin.sha256 && lstatSync(cur).isFile()) {
      cpSync(cur, join(stage, "bun"));
      chmodSync(join(stage, "bun"), 0o755);
      writeFileSync(join(stage, "bun.sha256"), `${pin.sha256}\n`, { mode: 0o644 });
      return;
    }
  } catch {}
  const zip = await get(d.fetch, pin.url, 150_000_000, 300_000);
  if (!zip.ok) throw new Stop(controller.updateBunDownload(pin.version, zip.why), controller.updateBunDownloadNext);
  if (sha256(zip.value) !== pin.sha256) throw new Stop(controller.updateBunMismatch);
  writeFileSync(join(work, "bun.zip"), zip.value, { mode: 0o600 });
  const out = join(work, "bun");
  mkdirSync(out);
  const r = await d.run([DITTO, "-x", "-k", join(work, "bun.zip"), out], { limitMs: 120_000, maxBytes: 64_000 });
  if (r.code !== 0) throw new Stop(controller.updateBunUnpack);
  refuseOdd(out);
  const bin = join(out, "bun-darwin-aarch64", "bun");
  if (!existsSync(bin) || !lstatSync(bin).isFile()) throw new Stop(controller.updateBunMissing);
  cpSync(bin, join(stage, "bun"));
  chmodSync(join(stage, "bun"), 0o755);
  writeFileSync(join(stage, "bun.sha256"), `${pin.sha256}\n`, { mode: 0o644 });
}

function prune(h: Home, keep: string[]): void {
  for (const name of readdirSync(h.releases)) {
    if (keep.includes(name)) continue;
    if (RELEASE_TAG.test(name) || name.startsWith(".")) rmSync(join(h.releases, name), { recursive: true, force: true });
  }
}

export const currentTag = (h: Home) => {
  try {
    const t = basename(readlinkSync(h.current));
    return RELEASE_TAG.test(t) ? t : undefined;
  } catch {
    return undefined;
  }
};

export interface UpdateAsk {
  tag?: string;
  check?: boolean;
  // --auto: the daily run, with no terminal. It installs only when self.auto is on, and the
  // signature is the consent, as an auto-update on a box.
  auto?: boolean;
  first?: { from: Source; bootstrap: string; path?: string };
}

export async function update(d: UpdateDeps, a: UpdateAsk = {}): Promise<Screen> {
  const r0 = readConfig(d.home);
  const top = header(r0.ok ? r0.config.boxes.map((b) => b.name) : null, d.version);
  const screen = (stop: string, next: string, did: string = controller.updateNothingInstalled, code = 1): Screen => ({ lines: [top, stop, ...footer(controller.updateFooterNow(d.version), did, next)], code });
  if (a.tag !== undefined && !RELEASE_TAG.test(a.tag)) return screen(controller.updateToUsage, controller.updateTypeUpdate);

  // The first install: the role is set once, and the public repo is the one the person names. The release is checked against the signers file in the folder they downloaded.
  const typed = controller.updateTyped;
  let source: Source;
  let pin: SignerState;
  let channel: "stable" | "beta" = "stable";
  if (a.first) {
    if (existsSync(d.home.current) || isLink(d.home.current)) return screen(controller.updateInstalledAlready, controller.updateTypeUpdate);
    if (!d.tty) return screen(controller.updateInstallNotStarted(typed), controller.updateTypeInstallLine);
    try {
      setUpController(d.home, a.first.from);
    } catch (e) {
      return screen((e as Error).message.replace(/[^\x20-\x7e]/g, "").slice(0, 200), BUG);
    }
    source = a.first.from;
    let text = "";
    try {
      text = readFileSync(signersIn(a.first.bootstrap), "utf8");
    } catch {}
    if (signersProblem(text)) return screen(controller.updateNoSignersFolder, controller.updateDownloadAgain);
    pin = { v: 1, pinned: text };
  } else {
    const c = readConfig(d.home);
    if (!c.ok) return screen(controller.updateNotInstalledHere, controller.updateInstallFromPage);
    if (!c.config.source) return screen(controller.updateNoRepo, controller.updateInstallAgain);
    source = c.config.source;
    channel = c.config.channel;
    if (a.auto && c.config.auto === false) return screen(controller.updateAutoOff, controller.updateTypeUpdate, controller.updateNothingInstalled, 0);
    // The pin is this controller's own; only a transition its keys signed moves it, as at a box.
    const r = readPin(d.home);
    if (typeof r === "string") return screen(r, controller.updateInstallAgain);
    pin = await signerSteps(d, a, source, r);
  }

  let found = await findRelease(d.fetch, source, a.tag, 15_000, channel);
  // Until the first stable release, a first install takes the newest release candidate and follows that channel.
  if (a.first && !a.tag && !found.ok && found.why === "not-found") {
    found = await findRelease(d.fetch, source, undefined, 15_000, "beta");
    if (found.ok) {
      channel = "beta";
      const c = readConfig(d.home);
      if (c.ok) writeConfig(d.home, { ...c.config, channel });
      d.out(controller.updateFirstCandidate(`${source.owner}/${source.repo}`, found.value.tag));
    }
  }
  if (!found.ok) return screen(releaseProblem(found.why, source, a.tag), releaseNext(found.why, a.tag ? controller.updateNextNoSuchTag : controller.updateNothingToDo, controller.updateAgain));
  const tag = found.value.tag;
  const inUse = currentTag(d.home);
  if (!a.first && !a.tag && inUse && !newer(tag, inUse)) return screen(controller.updateNewest(inUse), controller.updateNothingToDo, controller.updateNothingToInstall, 0);
  if (!a.first && !inUse) return screen(controller.updateNoReleaseInUse, controller.updateInstallAgain);
  if (inUse === tag) return screen(controller.updateTagInstalledAlready(tag), controller.updateNothingToDo, controller.updateNothingToInstall, 0);
  // Only a newer release installs, so an old signed release can't be put back.
  if (!a.first && inUse && !newer(tag, inUse)) return screen(controller.updateNotNewer(tag, inUse), controller.updateNothingToDo);
  if (a.check) return screen(controller.updateTagIsOut(tag, inUse ?? d.version), controller.updateTypeUpdate, controller.updateNothingInstalled, 0);
  if (!d.tty && !a.auto) return screen(controller.updateTagIsOutTyped(tag, typed), controller.updateTypeUpdateInTerminal);

  mkdirSync(d.home.releases, { recursive: true, mode: 0o755 });
  const work = join(d.home.releases, `.work-${randomBytes(6).toString("hex")}`);
  mkdirSync(work, { mode: 0o700 });
  try {
    const files: Record<string, Uint8Array> = {};
    for (const [name, max] of [[STATEMENT, MAX[STATEMENT]], [SIGNATURE, MAX[SIGNATURE]], [tarballName(tag), MAX.tarball]] as const) {
      const g = await get(d.fetch, found.value.assets[name]!, max, name === STATEMENT || name === SIGNATURE ? 30_000 : 600_000);
      if (!g.ok) return screen(releaseProblem(g.why, source, tag), releaseNext(g.why, BUG, controller.updateAgain));
      files[name] = g.value;
    }
    const v = await d.verify({ statement: files[STATEMENT]!, signature: files[SIGNATURE]!, tarball: files[tarballName(tag)]!, workRoot: work, installed: a.first ? null : { version: inUse! }, pinned: pin.pinned, want: tag, channel });
    if (!v.ok) return screen(controller.updateNotInstalled(v.why.replace(/[^\x20-\x7e]/g, "").slice(0, 160)), controller.updateDontByHand(BUG));
    // The revoke list its statement names: a release whose list can't be read isn't installed.
    const listUrl = found.value.assets[REVOKES];
    const got = listUrl ? await get(d.fetch, listUrl, REVOKES_MAX, 30_000) : undefined;
    const list = listOf(v.statement, got?.ok ? got.value : undefined);
    if (typeof list === "string") {
      if (!a.first) savePin(d.home, listProblem(pin, list));
      return screen(controller.updateNotInstalled(list), controller.updateAgainBug(BUG_IF_STAYS));
    }
    pin = takeList(pin, list, v.signer, d.now()).state;

    d.out(a.first ? controller.updateInstallsFirst(tag) : controller.updateUpdatesFrom(d.version, tag));
    for (const l of describe(v.statement)) d.out(l);
    if (a.first) {
      d.out(controller.updateCheckedAgainstKey);
      // Trust on first use: compare these with taskbox sign --fingerprint on the signing Mac.
      for (const f of releaseSignerPrints(pin.pinned)) d.out(controller.updateReleaseKey(f));
    }
    if (!a.auto) {
      const yes = (await d.ask(controller.updateAskYes)).trim().toLowerCase();
      if (yes !== "yes") return screen(controller.updateNoYes, controller.updateNothingToDo);
    }

    const stage = join(d.home.releases, `.stage-${tag}-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(stage, { mode: 0o755 });
      unpack(files[tarballName(tag)]!, join(stage, "app"));
      writeFileSync(join(stage, STATEMENT), files[STATEMENT]!, { mode: 0o644 });
      pin = await carriedKeys(d, join(stage, "app"), pin, v.statement.version, work);
      await placeBun(d, join(stage, "app"), stage, work);
      refuseOdd(stage);
    } catch (e) {
      rmSync(stage, { recursive: true, force: true });
      if (e instanceof Stop) return screen(e.message, e.next);
      if (e instanceof Refused) return screen(controller.updateNotInstalled(e.message), controller.updateDontByHand(BUG));
      throw e;
    }
    const final = join(d.home.releases, tag);
    rmSync(final, { recursive: true, force: true });
    renameSync(stage, final);

    mkdirSync(d.home.bin, { recursive: true, mode: 0o755 });
    const w = join(d.home.bin, ".taskbox.new");
    writeFileSync(w, wrapper(d.home), { mode: 0o755 });
    chmodSync(w, 0o755);
    renameSync(w, join(d.home.bin, "taskbox"));
    const bunLink = join(d.home.bin, "bun");
    if (!existsSync(bunLink) && !isLink(bunLink)) symlinkSync(join("..", "current", "bun"), bunLink);
    relink(d.home.current, join("releases", tag));
    prune(d.home, [tag, ...(inUse ? [inUse] : [])]);
    writePrivateFile(d.home.updateCheck, JSON.stringify({ checkedAt: d.now(), latest: tag }));
    savePin(d.home, pin);
    const linked = a.first ? linkCommand(d.userHome, join(d.home.bin, "taskbox"), a.first.path ?? "") : [];
    for (const l of linked) d.out(l);
    const did = controller.updateInstalled(tag, v.statement.pr, v.statement.commit.slice(0, 7));
    appendEvent(d.home, d.now(), "self.updated", did, { tag, from: inUse ?? null });
    return { lines: [header(null, tag), did, ...footer(controller.updateFooterNow(tag), did, a.first ? controller.updateTypeBoxAdd : controller.updateNothingToDo)], code: 0 };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function signerSteps(d: UpdateDeps, a: UpdateAsk, source: Source, s0: SignerState): Promise<SignerState> {
  let s = s0;
  if (waitingOf(s).length) {
    const work = mkdtempSync(join(d.home.dir, "signers-"));
    try {
      const r = await readCarrying(d, source, s, work, d.now());
      s = r.state;
      if (r.said && !r.state.revokeProblem) d.out(controller.updateReleaseSigners(r.said));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  for (const p of waitingOf(s)) {
    if (!p.removes.length || p.removesDone || p.confirmed !== undefined || !d.tty || a.auto) continue;
    for (const l of removalShows(p)) d.out(l);
    if ((await d.ask(controller.updateRemovalAsk)).trim().toLowerCase() === "yes") {
      const c = confirm(s, p.sha, d.now());
      if (typeof c !== "string") s = c;
    } else d.out(controller.updateRemovalWaits);
  }
  const st = settled(s, await clockNow(d));
  for (const l of st.said) d.out(controller.updateSignersThisController(l));
  const here = (l: string) => l.replace("taskbox confirm at the box", controller.updateYesHere);
  for (const p of waitingOf(st.state)) d.out(controller.updateReleaseSigners(here(changeLine(p))));
  if (st.state.revokeProblem) d.out(controller.updateRevokeFail(st.state.revokeProblem));
  savePin(d.home, st.state);
  return st.state;
}

// The release's own signers file: the pin's, the waiting change's, or a transition the pin signed,
// which then waits as at a box. Anything else is refused before the release is used.
async function carriedKeys(d: UpdateDeps, app: string, s: SignerState, version: string, work: string): Promise<SignerState> {
  let carried = "";
  try {
    carried = readFileSync(signersIn(app), "utf8");
  } catch {}
  if (signersProblem(carried)) throw new Refused(controller.updateSignersFileOdd);
  const same = (x: string, y: string) => signerLines(x).sort().join("\n") === signerLines(y).sort().join("\n");
  if (same(carried, s.pinned) || waitingOf(s).some((p) => same(carried, p.newText))) return s;
  const t = join(app, TRANSITION);
  const sig = join(app, TRANSITION_SIG);
  if (!existsSync(t) || !existsSync(sig)) throw new Refused(controller.updateNoTransition);
  const text = readFileSync(t, "utf8");
  const ok = await d.signed({ message: new TextEncoder().encode(text), signature: new Uint8Array(readFileSync(sig)), pinned: s.pinned, workRoot: work }).catch(() => undefined);
  if (!ok?.ok) throw new Refused(controller.updateTransitionNotSigned);
  const m = meet(s, text, version, await clockNow(d));
  if ("why" in m) throw new Refused(m.why);
  if (m.said) d.out(controller.updateReleaseSigners(m.said.replace("taskbox confirm at the box", controller.updateYesHere)));
  return m.state;
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export const CHECK_EVERY_MS = 24 * 3600_000;

export async function updateNote(d: UpdateDeps): Promise<string | undefined> {
  const r = await latestRelease(d);
  return r && newer(r.latest, r.own) ? controller.updateNoteOut(r.latest) : undefined;
}

// The release this controller runs and the newest out, read at most once a day.
export async function latestRelease(d: UpdateDeps): Promise<{ own: string; latest: string } | undefined> {
  const c = readConfig(d.home);
  if (!c.ok || !c.config.source) return undefined;
  const own = currentTag(d.home);
  if (!own) return undefined;
  let latest: string | undefined;
  try {
    const f = readSmall(d.home.updateCheck, 4_000);
    const v = JSON.parse("text" in f ? f.text : "");
    if (Number.isSafeInteger(v.checkedAt) && d.now() - v.checkedAt < CHECK_EVERY_MS && d.now() >= v.checkedAt) latest = typeof v.latest === "string" && RELEASE_TAG.test(v.latest) ? v.latest : own;
  } catch {}
  if (!latest) {
    const r = await findRelease(d.fetch, c.config.source, undefined, 3_000);
    if (!r.ok) return undefined;
    latest = r.value.tag;
    try {
      writePrivateFile(d.home.updateCheck, JSON.stringify({ checkedAt: d.now(), latest }));
    } catch {}
  }
  return { own, latest };
}

// self rollback: back to the release kept beside the one in use, verified at install, so nothing is downloaded.
// It asks for a typed yes, and never goes below the minFrom of the release in use, read from its signed statement:
// an older release lacks what the one in use needs.
export async function rollback(d: Deps): Promise<Screen> {
  const inUse = currentTag(d.home);
  const top = header(null, d.version);
  const screen = (stop: string, next: string, code = 1): Screen => ({ lines: [top, stop, ...footer(controller.updateFooterNow(inUse ?? d.version), code ? controller.rollbackNothingChanged : stop, next)], code });
  if (!inUse) return screen(controller.updateNoReleaseInUse, controller.updateInstallAgain);
  if (!d.tty) return screen(controller.rollbackNeedsTerminal, controller.rollbackTypeInTerminal);
  let kept: string[] = [];
  try {
    kept = readdirSync(d.home.releases).filter((n) => RELEASE_TAG.test(n) && n !== inUse && existsSync(join(d.home.releases, n, "bun")) && existsSync(join(d.home.releases, n, "app", "src", "controller", "main.ts")));
  } catch {}
  const back = kept.sort((x, y) => (newer(x, y) ? -1 : newer(y, x) ? 1 : 0))[0];
  if (!back) return screen(controller.rollbackNoneKept, controller.updateNothingToDo);
  const rec = readSmall(join(d.home.releases, inUse, STATEMENT), MAX[STATEMENT]);
  const st = "text" in rec ? parseStatement(rec.text) : undefined;
  if (!st) return screen(controller.rollbackNoStatement(inUse), controller.updateTypeUpdate);
  if (compareVersions(back.replace(/^v/, ""), st.minFrom) < 0) return screen(controller.rollbackTooOld(back, st.minFrom, inUse), controller.updateTypeUpdate);
  d.out(controller.rollbackMoves(inUse, back));
  if ((await d.ask(controller.rollbackAskYes)).trim().toLowerCase() !== "yes") return screen(controller.rollbackNoYes, controller.updateNothingToDo);
  relink(d.home.current, join("releases", back));
  appendEvent(d.home, d.now(), "self.rolled-back", controller.rollbackEvent(inUse, back), { tag: back, from: inUse });
  return screen(controller.rollbackDone(inUse, back), controller.updateNothingToDo, 0);
}
