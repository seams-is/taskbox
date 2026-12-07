// Bytes that travel beside a signed message: a job's code going to the box, and its outputs coming back. The
// message names their size and sha256; the bytes stream to a file, hashed as they come, and are kept only if
// both match. Nothing is held whole in memory, and nothing is trusted by its path.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { SOURCE_MAX } from "./work/order.ts";

// Code sent ahead of its job waits this long for the job that takes it.
export const STAGE_MS = 60 * 60_000;
export const SHA = /^[0-9a-f]{64}$/;

export class Incoming {
  private fd: number;
  private h = createHash("sha256");
  private got = 0;
  private part: string;
  private over = false;
  constructor(readonly file: string, readonly size: number, readonly sha256: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.part = `${file}.${randomBytes(4).toString("hex")}.part`;
    this.fd = openSync(this.part, "w", 0o600);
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
    closeSync(this.fd);
    const why = this.over ? "more bytes came than the archive's size" : this.got !== this.size ? `the archive ended after ${this.got} of its ${this.size} bytes` : this.h.digest("hex") !== this.sha256 ? "the archive doesn't match its sha256" : undefined;
    if (why) rmSync(this.part, { force: true });
    else renameSync(this.part, this.file);
    return why;
  }

  abort(): void {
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

// The last lines of a file: the agent's log.
export function tailOf(file: string, lines = 100, max = 64 * 1024): string {
  try {
    const size = statSync(file).size;
    const from = Math.max(0, size - max);
    const { text } = chunkOf(file, from, max);
    const all = text.split("\n");
    if (from > 0) all.shift();
    if (all.at(-1) === "") all.pop();
    return all.slice(-lines).join("\n");
  } catch {
    return "";
  }
}
