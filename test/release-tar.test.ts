// What the signer reads a release with: its tarball, read with no tool, and the git tree ID of a folder.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readTar, Refused } from "../src/release/unpack.ts";
import { gitTreeSha } from "../src/release/tree.ts";
import { tmp } from "./tmpclean.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

// A ustar entry as the export writes it.
function header(name: string, size: number, type: string, over: Partial<{ magic: string; prefix: string }> = {}): Uint8Array {
  const h = new Uint8Array(512);
  const put = (off: number, text: string) => h.set(new TextEncoder().encode(text), off);
  put(0, name);
  put(100, type === "5" ? "0000755\0" : "0000644\0");
  put(108, "0000000\0");
  put(116, "0000000\0");
  put(124, `${size.toString(8).padStart(11, "0")}\0`);
  put(136, "00000000000\0");
  put(148, "        ");
  put(156, type);
  put(257, over.magic ?? "ustar\x0000");
  if (over.prefix) put(345, over.prefix);
  let sum = 0;
  for (const b of h) sum += b;
  put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}
function tgz(entries: { name: string; body?: string; type?: string; magic?: string }[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const e of entries) {
    const data = new TextEncoder().encode(e.body ?? "");
    const type = e.type ?? (e.name.endsWith("/") ? "5" : "0");
    const body = type === "0" || type === "g";
    blocks.push(header(e.name, body ? data.length : 0, type, { magic: e.magic }));
    if (body) {
      blocks.push(data);
      if (data.length % 512) blocks.push(new Uint8Array(512 - (data.length % 512)));
    }
  }
  blocks.push(new Uint8Array(1024));
  return Bun.gzipSync(new Uint8Array(Buffer.concat(blocks)));
}

describe("the tar reader", () => {
  test("refuses a bad checksum, a long name and anything that isn't gzip", () => {
    const good = tgz([{ name: "workshop/" }, { name: "workshop/a", body: "x" }]);
    expect(readTar(good).map((e) => e.path)).toEqual(["a"]);
    const raw = Bun.gunzipSync(new Uint8Array(good));
    raw[0] = 0x58; // the name changes, the checksum doesn't
    expect(() => readTar(Bun.gzipSync(raw))).toThrow(Refused);
    expect(() => readTar(new Uint8Array([1, 2, 3]))).toThrow(Refused);
    const prefixed = Buffer.concat([header("workshop/a", 0, "0", { prefix: "x" }), new Uint8Array(1024)]);
    expect(() => readTar(Bun.gzipSync(new Uint8Array(prefixed)))).toThrow(Refused);
  });

  test("git's commit-id pax header is taken first and alone; any other pax header is refused", () => {
    const pax = (t: string) => ({ name: "pax_global_header", type: "g", body: t });
    const id = `52 comment=${COMMIT}\n`;
    const files = [{ name: "workshop/" }, { name: "workshop/a", body: "x" }];
    expect(readTar(tgz([pax(id), ...files])).map((e) => e.path)).toEqual(["a"]);
    expect(readTar(tgz([pax(`76 comment=${"ab".repeat(32)}\n`), ...files])).map((e) => e.path)).toEqual(["a"]);
    for (const t of [`25 path=workshop/evil\n`, `${id}25 path=workshop/evil\n`, `53 comment=${COMMIT}\n`, `52 comment=${COMMIT.toUpperCase()}\n`]) expect(() => readTar(tgz([pax(t), ...files]))).toThrow(Refused);
    expect(() => readTar(tgz([...files, pax(id)]))).toThrow(Refused);
    expect(() => readTar(tgz([pax(id), pax(id), ...files]))).toThrow(Refused);
  });

  test("dotfiles are taken; . and .. aren't", () => {
    expect(readTar(tgz([{ name: "workshop/" }, { name: "workshop/.github/" }, { name: "workshop/.github/ci.yml", body: "x" }, { name: "workshop/.gitignore", body: "x" }])).map((e) => e.path)).toEqual([".github/", ".github/ci.yml", ".gitignore"].map((p) => p.replace(/\/$/, "")));
    for (const name of ["workshop/./x", "workshop/../x", "workshop/a/../x", "workshop/-x"]) expect(() => readTar(tgz([{ name, body: "x" }]))).toThrow(Refused);
  });

  // A repo of its own, so it reads anywhere, a copy of this one without .git too (as a test VM gets it).
  test.serial("a real git archive of a commit reads", () => {
    const dir = tmp("workshop-archive-");
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    const git = (...a: string[]) => Bun.spawnSync(["/usr/bin/git", "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: dir });
    for (const a of [["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "a commit"]]) expect(git(...a).exitCode).toBe(0);
    const tar = git("archive", "--format=tar", "--prefix=workshop/", "HEAD");
    expect(tar.exitCode).toBe(0);
    expect(readTar(Bun.gzipSync(new Uint8Array(tar.stdout))).map((e) => e.path).sort()).toEqual([".gitignore", "package.json"]);
  }, 30_000);

});

describe("the tree", () => {
  test.serial("is git's tree ID of the files, with the executable bit", () => {
    const dir = tmp("workshop-tree-");
    writeFileSync(join(dir, "a.txt"), "hello\n");
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "b", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const ours = gitTreeSha(dir);
    // git's own tree ID for the same files.
    const r = Bun.spawnSync(["/bin/sh", "-c", `cd ${dir} && git init -q && git add -A && git write-tree`]);
    expect(ours).toBe(r.stdout.toString().trim());
  });
});
