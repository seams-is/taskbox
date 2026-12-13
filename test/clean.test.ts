// scripts/clean.sh in a world of its own: a copy of the scripts in a git repo, its own cache, temp folder and a
// stand-in Tart. It lists without --yes and changes nothing; with --yes it removes only what Workshop's scripts made.
import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./tmpclean.ts";

const REPO = join(import.meta.dir, "..");
const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["/usr/bin/git", ...a], { cwd, env: { ...process.env, ...env } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};

function world() {
  const base = tmp("workshop-clean-");
  const repo = join(base, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const f of ["clean.sh", "lib.sh"]) copyFileSync(join(REPO, "scripts", f), join(repo, "scripts", f));
  const sha = "a".repeat(64);
  writeFileSync(join(repo, "versions.json"), JSON.stringify({ bun: { version: "1", url: "https://x/bun.zip", sha256: sha }, tart: { version: "2.41.1", url: "https://x/t.tgz", sha256: "c".repeat(64) } }));
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "one");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "branch", "merged-one");
  git(repo, "checkout", "--quiet", "-b", "unmerged");
  writeFileSync(join(repo, "x"), "x");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "work");
  git(repo, "checkout", "--quiet", "main");
  mkdirSync(join(repo, "app", "build.noindex"), { recursive: true });

  const cache = join(base, "cache", "workshop-build");
  const keep = join(cache, "pins", `bun-${sha}`);
  const stale = join(cache, "pins", `bun-${"b".repeat(64)}`);
  const half = join(cache, "pins", `bun-${sha}.part.Ab12Cd`);
  const old = join(cache, `sparkle-${"d".repeat(64)}`);
  for (const d of [keep, stale, half, old]) mkdirSync(d, { recursive: true });

  const t = join(base, "tmp");
  const oldTmp = join(t, "workshop-pkg.XYZ");
  const newTmp = join(t, "workshop-app.ABC");
  const other = join(t, "someone-else");
  for (const d of [oldTmp, newTmp, other]) mkdirSync(d, { recursive: true });
  const dayAgo = (Date.now() - 2 * 86_400_000) / 1000;
  utimesSync(oldTmp, dayAgo, dayAgo);
  utimesSync(other, dayAgo, dayAgo);

  const deleted = join(base, "tart-deleted");
  const tart = join(base, "tart");
  writeFileSync(
    tart,
    `#!/bin/bash\ncase "$1" in\n  list) echo '[{"Name":"workshop-selftest-1-2-fresh","State":"stopped"},{"Name":"workshop-person-9","State":"running"},{"Name":"my-own-vm","State":"stopped"}]' ;;\n  delete) echo "$2" >> "${deleted}" ;;\nesac\n`,
  );
  chmodSync(tart, 0o755);
  const run = (...a: string[]) => {
    const r = Bun.spawnSync(["/bin/bash", join(repo, "scripts", "clean.sh"), ...a], { env: { ...process.env, HOME: base, XDG_CACHE_HOME: join(base, "cache"), TMPDIR: t, TART: tart } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  return { repo, keep, stale, half, old, oldTmp, newTmp, other, deleted, run };
}

test("clean.sh lists what Workshop's scripts left and changes nothing; --yes removes just that", () => {
  const w = world();
  const list = w.run();
  expect(list.code).toBe(0);
  for (const p of [w.stale, w.half, w.old, w.oldTmp, join(w.repo, "app", "build.noindex"), "workshop-selftest-1-2-fresh", "merged-one"]) expect(list.out).toContain(p);
  const listed = (p: string) => list.out.split("\n").some((l) => l.endsWith(`: ${p}`));
  for (const p of [w.keep, w.newTmp, w.other, "workshop-person-9", "my-own-vm", "unmerged"]) expect({ p, listed: listed(p) }).toEqual({ p, listed: false });
  expect(list.out).toContain("7 to clean: scripts/clean.sh --yes removes them");
  for (const p of [w.stale, w.half, w.old, w.oldTmp]) expect(existsSync(p)).toBe(true);
  expect(existsSync(w.deleted)).toBe(false);

  const done = w.run("--yes");
  expect(done.code).toBe(0);
  for (const p of [w.stale, w.half, w.old, w.oldTmp, join(w.repo, "app", "build.noindex")]) expect(existsSync(p)).toBe(false);
  for (const p of [w.keep, w.newTmp, w.other]) expect(existsSync(p)).toBe(true);
  expect(readFileSync(w.deleted, "utf8")).toBe("workshop-selftest-1-2-fresh\n");
  expect(git(w.repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean).sort()).toEqual(["main", "unmerged"]);
  expect(done.out).toContain("cleaned 7");
});

test("clean.sh refuses an argument it doesn't know", () => {
  expect(world().run("--force").code).toBe(2);
});
