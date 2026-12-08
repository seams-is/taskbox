// The upgrade test's old release: bun release/selftest-upgrade.ts old [VERSION] OUT. It downloads the published
// app release VERSION (by default the newest) into OUT and checks it as the updater does (checkRelease: the
// statement's signature against the release keys this checkout carries, the pkg's hash, the Developer ID team, the
// app's version). The last line is "VERSION PKG". release/selftest-upgrade.sh runs it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, parseStatement, pkgName, RELEASE_TAG, SIGNATURE, STATEMENT } from "../src/release.ts";
import { REVOKES } from "../src/release/revokes.ts";
import { get } from "../src/shell/fetch.ts";
import { realRun } from "../src/shell/run.ts";
import { TEAM } from "../src/shell/update/app.ts";
import { checkRelease, download, RELEASES_REPO } from "../src/shell/update/release.ts";

type Listed = { tag_name?: unknown; draft?: unknown; assets?: unknown };

// The newest published release that carries an app release's four files.
export function newestAppRelease(releases: Listed[]): string | undefined {
  const has = (r: Listed, v: string) => {
    const names = new Set((Array.isArray(r.assets) ? r.assets : []).map((a: { name?: unknown }) => a?.name));
    return [STATEMENT, SIGNATURE, REVOKES, pkgName(v)].every((n) => names.has(n));
  };
  return releases
    .filter((r) => r.draft === false && typeof r.tag_name === "string" && RELEASE_TAG.test(r.tag_name) && has(r, r.tag_name.slice(1)))
    .map((r) => (r.tag_name as string).slice(1))
    .sort(compareVersions)
    .at(-1);
}

// The version the updater would be updating from, for checkRelease: the oldest the release takes.
export const checkedFrom = (s: { version: string; minFrom: string } | undefined): string | undefined => (s && compareVersions(s.minFrom, s.version) < 0 ? s.minFrom : undefined);

async function old(want: string | undefined, out: string): Promise<string> {
  const fetch = (u: string, i: RequestInit) => globalThis.fetch(u, i);
  let version = want?.replace(/^v/, "");
  if (!version) {
    const list = await get(fetch, `https://api.github.com/repos/${RELEASES_REPO}/releases?per_page=50`, 8_000_000, 30_000);
    if (!list.ok) throw new Error(`GitHub's list of ${RELEASES_REPO}'s releases couldn't be read (${list.why})`);
    version = newestAppRelease(JSON.parse(new TextDecoder().decode(list.value)) as Listed[]);
    if (!version) throw new Error(`${RELEASES_REPO} has no published app release (one with ${STATEMENT}, its signature and a pkg)`);
  }
  mkdirSync(out, { recursive: true });
  const got = await download({ fetch, work: out, installed: version, want: version });
  if (!got.ok) throw new Error(got.why);
  const from = checkedFrom(parseStatement(readFileSync(join(got.folder, STATEMENT), "utf8")));
  if (!from) throw new Error(`v${version}'s statement names no older release it updates from, so it can't be checked as the updater checks it`);
  const repo = join(import.meta.dir, "..");
  // root: an empty folder, so the check reads nothing of this Mac's own install.
  const root = mkdtempSync(join(tmpdir(), "taskbox-upgrade-root-"));
  try {
    const c = await checkRelease({ run: realRun, pinned: readFileSync(join(repo, "signers/allowed_signers"), "utf8"), team: TEAM, work: join(out, "check"), root }, got.folder, from);
    if (!c.ok) throw new Error(`v${version} from GitHub didn't pass the updater's checks: ${c.why}`);
    rmSync(c.incoming, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return `${version} ${join(got.folder, pkgName(version))}`;
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const out = args.at(-1);
  if (cmd !== "old" || !out || args.length > 2) {
    console.error("usage: bun release/selftest-upgrade.ts old [VERSION] OUT");
    process.exit(2);
  }
  old(args.length === 2 ? args[0] : undefined, out).then(
    (line) => (console.log(line), process.exit(0)),
    (e: Error) => (console.error(`failed: ${e.message}`), process.exit(1)),
  );
}
