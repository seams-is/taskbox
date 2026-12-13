// Every bound on what a paired Mac or a job can make this Mac store or hold: one place, each a name, each
// refused or cut with words that say the limit and what to do (src/copy/copy.ts). The engine's own (how many
// jobs one Mac may queue here, a VM's least memory) are in src/engine/types.ts.
import { statfsSync } from "node:fs";
import { DISK_HARD_GB } from "./host.ts";
import { say } from "../copy/copy.ts";

const MB = 1024 ** 2;
const GB = 1024 ** 3;

// A job's code, as one archive: what a Mac may send, and what a folder served from this Mac may pack to.
export const SOURCE_MAX = 2 * GB;
// Code sent ahead of jobs not placed yet, from one Mac: at most this many archives and this many bytes at once.
export const STAGED_FILES_MAX = 10;
export const STAGED_BYTES_MAX = SOURCE_MAX;
// A job's outputs, as one archive: a VM's copy stops past it, and a host job's is dropped.
export const OUTPUTS_MAX = 2 * GB;
// Each item's log: past it, one line says so and the rest is left out.
export const LOG_MAX = 10 * MB;
// What Workshop keeps of one command's stdout and stderr: the last of it.
export const KEPT_OUTPUT_MAX = 1 * MB;
// Free space Workshop never takes this Mac below by taking code or pulling an image.
export const DISK_FLOOR_GB = DISK_HARD_GB;
// An image takes up to about this many times its download on disk, once unpacked.
export const IMAGE_UNPACKED_TIMES = 2;
// Old copies of Workshop's own images are looked for once a day, and at once when the disk runs low.
export const TIDY_EVERY_MS = 24 * 60 * 60_000;

// A size as the words say it: "300 MB", "2 GB", "1.5 GB".
export const sizeText = (bytes: number) => (bytes < GB ? say("unit.mb", { n: Math.max(1, Math.round(bytes / MB)) }) : say("unit.gb", { n: Math.round((bytes / GB) * 10) / 10 }));

// Free bytes where dir is, as the file system counts them (less than Finder, which adds purgeable space), or
// undefined when it can't be read.
export function freeBytes(dir: string): number | undefined {
  try {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}
