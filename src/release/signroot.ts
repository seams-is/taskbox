// taskbox sign's own install, owned by root, so no process of the signing user can change the code
// that shows a statement and signs it. Every run checks it first: root's, nothing writable by another
// user, the statement signed, the tree the statement's, the programs the record's.
import { release } from "../copy/index.ts";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gitTreeSha } from "../hop.ts";
import { parseStatement, pinsSecurityKey, signerPrints, signersProblem, tagOf } from "../release.ts";
import type { Runner } from "../controller/run.ts";
import type { Home } from "../controller/home.ts";
import { readConfig } from "../controller/home.ts";
import { type Fetch, findRelease, get, MAX, releaseProblem, SIGNATURE, STATEMENT } from "../controller/releases.ts";
import type { SignedCheck } from "../controller/signers.ts";
import { readPin } from "../controller/signers.ts";
import { bunPin, currentTag } from "../controller/update.ts";
import { Refused, unpack } from "../controller/unpack.ts";

export const SIGN_ROOT = "/Library/Application Support/taskbox-sign";
// bun itself runs with an empty HOME, so no bun config of the signing user's is read.
export const HOME_VAR = "TASKBOX_SIGN_HOME";
export const FIDO_KEYGEN = ["/opt/homebrew/bin/ssh-keygen", "/usr/local/bin/ssh-keygen"];
const OTOOL = "/usr/bin/otool";
const DITTO = "/usr/bin/ditto";

export const layout = (root: string) => ({
  root,
  app: join(root, "app"),
  bun: join(root, "bun"),
  statement: join(root, STATEMENT),
  signature: join(root, SIGNATURE),
  record: join(root, "record.json"),
  wrapper: join(root, "bin", "taskbox-sign"),
  gh: join(root, "tools", "gh"),
  keygen: join(root, "tools", "openssh", "ssh-keygen"),
  helper: join(root, "tools", "openssh", "ssh-sk-helper"),
  lib: join(root, "tools", "openssh", "lib"),
});

export interface SignRecord {
  v: 1;
  repo: string; // the only repo this install signs for
  tag: string;
  pinned: string;
  tools: Record<string, string>;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const shaFile = (p: string) => sha(new Uint8Array(readFileSync(p)));

export function parseRecord(text: string): SignRecord | undefined {
  try {
    const r = JSON.parse(text) as SignRecord;
    if (!r || r.v !== 1 || typeof r.repo !== "string" || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r.repo) || typeof r.tag !== "string" || typeof r.pinned !== "string" || signersProblem(r.pinned)) return undefined;
    if (!r.tools || typeof r.tools !== "object" || Array.isArray(r.tools) || !Object.entries(r.tools).every(([k, v]) => /^(bun|tools\/[A-Za-z0-9._/-]{1,200})$/.test(k) && !k.includes("..") && typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) return undefined;
    return r;
  } catch {
    return undefined;
  }
}

// Every folder above the install counts too, and nothing but plain files and folders is taken.
export function ownedProblem(root: string, uid: number): string | undefined {
  const bad = (st: { uid: number; mode: number }, owners: number[]) => !owners.includes(st.uid) || (st.mode & 0o022) !== 0;
  let top: string;
  try {
    top = realpathSync(dirname(root));
  } catch {
    return release.cantRead(dirname(root));
  }
  if (join(top, basename(root)) !== root) return release.signRootLinkInPath(root);
  for (let p = top; ; p = dirname(p)) {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return release.cantRead(p);
    }
    if (!st.isDirectory() || bad(st, [0, uid])) return release.signRootNotRootsAlone(p);
    if (p === "/") break;
  }
  const walk = (p: string): string | undefined => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return release.cantRead(p);
    }
    if ((!st.isDirectory() && !st.isFile()) || bad(st, [uid])) return release.signRootNotRootsAlone(p);
    if (st.isDirectory()) for (const n of readdirSync(p)) {
      const why = walk(join(p, n));
      if (why) return why;
    }
    return undefined;
  };
  return existsSync(root) ? walk(root) : release.signRootNotThere(root);
}

export function ownRecord(root: string, uid: number): SignRecord | undefined {
  if (ownedProblem(root, uid)) return undefined;
  try {
    return parseRecord(readFileSync(layout(root).record, "utf8"));
  } catch {
    return undefined;
  }
}

