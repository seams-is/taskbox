// The VM self-test's kit: bun release/selftest-kit.ts VERSION OUT. From this checkout's git tags it builds
// two releases, the candidate and the last published release below it, exactly as the release workflow
// does (each release's own draft.ts and revokes.ts), with one change: signers/allowed_signers holds a key
// made for this run only, which signs both statements. The VM trusts that key and nothing else, so no
// real release key is needed and none is used. The key's private half lives only in memory.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, NAMESPACE, parseVersion, RELEASE_APP } from "../src/release.ts";
import { keyPair, sshsig } from "../test/sshsig.ts";
import { signRelease } from "./appkit.ts";
import { pkgName } from "../src/shell/update/release.ts";

export type Key = ReturnType<typeof keyPair>;
export const newKey = (): Key => keyPair({ app: RELEASE_APP });
export const signersText = (k: Key) => `# The VM self-test's key: made for one run, never kept, trusted only inside its VM.\n${k.line}`;

function run(cmd: string, args: string[], o: { cwd?: string; env?: Record<string, string>; input?: string | Buffer } = {}): string {
  const r = spawnSync(cmd, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, input: o.input, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} failed: ${String(r.stderr ?? "").trim().slice(0, 300) || `exit ${r.status}`}`);
  return r.stdout.toString();
}
const git = (repo: string, args: string[], o: { env?: Record<string, string>; input?: string } = {}) => run("/usr/bin/git", ["-C", repo, ...args], o).trim();

// The newest published release below the candidate, from the public releases list (no token).
export function lastGood(releases: { tag_name?: unknown; draft?: unknown }[], candidate: string): string | undefined {
  const versions = releases
    .filter((r) => r.draft === false && typeof r.tag_name === "string" && r.tag_name.startsWith("v"))
    .map((r) => (r.tag_name as string).slice(1))
    .filter((v) => parseVersion(v) && compareVersions(v, candidate) < 0)
    .sort(compareVersions);
  return versions.at(-1);
}

export function repoSlug(url: string): string | undefined {
  return /github\.com[:/]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
}

// The commit's tree with only signers/allowed_signers changed, written as git writes any tree.
function treeWithKey(repo: string, commit: string, key: Key, work: string): string {
  const index = { GIT_INDEX_FILE: join(work, "index") };
  git(repo, ["read-tree", commit], { env: index });
  const blob = git(repo, ["hash-object", "-w", "--stdin"], { input: signersText(key) });
  git(repo, ["update-index", "--cacheinfo", `100644,${blob},signers/allowed_signers`], { env: index });
  return git(repo, ["write-tree"], { env: index });
}

const commitOf = (repo: string, ref: string) => {
  try {
    return git(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    throw new Error(`${ref} isn't in ${repo}: fetch it (git fetch origin tag ${ref}), then run the self-test again`);
  }
};

