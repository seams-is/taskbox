// What every user on the box may read, in /opt/taskbox-state/<project>: copies the loop writes beside the service's own files, which only the service can read.
// Copies hold nothing secret: no key, token or runner config. Every string is cleaned, and the service's folder never appears in one.
// A reader trusts the folder only when it and every file in it are the service's alone and not links.
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { join } from "node:path";
import type { Paths } from "./config.ts";
import { common } from "./copy/index.ts";
import { clean } from "./progress.ts";

const FILES = { loopState: "loop-state.json", pull: "pull.json", pullLinux: "pull-linux.json", log: "loop.log" } as const;
type SharedKey = keyof typeof FILES;

export function sharedPaths(p: Paths): Paths {
  return { ...p, loopState: join(p.shared, FILES.loopState), pull: join(p.shared, FILES.pull), pullLinux: join(p.shared, FILES.pullLinux), log: join(p.shared, FILES.log) };
}

export function scrubText(s: string, serviceHome: string): string {
  return clean(s.split(serviceHome).join(common.serviceFolder))
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, common.redacted)
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, common.redacted)
    .replace(/tskey-[A-Za-z0-9-]{10,}/g, common.redacted)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, common.redacted)
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, common.redacted);
}

const COPIED: Record<Exclude<SharedKey, "log">, string[] | undefined> = {
  loopState: ["slot", "slotAt", "job", "lastJob", "lastJobResult", "lastCheck", "failed", "image", "cleanup", "cleanupAt", "waitingFor", "failing", "vmStartGuard", "hostToVM", "guardClosed", "vmSize", "beside", "vmKind", "kindPaused", "kindChoice", "linuxProof", "slots", "slotCount", "why", "gaveWay", "gaveWayLog", "github", "beatGraceMs", "imageBroken", "selfRestartCount", "selfRestartSince", "clockUnread", "tools"],
  pull: undefined,
  pullLinux: undefined,
};
// Each slot's copy keeps the fields the screens read: never its runner's name or labels.
const SLOT_COPIED = ["slot", "slotAt", "job", "vmKind", "vmSize", "beside", "waitingFor", "why", "beat"];
const pickSlots = (v: unknown): unknown =>
  !v || typeof v !== "object" || Array.isArray(v) ? undefined : Object.fromEntries(Object.entries(v).filter(([k, x]) => /^[1-9]$/.test(k) && x && typeof x === "object").map(([k, x]) => [k, pick(x, SLOT_COPIED)]));
const pick = (v: unknown, keys: string[] | undefined): unknown =>
  !keys || !v || typeof v !== "object" ? v : Object.fromEntries(Object.entries(v).filter(([k]) => keys.includes(k)).map(([k, x]) => [k, k === "slots" && keys !== SLOT_COPIED ? pickSlots(x) : x]));

export function scrub(v: unknown, serviceHome: string): unknown {
  if (typeof v === "string") return scrubText(v, serviceHome);
  if (Array.isArray(v)) return v.map((x) => scrub(x, serviceHome));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k, serviceHome), scrub(x, serviceHome)]));
  return v;
}

export function mirrorJson(p: Paths, key: Exclude<SharedKey, "log">, value: unknown | null): void {
  const file = join(p.shared, FILES[key]);
  try {
    if (value === null) {
      rmSync(file, { force: true });
      return;
    }
    writeWhole(file, JSON.stringify(scrub(pick(value, COPIED[key]), p.serviceHome)));
  } catch {}
}

// Every copy is written whole and renamed into place, readable by every user whatever the service's umask.
// A hard link someone else made to an old copy is left pointing at a file nobody reads.
function writeWhole(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text, { mode: 0o644 });
  chmodSync(`${file}.tmp`, 0o644);
  renameSync(`${file}.tmp`, file);
}

// The writer's own read of its copy: no link followed and a plain file, with any number of names,
// so a hard link someone else made can't wipe what the copy keeps.
function ownTail(file: string, maxBytes: number): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return "";
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return "";
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, st.size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export const LOG_COPY_BYTES = 256_000;
export function mirrorLogLine(p: Paths, line: string): void {
  const file = join(p.shared, FILES.log);
  try {
    const kept = ownTail(file, LOG_COPY_BYTES).split("\n").filter(Boolean);
    if (kept.join("\n").length >= LOG_COPY_BYTES) kept.shift();
    writeWhole(file, `${[...kept, scrubText(line, p.serviceHome)].join("\n")}\n`);
  } catch {}
}

// Each file there must be the service's, not links, writable by the service only, in a parent that is root's alone.
export function sharedProblem(p: Paths, serviceUid: number | undefined, rootUid = 0): string | undefined {
  if (serviceUid === undefined) return common.sharedNoServiceAccount;
  const ok = (path: string, dir: boolean): boolean => {
    const st = lstatSync(path);
    // No nlink test: a hard link someone else made gives them nothing to read, and would only let
    // them blank everyone's view.
    return !st.isSymbolicLink() && (dir ? st.isDirectory() : st.isFile()) && st.uid === serviceUid && (st.mode & 0o022) === 0;
  };
  try {
    const parent = lstatSync(dirname(p.shared));
    if (parent.isSymbolicLink() || !parent.isDirectory() || parent.uid !== rootUid || (parent.mode & 0o022) !== 0) return common.sharedParentNotRoots(dirname(p.shared));
    if (!ok(p.shared, true)) return common.sharedFolderNotServices(p.shared);
  } catch {
    return common.sharedFolderMissing(p.shared);
  }
  for (const name of [...Object.values(FILES), "jobs.jsonl"]) {
    const f = join(p.shared, name);
    try {
      if (!ok(f, false)) return common.sharedFileNotServices(f);
    } catch {}
  }
  return undefined;
}