export async function installProblem(root: string, uid: number, signed: SignedCheck, work: string): Promise<{ why: string } | { record: SignRecord }> {
  const L = layout(root);
  const owned = ownedProblem(root, uid);
  if (owned) return { why: owned };
  const rec = ownRecord(root, uid);
  if (!rec) return { why: release.signRootRecordUnreadable };
  let text: string;
  let sig: Uint8Array;
  try {
    text = readFileSync(L.statement, "utf8");
    sig = new Uint8Array(readFileSync(L.signature));
  } catch {
    return { why: release.signRootNoStatement };
  }
  const v = await signed({ message: new TextEncoder().encode(text), signature: sig, pinned: rec.pinned, workRoot: work });
  if (!v.ok) return { why: release.signRootStatementWhy(v.why) };
  const s = parseStatement(text);
  if (!s || s.tag !== rec.tag) return { why: release.signRootStatementNotRecord };
  let tree: string;
  try {
    tree = gitTreeSha(L.app);
  } catch {
    return { why: release.signRootFilesUnreadable };
  }
  if (tree !== s.tree) return { why: release.signRootFilesNotTree(s.tag) };
  try {
    if (readFileSync(L.wrapper, "utf8") !== wrapperText(root)) return { why: release.signRootWrapperDiffers };
  } catch {
    return { why: release.signRootNoWrapper };
  }
  for (const [p, h] of Object.entries(rec.tools)) {
    try {
      if (shaFile(join(root, p)) !== h) return { why: release.signRootToolDiffers(p) };
    } catch {
      return { why: release.signRootToolMissing(p) };
    }
  }
  return { record: rec };
}

export function wrapperText(root: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const L = layout(root);
  return [
    "#!/bin/sh",
    "# taskbox sign, from its root-owned install. Written by taskbox sign --install.",
    `exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/var/empty ${HOME_VAR}="$HOME" TERM="\${TERM:-dumb}" ${q(L.bun)} --no-install --no-env-file --cwd=/ --config=${q(join(L.app, "bunfig.run.toml"))} ${q(join(L.app, "src", "controller", "main.ts"))} "$@"`,
    "",
  ].join("\n");
}