// From v4 on a release is Taskbox.app in a pkg: OUT holds statement.json, its signature, the revoke list and the
// pkg, as the updater takes them. The app and the pkg are built from ref's tree, as a release builds them
// (app/build.sh, release/pkg.sh), ad hoc and unsigned, with the run's key as the signers, no team and the version
// set to version, so a stand-in for an older release can be built from the candidate's own tree.
export function buildAppRelease(repo: string, ref: string, version: string, key: Key, out: string): void {
  const work = mkdtempSync(join(tmpdir(), "taskbox-appkit-"));
  try {
    const tree = treeWithKey(repo, commitOf(repo, ref), key, work);
    const src = join(work, "src");
    mkdirSync(src);
    const tar = spawnSync("/usr/bin/git", ["-C", repo, "archive", "--format=tar", tree], { maxBuffer: 1 << 30 });
    if (tar.status !== 0) throw new Error(`git archive failed for ${ref}`);
    run("/usr/bin/tar", ["-xf", "-", "-C", src], { input: tar.stdout });
    const service = join(src, "src/shell/service.ts");
    const text = readFileSync(service, "utf8");
    const set = text.replace(/export const SHELL_VERSION = "[^"]*";/, `export const SHELL_VERSION = "${version}";`);
    if (set === text && !text.includes(`SHELL_VERSION = "${version}"`)) throw new Error(`${ref} has no SHELL_VERSION in src/shell/service.ts, so it isn't an app release`);
    writeFileSync(service, set);
    // Its app is signed ad hoc, so it pins no Developer ID team, as a build that isn't a release doesn't.
    const app = join(src, "src/shell/update/app.ts");
    if (existsSync(app)) writeFileSync(app, readFileSync(app, "utf8").replace(/^export const TEAM = "[^"]*";$/m, 'export const TEAM = "";'));
    // The tree's own build: no IDENTITY or INSTALLER, so the app is signed ad hoc and the pkg left unsigned.
    const env = { BUN: process.execPath, IDENTITY: "", INSTALLER: "", KIND: "release" };
    run("/bin/bash", [join(src, "app/build.sh")], { cwd: src, env });
    mkdirSync(out, { recursive: true });
    // Where that tree's app/build.sh puts it: app/build.noindex, or app/build before it.
    const built = ["app/build.noindex/Taskbox.app", "app/build/Taskbox.app"].map((p) => join(src, p)).find((p) => existsSync(p))!;
    run("/bin/sh", [join(src, "release/pkg.sh"), built, out], { cwd: src, env });
    signRelease(key, version, join(out, pkgName(version)));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// The release an app upgrade starts from: the newest published app release below the candidate, else a
// stand-in a step below it, built from the candidate's own tree (the first app release has none before it).
export function standIn(candidate: string): string {
  const v = parseVersion(candidate)!;
  return v.major > 0 ? `${v.major - 1}.999.0` : "0.0.0";
}

// One release in OUT/NAME: the folder install.sh takes (statement.json, statement.json.sig, the tarball,
// the revoke list, taskbox.json from the release's own example and its commit), plus settings-repo.
// ref: the commit to build, by default the version's tag.
export function buildRelease(repo: string, version: string, key: Key, out: string, ref = `v${version}`): { commit: string; tree: string } {
  const commit = commitOf(repo, ref);
  const work = mkdtempSync(join(tmpdir(), "taskbox-kit-"));
  try {
    const tree = treeWithKey(repo, commit, key, work);
    mkdirSync(out, { recursive: true });
    const tarball = join(out, `taskbox-v${version}.tar.gz`);
    const tar = spawnSync("/usr/bin/git", ["-C", repo, "archive", "--format=tar", "--prefix=taskbox/", tree], { maxBuffer: 1 << 30 });
    if (tar.status !== 0) throw new Error(`git archive failed for v${version}`);
    writeFileSync(tarball, spawnSync("/usr/bin/gzip", ["-n", "-9"], { input: tar.stdout, maxBuffer: 1 << 30 }).stdout);
    // The release's own statement and revoke list tools, from its own tree, as the release workflow runs them.
    const src = join(work, "src");
    mkdirSync(src);
    run("/usr/bin/tar", ["-xzf", tarball, "-C", src, "--strip-components", "1"]);
    const revokes = join(out, "signers-revokes.json");
    writeFileSync(revokes, run(process.execPath, ["--no-install", join(src, "release/revokes.ts")], { cwd: src }));
    const at = new Date(Number(git(repo, ["show", "-s", "--format=%ct", commit])) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const statement = run(process.execPath, ["--no-install", join(src, "release/draft.ts"), version, commit, tree, tarball, "1", at, "VM self-test build", revokes], { cwd: src });
    writeFileSync(join(out, "statement.json"), statement);
    writeFileSync(join(out, "statement.json.sig"), sshsig(key, new TextEncoder().encode(statement), { namespace: NAMESPACE, flags: 0x05 }));
    // Settings: the release's own example, as a box's settings repo would hold them.
    const example = JSON.parse(readFileSync(join(src, "taskbox.example.json"), "utf8")) as { org?: unknown; repo?: unknown };
    writeFileSync(join(out, "taskbox.json"), readFileSync(join(src, "taskbox.example.json")));
    writeFileSync(join(out, "taskbox.json.commit"), `${commit}\n`);
    writeFileSync(join(out, "settings-repo"), `${String(example.org)}/${String(example.repo)}\n`);
    return { commit, tree };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const [version, out, ref = `v${process.argv[2]}`] = process.argv.slice(2);
  if (!version || !out || !parseVersion(version)) {
    console.error("usage: bun release/selftest-kit.ts VERSION OUT [REF]");
    return 2;
  }
  const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const slug = repoSlug(git(repo, ["remote", "get-url", "origin"]));
  if (!slug) throw new Error("this checkout's origin isn't a GitHub repo, so the last published release can't be found");
  const res = await fetch(`https://api.github.com/repos/${slug}/releases?per_page=100`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "taskbox-selftest" } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${slug}'s releases`);
  const from = lastGood((await res.json()) as { tag_name?: unknown; draft?: unknown }[], version);
  if (!from) throw new Error(`${slug} has no published release below ${version} to upgrade from`);
  const key = newKey();
  // The move from v3 (scenario 5) installs the newest v3 release with its own install.sh.
  buildRelease(repo, from, key, join(out, "lastgood"));
  // The app upgrade (scenarios 2 and 3): from an app release below the candidate, to the candidate's app.
  const appFrom = (parseVersion(from)?.major ?? 0) >= 4 ? from : standIn(version);
  buildAppRelease(repo, ref, version, key, join(out, "app", "candidate"));
  buildAppRelease(repo, appFrom === from ? `v${from}` : ref, appFrom, key, join(out, "app", "lastgood"));
  writeFileSync(join(out, "versions"), `${version} ${from} ${appFrom}\n`);
  console.log(`done: built v${from} and the apps v${version} and v${appFrom}${appFrom === from ? "" : " (a stand-in built from the candidate)"}, signed with a key made for this run`);
  return 0;
}

if (import.meta.main) {
  main().then(
    (c) => process.exit(c),
    (e: Error) => {
      console.error(`failed: ${e.message}`);
      process.exit(1);
    },
  );
}
