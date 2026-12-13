// The CLI's side of a job's code: the repo the command is run in, at HEAD, or a folder, packed as one tar
// archive in a temp folder, with its size and sha256; and outputs unpacked where the person asked. Apple's
// git and tar, by full path.
import { lstatSync, mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { say } from "../copy/copy.ts";
import type { Runner } from "./run.ts";
import { hashFile, SOURCE_MAX } from "./work/order.ts";

export const GIT = "/usr/bin/git";
export const TAR = "/usr/bin/tar";

export interface Packed {
  file: string;
  size: number;
  sha256: string;
  commit?: string;
  what: string; // said to the person: what is sent
  drop(): void; // the temp archive goes
}

// The code: dir as it is, or the repo cwd is in at HEAD; undefined when cwd is in no repo and no dir is named.
export async function pack(run: Runner, cwd: string, dir?: string): Promise<Packed | { why: string } | undefined> {
  const tmp = mkdtempSync(join(tmpdir(), "workshop-code-"));
  const file = join(tmp, "code.tar");
  const drop = () => rmSync(tmp, { recursive: true, force: true });
  const fail = (why: string) => (drop(), { why });
  let commit: string | undefined;
  let what: string;
  if (dir !== undefined) {
    const d = resolve(cwd, dir);
    try {
      if (!statSync(d).isDirectory()) return fail(say("source.not-folder", { dir }));
    } catch {
      return fail(say("source.not-folder", { dir }));
    }
    const r = await run([TAR, "-cf", file, "-C", d, "."], { limitMs: 30 * 60_000, maxBytes: 64_000 });
    if (r.code !== 0) return fail(say("source.cant-pack", { dir: d, why: r.stderr.trim().slice(0, 200) }));
    what = say("source.folder", { dir: d });
  } else {
    const top = await run([GIT, "-C", cwd, "rev-parse", "--show-toplevel"], { limitMs: 30_000, maxBytes: 64_000 });
    if (top.code !== 0) return drop(), undefined;
    const root = top.stdout.trim();
    const head = await run([GIT, "-C", root, "rev-parse", "HEAD"], { limitMs: 30_000, maxBytes: 64_000 });
    if (head.code !== 0) return fail(say("source.no-commit", { root }));
    commit = head.stdout.trim();
    const r = await run([GIT, "-C", root, "archive", "--format=tar", "-o", file, commit], { limitMs: 30 * 60_000, maxBytes: 64_000 });
    if (r.code !== 0) return fail(say("source.archive-failed", { why: r.stderr.trim().slice(0, 200) }));
    const dirty = await run([GIT, "-C", root, "status", "--porcelain", "--untracked-files=no"], { limitMs: 60_000, maxBytes: 64_000 });
    what = say(dirty.code === 0 && dirty.stdout.trim() ? "source.repo-dirty" : "source.repo", { root, commit: commit.slice(0, 12) });
  }
  const h = await hashFile(file);
  if (h.size > SOURCE_MAX) return fail(say("source.too-big", { size: Math.ceil(h.size / 1024 ** 2), max: SOURCE_MAX / 1024 ** 3 }));
  return { file, ...h, ...(commit ? { commit } : {}), what: say("source.what", { what, size: mb(h.size) }), drop };
}

const mb = (n: number) => (n < 1024 ** 2 ? say("unit.kb", { n: Math.max(1, Math.round(n / 1024)) }) : say("unit.mb", { n: (n / 1024 ** 2).toFixed(1) }));

// Outputs into dir: the archive holds out/..., and what is inside out/ lands in dir. A file already there stops
// it before anything is written, named, unless force; and tar's -k keeps any that appears meanwhile.
export async function unpackInto(run: Runner, archive: string, dir: string, force = false): Promise<string | undefined> {
  if (!force) {
    let there: string | undefined;
    const l = await run([TAR, "-tf", archive], {
      limitMs: 10 * 60_000,
      maxBytes: 64_000,
      onLine: (entry) => {
        const rel = entry.split("/").slice(1).join("/");
        if (there || !rel || rel.endsWith("/")) return;
        try {
          if (!lstatSync(join(dir, rel)).isDirectory()) there = join(dir, rel);
        } catch {}
      },
    });
    if (l.code !== 0) return say("source.outputs-unread", { why: l.stderr.trim().slice(0, 200) });
    if (there) return say("out.exists", { file: there });
  }
  mkdirSync(dir, { recursive: true });
  const r = await run([TAR, force ? "-xf" : "-xkf", archive, "-C", dir, "--strip-components", "1"], { limitMs: 30 * 60_000, maxBytes: 64_000 });
  return r.code === 0 ? undefined : say("source.outputs-unpack", { dir, why: r.stderr.trim().slice(0, 200) });
}