// Each library is copied by the name it loads it as, and it runs with DYLD_LIBRARY_PATH on that folder.
async function copyOpenssh(run: Runner, keygen: string, dest: string): Promise<string | undefined> {
  let real: string;
  try {
    real = realpathSync(keygen);
  } catch {
    return release.cantRead(keygen);
  }
  const helper = join(dirname(dirname(real)), "libexec", "ssh-sk-helper");
  if (!existsSync(helper)) return release.opensshNoHelper;
  mkdirSync(join(dest, "lib"), { recursive: true });
  copyFileSync(real, join(dest, "ssh-keygen"));
  copyFileSync(helper, join(dest, "ssh-sk-helper"));
  const seen = new Set<string>();
  const queue = [real, helper];
  for (let n = 0; queue.length; n++) {
    if (n > 40) return release.opensshTooMany;
    const f = queue.shift()!;
    const r = await run([OTOOL, "-L", f], { limitMs: 30_000, maxBytes: 64_000 });
    if (r.code !== 0) return release.opensshOtoolFailed;
    for (const line of r.stdout.split("\n").slice(1)) {
      const p = /^\s+(\S+) \(/.exec(line)?.[1];
      if (!p || p.startsWith("/usr/lib/") || p.startsWith("/System/")) continue;
      if (!p.startsWith("/")) return release.opensshLoads(p.slice(0, 80));
      const leaf = basename(p);
      if (seen.has(leaf)) continue;
      seen.add(leaf);
      let src: string;
      try {
        src = realpathSync(p);
      } catch {
        return release.cantRead(p.slice(0, 80));
      }
      copyFileSync(src, join(dest, "lib", leaf));
      queue.push(src);
    }
  }
  return undefined;
}

export interface InstallDeps {
  run: Runner;
  fetch: Fetch;
  home: Home;
  signed: SignedCheck;
  ask(prompt: string): Promise<string>;
  hand?: <T>(child: () => Promise<T>) => Promise<T>;
  out(line: string): void;
  tty: boolean;
}
export interface InstallOptions {
  root: string;
  uid: number;
  elevate: string[];
  ghPaths: string[];
  fidoPaths: string[];
  repo?: string;
  // The running code's own tree. Outside a controller's releases, it is the checkout the install is built from.
  here?: string;
}

class Stop extends Error {}

// A copy made by root, owned by root, then one rename.
const SCRIPT = [
  "set -eu",
  's=$1; r=$2; o=$3',
  '/bin/rm -rf "$r.new" "$r.old"',
  '/bin/mkdir -p "$(/usr/bin/dirname "$r")"',
  '/usr/bin/ditto "$s" "$r.new"',
  '/usr/sbin/chown -R "$o" "$r.new"',
  '/bin/chmod -R go-w "$r.new"',
  'if [ -e "$r" ]; then /bin/mv "$r" "$r.old"; fi',
  '/bin/mv "$r.new" "$r"',
  '/bin/rm -rf "$r.old"',
].join("\n");

export async function installSigner(d: InstallDeps, o: InstallOptions): Promise<number> {
  mkdirSync(d.home.dir, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(d.home.dir, "sign-stage-"));
  try {
    if (!d.tty) throw new Stop(release.installNotTerminal);
    const c = readConfig(d.home);
    const own = c.ok ? c.config.source : null;
    const named = o.repo?.split("/");
    const src = own ?? (named ? { owner: named[0]!, repo: named[1]! } : null);
    if (!src) throw new Stop(release.installNoController);
    const repo = `${src.owner}/${src.repo}`;
    const before = ownRecord(o.root, o.uid);
    if (o.repo && o.repo !== repo) throw new Stop(release.installRepoIsNot(repo, o.repo));
    if (before && before.repo !== repo) throw new Stop(release.installSignsOnly(o.root, before.repo, repo));
    const checkout = o.here && !o.here.startsWith(`${d.home.releases}/`) ? o.here : undefined;
    const at = checkout ? await d.run(["/usr/bin/git", "-C", checkout, "describe", "--exact-match", "--tags", "HEAD"], { limitMs: 30_000, maxBytes: 4_000 }) : undefined;
    const tag = at ? (at.code === 0 && /^v\d{1,4}\.\d{1,4}\.\d{1,4}(-rc\.[1-9]\d{0,3})?$/.test(at.stdout.trim()) ? at.stdout.trim() : undefined) : currentTag(d.home);
    if (!tag) throw new Stop(checkout ? release.installNotAtTag(checkout) : release.installNoRelease);
    const L = layout(stage);
    // Only the checkout's tracked files, so its tree is the one a clean checkout of the tag has.
    const listed = checkout ? await d.run(["/usr/bin/git", "-C", checkout, "ls-files", "-z"], { limitMs: 60_000, maxBytes: 4_000_000 }) : undefined;
    if (listed && listed.code !== 0) throw new Stop(release.installGitListFailed(checkout!));
    try {
      for (const f of listed?.stdout.split("\0").filter(Boolean) ?? []) {
        mkdirSync(dirname(join(L.app, f)), { recursive: true });
        copyFileSync(join(checkout!, f), join(L.app, f));
      }
    } catch {
      throw new Stop(release.installFilesChanged(checkout!));
    }
    // The install before's keys, which no user process can change; then this controller's pin, or the keys
    // the checkout pins, which hold only if the signed statement names this very tree.
    const pin = checkout ? (existsSync(join(L.app, "signers", "allowed_signers")) ? { pinned: readFileSync(join(L.app, "signers", "allowed_signers"), "utf8") } : release.installPinsNoKey(tag)) : readPin(d.home);
    const pinned = before?.pinned ?? (typeof pin === "string" ? undefined : pin.pinned);
    if (!pinned) throw new Stop(typeof pin === "string" ? pin : release.installNoKeyPinned);
    const found = await findRelease(d.fetch, src, tag, 15_000, "beta");
    if (!found.ok) throw new Stop(releaseProblem(found.why, src, tag));
    const files: Record<string, Uint8Array> = {};
    for (const name of [STATEMENT, SIGNATURE]) {
      const g = await get(d.fetch, found.value.assets[name]!, MAX[name as typeof STATEMENT], 30_000);
      if (!g.ok) throw new Stop(releaseProblem(g.why, src, tag));
      files[name] = g.value;
    }
    const v = await d.signed({ message: files[STATEMENT]!, signature: files[SIGNATURE]!, pinned, workRoot: stage });
    if (!v.ok) throw new Stop(release.installStatementWhy(tag, v.why));
    const s = parseStatement(new TextDecoder().decode(files[STATEMENT]!));
    if (!s || tagOf(s.version) !== tag) throw new Stop(release.installStatementNotForTag(tag));
    // From a controller, the files are the release's own tarball, the one the statement signs, never the controller's
    // unpacked folder, which keeps no executable bit and may hold more.
    if (!listed) {
      const url = found.value.assets[s.tarball];
      const tgz = url ? await get(d.fetch, url, MAX.tarball, 600_000) : undefined;
      if (!tgz?.ok) throw new Stop(tgz ? releaseProblem(tgz.why, src, tag) : release.installNoTarball(tag));
      if (sha(tgz.value) !== s.sha256) throw new Stop(release.installTarballNotSigned(tag));
      try {
        unpack(tgz.value, L.app, { exec: true });
      } catch (e) {
        if (e instanceof Refused) throw new Stop(release.installTarballRefused(tag, e.message));
        throw e;
      }
    }
    if (gitTreeSha(L.app) !== s.tree) throw new Stop(checkout ? release.installTreeNotCheckout(checkout, tag) : release.installTreeNotTarball(tag));
    const pinBun = bunPin(L.app);
    if (!pinBun) throw new Stop(release.installNoBunPin(tag));
    const zip = await get(d.fetch, pinBun.url, 150_000_000, 300_000);
    if (!zip.ok || sha(zip.value) !== pinBun.sha256) throw new Stop(zip.ok ? release.installBunMismatch : release.installBunNotDownloaded(pinBun.version));
    const unz = join(stage, ".bun");
    mkdirSync(unz);
    writeFileSync(join(unz, "bun.zip"), zip.value);
    if ((await d.run([DITTO, "-x", "-k", join(unz, "bun.zip"), unz], { limitMs: 120_000, maxBytes: 64_000 })).code !== 0) throw new Stop(release.installBunNotUnpacked);
    copyFileSync(join(unz, "bun-darwin-aarch64", "bun"), L.bun);
    rmSync(unz, { recursive: true, force: true });
    const gh = o.ghPaths.find((p) => existsSync(p));
    if (!gh) throw new Stop(release.installNoGh);
    mkdirSync(dirname(L.gh), { recursive: true });
    copyFileSync(realpathSync(gh), L.gh);
    const fido = o.fidoPaths.find((p) => existsSync(p));
    const sshWhy = fido ? await copyOpenssh(d.run, fido, dirname(L.keygen)) : release.installNoOpenssh;
    if (sshWhy) rmSync(dirname(L.keygen), { recursive: true, force: true });
    mkdirSync(dirname(L.wrapper), { recursive: true });
    writeFileSync(L.wrapper, wrapperText(o.root));
    writeFileSync(L.statement, files[STATEMENT]!);
    writeFileSync(L.signature, files[SIGNATURE]!);
    // The next install is checked against the keys the release pins, only when they sign it too.
    const carried = readFileSync(join(L.app, "signers", "allowed_signers"), "utf8");
    const next = !signersProblem(carried) && (await d.signed({ message: files[STATEMENT]!, signature: files[SIGNATURE]!, pinned: carried, workRoot: stage })).ok ? carried : pinned;
    const tools: Record<string, string> = { bun: shaFile(L.bun) };
    const list = (dir: string): string[] => readdirSync(dir).flatMap((n) => (lstatSync(join(dir, n)).isDirectory() ? list(join(dir, n)) : [join(dir, n)]));
    for (const f of list(join(stage, "tools")).sort()) tools[f.slice(stage.length + 1)] = shaFile(f);
    const rec: SignRecord = { v: 1, repo, tag, pinned: next, tools };
    writeFileSync(L.record, `${JSON.stringify(rec)}\n`);
    for (const f of [L.wrapper, ...Object.keys(tools).map((t) => join(stage, t))]) chmodSync(f, 0o755);
    d.out(release.installShows(tag, o.root));
    d.out(release.installRowRepo(repo));
    d.out(release.installRowTree(s.tree, tag));
    for (const f of signerPrints(pinned)) d.out(release.installRowKey(f));
    d.out(release.installRowGh(realpathSync(gh)));
    // Homebrew's OpenSSH matters only when a pinned key is on a security key.
    d.out(!sshWhy ? release.installRowOpensshCopy(realpathSync(fido!), Object.keys(tools).filter((t) => t.includes("/lib/")).length) : pinsSecurityKey(next) ? release.installRowOpensshNone(sshWhy) : release.installRowOpensshNotNeeded);
    if ((await d.ask(release.installAsk)).trim().toLowerCase() !== "yes") throw new Stop(release.installNoYes);
    // sudo reads the password from the terminal: this process lets go of it while sudo runs.
    const asRoot = () => d.run([...o.elevate, "/bin/sh", "-c", SCRIPT, "sh", stage, o.root, o.uid === 0 ? "root:wheel" : String(o.uid)], { limitMs: 600_000, maxBytes: 64_000 });
    const r = await (d.hand ? d.hand(asRoot) : asRoot());
    if (r.code !== 0) throw new Stop(release.installRootCopyFailed(r.stderr.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 120) || release.exitCode(r.code)));
    // Checked again now that no user process can change it.
    const got = ownRecord(o.root, o.uid);
    if (!got || JSON.stringify(got) !== JSON.stringify(rec)) throw new Stop(release.installRecordDiffers(o.root));
    const p = await installProblem(o.root, o.uid, d.signed, stage);
    if ("why" in p) throw new Stop(release.installRootProblem(o.root, p.why));
    d.out(release.installDone(o.root));
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(e.message.endsWith(".") ? e.message : release.installNotInstalled(e.message));
    return 1;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
