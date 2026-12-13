// scripts/fetch.sh, the one way a pinned download comes in: by its sha256 in versions.json, unpacked into the cache
// in one rename, nothing half-made left behind. Run from a copy of the scripts beside a versions.json of its own,
// with a stand-in curl that writes a known tarball.
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmp } from "./tmpclean.ts";

const REPO = join(import.meta.dir, "..");

function world() {
  const root = tmp("workshop-fetch-");
  mkdirSync(join(root, "scripts"));
  for (const f of ["fetch.sh", "lib.sh"]) copyFileSync(join(REPO, "scripts", f), join(root, "scripts", f));
  // A tarball holding one file, made with the system tar.
  const src = join(root, "src");
  mkdirSync(src);
  writeFileSync(join(src, "tool"), "#!/bin/sh\necho hi\n");
  const tarball = join(root, "tool.tar.gz");
  expect(Bun.spawnSync(["/usr/bin/tar", "-czf", tarball, "-C", src, "tool"]).exitCode).toBe(0);
  const sha = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  const calls = join(root, "curl-calls");
  const curl = join(root, "curl");
  // Writes the tarball where -o says, and counts each call.
  writeFileSync(curl, `#!/bin/bash\necho x >> "${calls}"\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then cp "${tarball}" "$2"; fi; shift; done\n`);
  chmodSync(curl, 0o755);
  const pins = (sha256: string) => writeFileSync(join(root, "versions.json"), JSON.stringify({ tool: { version: "1", url: "https://example.com/tool.tar.gz", sha256 } }));
  pins(sha);
  const cache = join(root, "cache");
  const run = (name = "tool") => {
    const r = Bun.spawnSync(["/bin/bash", join(root, "scripts", "fetch.sh"), name], { env: { ...process.env, XDG_CACHE_HOME: cache, WORKSHOP_FETCH_CURL: curl } });
    return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
  };
  const curls = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);
  const pinsDir = join(cache, "workshop-build", "pins");
  return { run, curls, pins, sha, pinsDir };
}

describe("scripts/fetch.sh", () => {
  test("fetches, checks and unpacks a pin once, then answers from the cache", () => {
    const w = world();
    const a = w.run();
    expect(a.code).toBe(0);
    expect(a.out).toBe(join(w.pinsDir, `tool-${w.sha}`));
    expect(readFileSync(join(a.out, "tool"), "utf8")).toContain("echo hi");
    expect(a.err).toContain("downloading tool from https://example.com/tool.tar.gz");
    expect(w.run()).toEqual({ code: 0, out: a.out, err: "" });
    expect(w.curls()).toBe(1);
    expect(readdirSync(w.pinsDir)).toEqual([`tool-${w.sha}`]);
  });

  test("a download that doesn't match its pin isn't used, and nothing is left behind", () => {
    const w = world();
    w.pins("0".repeat(64));
    const r = w.run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("failed while checking tool against its sha256 pin");
    expect(r.err).toContain(`not the ${"0".repeat(64)} versions.json pins, so it wasn't used`);
    expect(readdirSync(w.pinsDir)).toEqual([]);
  });

  test("a name versions.json doesn't pin says which names it does", () => {
    const r = world().run("nope");
    expect(r.code).toBe(1);
    expect(r.err).toContain("versions.json has no url for nope. Use one of: tool.");
  });

  test("a failed download names the step and what to do", () => {
    const w = world();
    writeFileSync(join(w.pinsDir, "..", "..", "..", "curl"), "#!/bin/bash\necho 'curl: (6) Could not resolve host' >&2\nexit 6\n");
    const r = w.run();
    expect(r.code).toBe(6);
    expect(r.err).toContain("failed while downloading tool from https://example.com/tool.tar.gz");
    expect(r.err).toContain("Check the network, then run this again.");
    expect(readdirSync(w.pinsDir)).toEqual([]);
  });
});
