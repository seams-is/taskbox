// Each item's work folder on the box, inside the folder the shell gives it: src/ (the code it runs), log, and
// outputs.tar once it ends. The code goes when the item ends; the rest 7 days later (24 h for a private job, or
// once fetched), when the engine says so (W.files: remove-folder).
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { say } from "../../copy/copy.ts";
import { LOG_MAX, OUTPUTS_MAX, sizeText } from "../limits.ts";
import { plain } from "../plain.ts";
import type { Procs } from "./proc.ts";

const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

export interface Folder {
  dir: string;
  src: string;
  log: string;
  outputs: string;
}

export const folderIn = (dir: string): Folder => ({ dir, src: join(dir, "src"), log: join(dir, "log"), outputs: join(dir, "outputs.tar") });

// A fresh src/: code and outputs left by an earlier try of the same item go first.
export function freshFolder(dir: string): Folder {
  const f = folderIn(dir);
  rmSync(f.src, { recursive: true, force: true });
  rmSync(f.outputs, { force: true });
  mkdirSync(f.src, { recursive: true, mode: 0o700 });
  return f;
}

// In a host item's log, a line the command wrote to stderr starts with ERR, and taskbox's own note with NOTE:
// taskbox exec keeps them apart from stdout, and every other reader gets the log without them (plainLog).
export const ERR = "\u0002";
export const NOTE = "\u0003";
export const plainLog = (text: string) => text.replace(/^[\u0002\u0003]/gm, "");

// Each log's size, as last written here, so a line costs no stat. Read afresh after a restart.
const logSizes = new Map<string, number>();

// A line goes in made plain (plain.ts), so the job can't forge a mark or put escapes in front of whoever reads it.
// Past LOG_MAX one note says so, and later lines reach only the live stream.
export function appendLog(f: Folder, line: string, mark: "" | typeof ERR | typeof NOTE = ""): void {
  let size = logSizes.get(f.log);
  if (size === undefined) {
    try {
      size = statSync(f.log).size;
    } catch {
      size = 0;
    }
  }
  if (size >= LOG_MAX) return;
  let text = `${mark}${plain(line)}\n`;
  // The last KB is kept for the note.
  const full = size + Buffer.byteLength(text) > LOG_MAX - 1024;
  if (full) text = `${NOTE}taskbox: ${say("bounds.log-full", { max: sizeText(LOG_MAX) })}\n`;
  try {
    appendFileSync(f.log, text, { mode: 0o600 });
    if (logSizes.size >= 1000) logSizes.clear();
    logSizes.set(f.log, full ? LOG_MAX : size + Buffer.byteLength(text));
  } catch {
    // The folder went (removed by hand): the line still reached the stream.
  }
}

export const dropSource = (f: Folder) => rmSync(f.src, { recursive: true, force: true });

// The submitting side: a repo at one commit, as a tar archive. Apple's git, by full path.
export async function packRepo(p: Procs, repo: string, commit: string, out: string): Promise<string | undefined> {
  const r = await p.run({ argv: ["/usr/bin/git", "-C", repo, "archive", "--format=tar", "-o", out, commit], env: SYS_ENV, timeoutMs: 10 * 60_000 });
  return r.ok ? undefined : `git archive failed: ${r.stderr.trim().slice(0, 200)}`;
}

export async function unpack(p: Procs, archive: string, into: string): Promise<string | undefined> {
  const r = await p.run({ argv: ["/usr/bin/tar", "-xf", archive, "-C", into], env: SYS_ENV, timeoutMs: 10 * 60_000 });
  return r.ok ? undefined : `the code couldn't be unpacked: ${r.stderr.trim().slice(0, 200)}`;
}

// The outputs, as one archive. A path the work didn't make is left out quietly: every job may leave outputs, few
// do, and only someone asking for them (taskbox job outputs, run --out) hears that there are none.
export async function packOutputs(p: Procs, f: Folder, paths: string[]): Promise<string | undefined> {
  const there = paths.filter((x) => existsSync(join(f.src, x)));
  if (!there.length) return undefined;
  const r = await p.run({ argv: ["/usr/bin/tar", "-cf", f.outputs, "-C", f.src, "--", ...there], env: SYS_ENV, timeoutMs: 30 * 60_000 });
  if (!r.ok) return `the outputs couldn't be packed: ${r.stderr.trim().slice(0, 200)}`;
  let size = 0;
  try {
    size = statSync(f.outputs).size;
  } catch {}
  if (size <= OUTPUTS_MAX) return undefined;
  rmSync(f.outputs, { force: true });
  return say("bounds.outputs-too-big", { max: sizeText(OUTPUTS_MAX) });
}
