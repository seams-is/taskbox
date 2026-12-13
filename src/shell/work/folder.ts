// Each item's work folder on the box, inside the folder the shell gives it: src/ (the code it runs), tmp/ (a host
// job's temporary files), log, and outputs.tar once it ends. The code goes when the item ends; the rest 7 days later (24 h for a private job, or
// once fetched), when the engine says so (W.files: remove-folder).
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { say } from "../../copy/copy.ts";
import { LOG_MAX, OUTPUTS_MAX, sizeText } from "../limits.ts";
import { plain } from "../plain.ts";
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

// In a host item's log, a line the command wrote to stderr starts with ERR, and Workshop's own note with NOTE:
// workshop exec keeps them apart from stdout, and every other reader gets the log without them (plainLog).
export const ERR = "\u0002";
export const NOTE = "\u0003";
export const plainLog = (text: string) => text.replace(/^[\u0002\u0003]/gm, "");

// Each running item's log stays open, one descriptor, so a chatty job costs one write a line, not an open, a
// write and a close; its size is kept beside it, so the LOG_MAX check costs no stat. closeLog when its run ends;
// past LOGS_OPEN the oldest is closed, and reopens (and reads its size) if it writes.
const logs = new Map<string, { fd: number; size: number }>();
export const LOGS_OPEN = 64;

function shut(log: string): void {
  const l = logs.get(log);
  if (l === undefined) return;
  logs.delete(log);
  try {
    closeSync(l.fd);
  } catch {}
}
export const closeLog = (f: Folder) => shut(f.log);
export const openLogs = () => [...logs.keys()];

// Who waits for a log to grow (agent.ts logWhen): told after each line written, so a follow waits on the write
// rather than asking again each second.
const waiting = new Map<string, Set<() => void>>();
export function onLog(log: string, f: () => void): () => void {
  const fs = waiting.get(log) ?? waiting.set(log, new Set()).get(log)!;
  fs.add(f);
  return () => {
    fs.delete(f);
    if (!fs.size) waiting.delete(log);
  };
}

// A line goes in made plain (plain.ts), so the job can't forge a mark or put escapes in front of whoever reads it.
// Past LOG_MAX one note says so, and later lines reach only the live stream.
export function appendLog(f: Folder, line: string, mark: "" | typeof ERR | typeof NOTE = ""): void {
  try {
    let l = logs.get(f.log);
    if (l === undefined) {
      const fd = openSync(f.log, "a", 0o600);
      l = { fd, size: fstatSync(fd).size };
      logs.set(f.log, l);
      if (logs.size > LOGS_OPEN) shut(logs.keys().next().value!);
    }
    if (l.size >= LOG_MAX) return;
    let text = `${mark}${plain(line)}\n`;
    // The last KB is kept for the note.
    const full = l.size + Buffer.byteLength(text) > LOG_MAX - 1024;
    if (full) text = `${NOTE}workshop: ${say("bounds.log-full", { max: sizeText(LOG_MAX) })}\n`;
    writeSync(l.fd, text);
    l.size = full ? LOG_MAX : l.size + Buffer.byteLength(text);
    for (const w of [...(waiting.get(f.log) ?? [])]) w();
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
  return r.ok ? undefined : say("source.archive-failed", { why: r.stderr.trim().slice(0, 200) });
}

export async function unpack(p: Procs, archive: string, into: string): Promise<string | undefined> {
  const r = await p.run({ argv: ["/usr/bin/tar", "-xf", archive, "-C", into], env: SYS_ENV, timeoutMs: 10 * 60_000 });
  return r.ok ? undefined : say("job.cant-unpack", { why: r.stderr.trim().slice(0, 200) });
}

// The outputs, as one archive. A path the work didn't make is left out quietly: every job may leave outputs, few
// do, and only someone asking for them (workshop job outputs, run --out) hears that there are none.
export async function packOutputs(p: Procs, f: Folder, paths: string[]): Promise<string | undefined> {
  const there = paths.filter((x) => existsSync(join(f.src, x)));
  if (!there.length) return undefined;
  const r = await p.run({ argv: ["/usr/bin/tar", "-cf", f.outputs, "-C", f.src, "--", ...there], env: SYS_ENV, timeoutMs: 30 * 60_000 });
  if (!r.ok) return say("job.cant-pack-outputs", { why: r.stderr.trim().slice(0, 200) });
  let size = 0;
  try {
    size = statSync(f.outputs).size;
  } catch {}
  if (size <= OUTPUTS_MAX) return undefined;
  rmSync(f.outputs, { force: true });
  return say("bounds.outputs-too-big", { max: sizeText(OUTPUTS_MAX) });
}
