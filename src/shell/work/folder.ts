// Each item's work folder on the box, inside the folder the shell gives it: src/ (the code it runs), tmp/ (a host
// job's temporary files), log, and outputs.tar once it ends. The code goes when the item ends; the rest 7 days later (24 h for a private job, or
// once fetched), when the engine says so (W.files: remove-folder).
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { plain } from "../plain.ts";
import { say } from "../../copy/copy.ts";
import type { Procs } from "./proc.ts";

const SYS_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };

export interface Folder {
  dir: string;
  src: string;
  tmp: string;
  log: string;
  outputs: string;
}

export const folderIn = (dir: string): Folder => ({ dir, src: join(dir, "src"), tmp: join(dir, "tmp"), log: join(dir, "log"), outputs: join(dir, "outputs.tar") });

// A fresh src/: code and outputs left by an earlier try of the same item go first.
export function freshFolder(dir: string): Folder {
  const f = folderIn(dir);
  closeLog(f);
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

// Each running item's log stays open, one descriptor, so a chatty job costs one write a line, not an open, a
// write and a close. closeLog when its run ends; past LOGS_OPEN the oldest is closed, and reopens if it writes.
const logs = new Map<string, number>();
export const LOGS_OPEN = 64;

function shut(log: string): void {
  const fd = logs.get(log);
  if (fd === undefined) return;
  logs.delete(log);
  try {
    closeSync(fd);
  } catch {}
}
export const closeLog = (f: Folder) => shut(f.log);
export const openLogs = () => [...logs.keys()];
// A line goes in made plain (plain.ts), so the job can't forge a mark or put escapes in front of whoever reads it.
export function appendLog(f: Folder, line: string, mark: "" | typeof ERR | typeof NOTE = ""): void {
  try {
    let fd = logs.get(f.log);
    if (fd === undefined) {
      fd = openSync(f.log, "a", 0o600);
      logs.set(f.log, fd);
      if (logs.size > LOGS_OPEN) shut(logs.keys().next().value!);
    }
    writeSync(fd, `${mark}${plain(line)}\n`);
  } catch {
    // The folder went (removed by hand): the line still reached the stream.
    closeLog(f);
  }
}

// A host job's own folders for this run, made fresh: src/, where it runs, and tmp/, its TMPDIR. Each is checked as
// the installer's `enter` checks a folder: a real folder (no symlink), this account's, that no one else may open.
// Host jobs that run at once never share one, and both go when the job ends (dropWork). Why not, or undefined.
export function hostFolders(dir: string): string | undefined {
  const f = freshFolder(dir);
  rmSync(f.tmp, { recursive: true, force: true });
  mkdirSync(f.tmp, { mode: 0o700 });
  for (const p of [f.src, f.tmp]) {
    const s = lstatSync(p);
    if (!s.isDirectory() || s.uid !== process.getuid!() || (s.mode & 0o077) !== 0) return say("job.folder-not-private", { path: p });
  }
  return undefined;
}

// The run ended: its code and temporary files go, and its log is closed; the log and outputs stay until W.files.
export const dropWork = (f: Folder) => {
  closeLog(f);
  rmSync(f.src, { recursive: true, force: true });
  rmSync(f.tmp, { recursive: true, force: true });
};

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
  return r.ok ? undefined : `the outputs couldn't be packed: ${r.stderr.trim().slice(0, 200)}`;
}
