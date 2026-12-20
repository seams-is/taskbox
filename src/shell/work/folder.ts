// Each item's work folder on the box, inside the folder the shell gives it: src/ (the code a VM job gets), log, and
// outputs.tar once it ends. A host job's code is in the host-work account's home instead (host.ts). The code goes
// when the item ends; the rest 7 days later (24 h for a private job, or once fetched), when the engine says so
// (W.files: remove-folder).
import { closeSync, fstatSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { say } from "../../copy/copy.ts";
import { LOG_MAX, sizeText } from "../limits.ts";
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
    if (full) text = `${NOTE}taskbox: ${say("bounds.log-full", { max: sizeText(LOG_MAX) })}\n`;
    writeSync(l.fd, text);
    l.size = full ? LOG_MAX : l.size + Buffer.byteLength(text);
    for (const w of [...(waiting.get(f.log) ?? [])]) w();
  } catch {
    // The folder went (removed by hand): the line still reached the stream.
    closeLog(f);
  }
}

// The submitting side: a repo at one commit, as a tar archive. Apple's git, by full path.
export async function packRepo(p: Procs, repo: string, commit: string, out: string): Promise<string | undefined> {
  const r = await p.run({ argv: ["/usr/bin/git", "-C", repo, "archive", "--format=tar", "-o", out, commit], env: SYS_ENV, timeoutMs: 10 * 60_000 });
  return r.ok ? undefined : say("source.archive-failed", { why: r.stderr.trim().slice(0, 200) });
}
