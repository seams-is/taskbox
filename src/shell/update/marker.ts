// The update marker: written before the swap, deleted once the new version proves itself or the old one is
// back. The agent reads it first at every start, before its state, so a new version that can't even get as
// far as its proof is swapped back by the copy of this code it carries.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface Marker {
  to: string;
  from: string;
  since: number;
  launches?: number; // starts of the new version since the swap
  back?: boolean; // swapped back before the new version proved itself
}

// A new version that starts this many times without proving itself, or is still unproved this long after
// the swap, is swapped back at its next start. The engine's own 3 minutes cover one that runs but fails.
export const MAX_LAUNCHES = 3;
export const MARKER_MS = 10 * 60_000;

export function readMarker(path: string): Marker | undefined {
  try {
    const m = JSON.parse(readFileSync(path, "utf8")) as Marker;
    return typeof m.to === "string" && typeof m.from === "string" && Number.isFinite(m.since) ? m : undefined;
  } catch {
    return undefined;
  }
}

export function writeMarker(path: string, m: Marker): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(m)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

// What a start does with the marker: go on, or swap back now and let launchd start the old version.
export function firstAct(path: string, version: string, now: number): { go: true; marker?: Marker } | { go: false; marker: Marker } {
  const m = readMarker(path);
  if (!m || m.to !== version) return { go: true, ...(m ? { marker: m } : {}) };
  const next = { ...m, launches: (m.launches ?? 0) + 1 };
  if (next.launches > MAX_LAUNCHES || now - m.since > MARKER_MS) return { go: false, marker: next };
  writeMarker(path, next);
  return { go: true, marker: next };
}
