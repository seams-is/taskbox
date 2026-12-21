// One source of truth per fact, read from the tree itself: every pinned download and image in versions.json and
// nowhere else, the repo named once (release/appcast.ts REPO), docs that name only commands that exist, and every
// script failing loudly and cleaning up.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FEED, REPO } from "../release/appcast.ts";
import { CHANNEL, NAMESPACE } from "../release/channel.ts";
import { repin } from "../scripts/pin-images.ts";

const ROOT = join(import.meta.dir, "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
// The tree as checked out, without git (a VM's copy has none): what is built, fetched or installed is left out.
const SKIP = new Set(["node_modules", ".git", "build", "build.noindex", ".build"]);
const walk = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    return SKIP.has(e.name) ? [] : e.isDirectory() ? walk(rel) : [rel];
  });
// Pruned, never scanned: parallel tests create and delete temp folders under node_modules/.cache, and a scan into them throws ENOENT.
const tracked = walk("").sort();
test("the tree is read", () => expect(tracked).toContain("versions.json"));
type Pin = { version?: string; url?: string; sha256?: string };
type Image = { tag: string; image: string };
const versions = JSON.parse(read("versions.json")) as { images: Record<string, Image>; selftestImage: Image } & Record<string, unknown>;
const pins = Object.entries(versions).filter(([k]) => k !== "images" && k !== "selftestImage") as [string, Pin][];
const pin = (name: string) => versions[name] as Pin | undefined;
// Files that may name pins: tests and their fixtures quote them, versions.json is where they live, the lockfile is bun's.
const code = tracked.filter((f) => !/^(test\/|versions\.json$|bun\.lock$|THIRD_PARTY_NOTICES\.md$)/.test(f) && /\.(ts|sh|swift|yml|yaml|json|plist|md)$/.test(f));

describe("pins", () => {
  test("every download in versions.json is https and pinned by its sha256", () => {
    for (const [name, p] of pins) {
      expect({ name, url: /^https:\/\//.test(p.url ?? ""), sha: /^[0-9a-f]{64}$/.test(p.sha256 ?? "") }).toEqual({ name, url: true, sha: true });
    }
    for (const [name, i] of Object.entries({ ...versions.images, selftest: versions.selftestImage })) expect({ name, ok: /@sha256:[0-9a-f]{64}$/.test(i.image) && i.image.startsWith(i.tag.replace(/:[^:/]+$/, "@")) }).toEqual({ name, ok: true });
  });

  test("no file but versions.json pins a download or an image", () => {
    const found: string[] = [];
    for (const f of code) {
      const text = read(f);
      for (const m of text.matchAll(/\b[0-9a-f]{64}\b|@sha256:[0-9a-f]{64}|https:\/\/github\.com\/[^\s"'`]+\/releases\/download\/[^\s"'`$]*\d[^\s"'`]*/g)) found.push(`${f}: ${m[0].slice(0, 90)}`);
    }
    expect(found).toEqual([]);
  });

  test("bun's version is one: the types package follows the pin", () => {
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
    expect({ types: pkg.devDependencies["@types/bun"], linux: pin("bunLinux")?.version }).toEqual({ types: pin("bun")!.version, linux: pin("bun")!.version });
  });

  test("pin-images pins each image to its tag's digest, and says what moved", async () => {
    const d = `sha256:${"e".repeat(64)}`;
    const { images, changed } = await repin({ linux: { tag: "ghcr.io/o/ubuntu:latest", image: `ghcr.io/o/ubuntu@sha256:${"0".repeat(64)}` } }, async () => d);
    expect(images.linux!.image).toBe(`ghcr.io/o/ubuntu@${d}`);
    expect(changed).toEqual([`linux: ghcr.io/o/ubuntu@sha256:${"0".repeat(64)} -> ghcr.io/o/ubuntu@${d}`]);
  });
});

describe("the repo is named once", () => {
  test("release/appcast.ts names it, setup-github.sh the same, and every other mention is it, or the release channel", () => {
    expect(read("release/setup-github.sh")).toContain(`\nREPO=${REPO}\n`);
    expect(FEED).toBe(`https://releases.seams.is/${NAMESPACE}/appcast.xml`);
    const owner = REPO.split("/")[0]!;
    const ok = [REPO, CHANNEL];
    const stray: string[] = [];
    for (const f of code) for (const m of read(f).matchAll(new RegExp(`${owner}[^\\s"'\`<)]*`, "g"))) if (!ok.some((p) => m[0].startsWith(p))) stray.push(`${f}: ${m[0]}`);
    expect(stray).toEqual([]);
  });
});

describe("docs", () => {
  const docs = tracked.filter((f) => /^(README\.md|docs\/[^/]+\.md)$/.test(f));
  test("name only scripts that exist", () => {
    const missing: string[] = [];
    for (const f of docs) for (const m of read(f).matchAll(/\b((?:release|scripts|app)\/[A-Za-z0-9._-]+\.(?:ts|sh))\b/g)) if (!existsSync(join(ROOT, m[1]!))) missing.push(`${f}: ${m[1]}`);
    expect(missing).toEqual([]);
  });
  test("docs/develop.md gives a command for each workflow", () => {
    const d = read("docs/develop.md");
    for (const c of ["scripts/check.sh", "app/build.sh", "bun release/setup.ts", "release-on-merge.yml", "bun release/publish.ts", "bun release/rollback.ts", "scripts/clean.sh", "bun scripts/pin-images.ts"]) expect({ c, in: d.includes(c) }).toEqual({ c, in: true });
  });
});

describe("scripts", () => {
  // The self-test scripts run step after step and report each as passed or failed, so one failing step mustn't
  // end the run (set -u, and each step checked by hand); the guest ones run inside a VM's /bin/sh.
  const STEPWISE = new Set(["release/selftest.sh", "release/selftest-mac.sh", "release/selftest-guest.sh", "release/selftest-net.sh", "release/selftest-net-guest.sh", "release/selftest-person.sh"]);
  const shells = tracked.filter((f) => f.endsWith(".sh") && !f.startsWith("test/") && f !== "scripts/lib.sh");
  test("each is bash with set -euo pipefail, or a step-by-step self-test", () => {
    for (const f of shells) {
      const t = read(f);
      const strict = t.startsWith("#!/bin/bash\n") && /^set -euo pipefail$/m.test(t);
      expect({ f, ok: strict || STEPWISE.has(f) }).toEqual({ f, ok: true });
    }
  });
  test("each temp folder a script makes is removed however it ends", () => {
    for (const f of shells) {
      const t = read(f);
      for (const m of t.matchAll(/^\s*([A-Za-z_]+)=\$\(\S*mktemp -d[^\n]*\)$/gm)) expect({ f, v: m[1], removed: new RegExp(`remove_at_exit "\\$${m[1]}"|trap '[^']*rm -rf "\\$${m[1]}"`).test(t) || /trap cleanup/.test(t) }).toEqual({ f, v: m[1], removed: true });
    }
  });
});
