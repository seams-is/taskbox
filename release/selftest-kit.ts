// The VM self-test's kit: bun release/selftest-kit.ts VERSION OUT. From the release run's own output it collects two
// pkgs, as Macs get them: the candidate's (the draft the release run left, notarized by CI) and the newest published
// release below it. Nothing is built or signed here: no key of any kind is made or used. gh, logged in as for
// publish.ts, reads both from GitHub; the Mac under test takes them as they are.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareVersions, parseVersion, pkgName } from "../src/release.ts";

// The newest published release below the candidate, by its tag, among those that ship an app in a pkg (4 and later).
export function lastGood(tags: string[], candidate: string): string | undefined {
  return tags
    .filter((t) => t.startsWith("v"))
    .map((t) => t.slice(1))
    .filter((v) => (parseVersion(v)?.major ?? 0) >= 4 && compareVersions(v, candidate) < 0)
    .sort(compareVersions)
    .at(-1);
}

function gh(args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || String(r.error ?? "")).trim().slice(0, 300) || `exit ${r.status}`}. Check gh auth status (the same login as bun release/publish.ts), then run the self-test again`);
  return r.stdout;
}

// One release's pkg, downloaded into dir (a draft too: gh reads it with the repo's login).
function download(version: string, dir: string): void {
  mkdirSync(dir, { recursive: true });
  try {
    gh(["release", "download", `v${version}`, "--dir", dir, "--pattern", pkgName(version), "--clobber"]);
  } catch (e) {
    throw new Error(`v${version}'s pkg couldn't be downloaded: ${(e as Error).message}`);
  }
}

function main(): number {
  const [version, out] = process.argv.slice(2);
  if (!version || !out || !parseVersion(version)) {
    console.error("usage: bun release/selftest-kit.ts VERSION OUT");
    return 2;
  }
  const tags = (JSON.parse(gh(["release", "list", "--exclude-drafts", "--limit", "100", "--json", "tagName"])) as { tagName: string }[]).map((r) => r.tagName);
  const from = lastGood(tags, version);
  if (!from) throw new Error(`no published release of 4.0.0 or later below ${version} to upgrade from`);
  download(version, join(out, "app", "candidate"));
  download(from, join(out, "app", "lastgood"));
  writeFileSync(join(out, "versions"), `${version} ${from}\n`);
  console.log(`done: collected the pkgs of v${version} (the candidate's draft) and v${from}, as the release run built, signed and notarized them`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (e) {
    console.error(`failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
