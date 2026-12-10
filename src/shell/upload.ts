// Bytes that travel beside a signed message: a job's code going to the box, and its outputs coming back. The
// message names their size and sha256; the bytes stream to a file, hashed as they come, and are kept only if
// both match. Nothing is held whole in memory, and nothing is trusted by its path.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { say } from "../copy/copy.ts";
import { DISK_FLOOR_GB, freeBytes, sizeText, SOURCE_MAX, STAGED_BYTES_MAX, STAGED_FILES_MAX } from "./limits.ts";

// Code sent ahead of its job waits this long for the job that takes it.
export const STAGE_MS = 60 * 60_000;
export const SHA = /^[0-9a-f]{64}$/;

// Archives still coming, by the folder they go to: counted against that Mac's share before they land.
const coming = new Map<string, { files: number; bytes: number }>();
const count = (dir: string, files: number, bytes: number) => {
  const c = coming.get(dir) ?? { files: 0, bytes: 0 };
  const n = { files: c.files + files, bytes: c.bytes + bytes };
  if (n.files <= 0) coming.delete(dir);
  else coming.set(dir, n);
};

export class Incoming {
  private fd: number;
  private h = createHash("sha256");
  private got = 0;
  private part: string;
  private over = false;
  private ended = false;
  constructor(readonly file: string, readonly size: number, readonly sha256: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.part = `${file}.${randomBytes(4).toString("hex")}.part`;
    this.fd = openSync(this.part, "w", 0o600);
    count(dirname(file), 1, size);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    count(dirname(this.file), -1, -this.size);
  }

  // Written at once, so a sender faster than the disk waits on the socket rather than in memory.
  write(b: Uint8Array): void {
    if (this.over) return;
    if (this.got + b.length > this.size) {
      this.over = true;
      return;
    }
    writeSync(this.fd, b);
    this.h.update(b);
    this.got += b.length;
  }

  get done(): boolean {
    return this.over || this.got === this.size;
  }

  // The file in place, or why not (and nothing is left behind).
  finish(): string | undefined {
    this.end();
    closeSync(this.fd);
    const why = this.over ? "more bytes came than the archive's size" : this.got !== this.size ? `the archive ended after ${this.got} of its ${this.size} bytes` : this.h.digest("hex") !== this.sha256 ? "the archive doesn't match its sha256" : undefined;
    if (why) rmSync(this.part, { force: true });
    else renameSync(this.part, this.file);
    return why;
  }

  abort(): void {
    this.end();
    try {
      closeSync(this.fd);
    } catch {}
    rmSync(this.part, { force: true });
  }
}

// Why size and sha256 can't name an archive taskbox takes, or undefined.
export const archiveProblem = (size: unknown, sha256: unknown): string | undefined =>
  typeof size !== "number" || !Number.isInteger(size) || size < 1 ? "an archive's size is a whole number of bytes"
  : size > SOURCE_MAX ? `the archive is ${Math.ceil(size / 1024 ** 2)} MB, over taskbox's ${SOURCE_MAX / 1024 ** 3} GB`
  : typeof sha256 !== "string" || !SHA.test(sha256) ? "an archive's sha256 is 64 hex digits"
  : undefined;

// Why code of this size can't be staged at file now, or undefined. From a paired Mac (peer), its archives
// waiting here (landed and still coming, the same archive again aside) stay within STAGED_FILES_MAX and
// STAGED_BYTES_MAX; from anyone, taking it leaves at least DISK_FLOOR_GB free where it lands.
export function stagingProblem(file: string, size: number, o: { me: string; peer?: string; free?: number }): string | undefined {
  const dir = dirname(file);
  if (o.peer) {
    const c = coming.get(dir) ?? { files: 0, bytes: 0 };
    let { files, bytes } = c;
    try {
      for (const f of readdirSync(dir, { withFileTypes: true }))
        if (f.isFile() && f.name.endsWith(".tar") && join(dir, f.name) !== file) {
          files++;
          bytes += statSync(join(dir, f.name)).size;
        }
    } catch {}
    if (files + 1 > STAGED_FILES_MAX || bytes + size > STAGED_BYTES_MAX)
      return say("bounds.staged-full", { peer: o.peer, me: o.me, held: sizeText(bytes), files: STAGED_FILES_MAX, max: sizeText(STAGED_BYTES_MAX) });
  }
  const free = o.free ?? freeBytes(nearest(dir));
  if (free !== undefined && free - size < DISK_FLOOR_GB * 1e9) return say("bounds.no-room-code", { me: o.me, free: sizeText(Math.max(0, free)), size: sizeText(size), floor: `${DISK_FLOOR_GB} GB` });
  return undefined;
}

// dir, or the nearest folder above it that is there.
function nearest(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    try {
      statSync(d);
      return d;
    } catch {
      if (dirname(d) === d) return d;
    }
  }
}

// Files under dir (and one folder down) older than STAGE_MS go: code no job came for, outputs already fetched.
export function sweep(dir: string, now: number, depth = 1): void {
  let all;
  try {
    all = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const f of all) {
    const p = join(dir, f.name);
    if (f.isDirectory() && depth > 0) sweep(p, now, depth - 1);
    else if (f.isFile() && now - statSync(p).mtimeMs > STAGE_MS) rmSync(p, { force: true });
  }
}

// Up to max bytes of a file from offset, ending at a line's end where it can: an item's log, read in turns.
export function chunkOf(file: string, offset: number, max = 64 * 1024): { text: string; offset: number } {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { text: "", offset };
  }
  try {
    const b = Buffer.alloc(max);
    const n = readSync(fd, b, 0, max, offset);
    let end = n;
    if (n === max) {
      const nl = b.subarray(0, n).lastIndexOf(10);
      if (nl >= 0) end = nl + 1;
    }
    return { text: b.subarray(0, end).toString("utf8"), offset: offset + end };
  } finally {
    closeSync(fd);
  }
}
