// tailscaled's log, /var/log/taskbox-tailscaled.log, kept safe by the guard. It names the tailnet user of each Tailscale SSH login, and some tailscaled versions print a sign-in link in it,
// a bearer secret until approved. So the log is root's, group admin, 640; a log every user could read goes aside for root only; each link's code is blanked in place; and the log stays under 4 MB.
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, ftruncateSync, lstatSync, openSync, readSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { LAUNCHCTL_MS, type Paths, TAILSCALED_LABEL } from "./config.ts";
import type { Sys } from "./sys.ts";

const LINK_CODE = /https:\/\/login\.tailscale\.com\/a\/([A-Za-z0-9]{6,40})/g;
export function blankLinks(fd: number, text: string, at: number): number {
  let n = 0;
  for (const m of text.matchAll(LINK_CODE)) {
    const off = Buffer.byteLength(text.slice(0, m.index! + m[0].length - m[1]!.length));
    writeSync(fd, "x".repeat(m[1]!.length), at + off);
    n++;
  }
  return n;
}
const blanked = (text: string) => text.replace(LINK_CODE, (all, code: string) => all.slice(0, all.length - code.length) + "x".repeat(code.length));

export const TAILSCALED_LOG_MAX = 2_000_000;
export const READ_MAX = 64_000_000;
export const READ_CHUNK = 1_000_000;
export const FAST_GROWTH = 1_000_000;
export const ADMIN_GID = 80;

function readAll(fd: number, size: number, from = 0): string {
  const buf = Buffer.alloc(Math.max(0, size));
  let got = 0;
  while (got < size) {
    const n = readSync(fd, buf, got, size - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  return buf.subarray(0, got).toString("utf8");
}

function place(path: string, body: string, mode: number, gid: number): void {
  const tmp = `${path}.new`;
  writeFileSync(tmp, body, { mode });
  const fd = openSync(tmp, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fchmodSync(fd, mode);
    if (process.getuid?.() === 0) fchownSync(fd, 0, gid);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function fchownPath(path: string, uid: number, gid: number): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fchownSync(fd, uid, gid);
  } finally {
    closeSync(fd);
  }
}

// launchd keeps the mode of a file that is there and makes one that isn't 644 root:wheel, which every user could read. Anything but a file in its place is moved aside to <file>.old.
export function placeTailscaledLog(p: Pick<Paths, "tailscaledLog">, chown: (path: string, uid: number, gid: number) => void, rootUid = 0): void {
  let st;
  try {
    st = lstatSync(p.tailscaledLog);
  } catch {}
  if (st && !st.isFile()) renameSync(p.tailscaledLog, `${p.tailscaledLog}.old`);
  const fd = openSync(p.tailscaledLog, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o640);
  try {
    fchmodSync(fd, 0o640);
  } finally {
    closeSync(fd);
  }
  chown(p.tailscaledLog, rootUid, ADMIN_GID);
}

export function logMovedAt(p: Pick<Paths, "tailscaledLog">): number | undefined {
  try {
    const st = lstatSync(`${p.tailscaledLog}.old`);
    return st.isFile() ? st.ctimeMs : undefined;
  } catch {
    return undefined;
  }
}

type KeeperPaths = Pick<Paths, "tailscaledLog">;

export class TailscaledLogKeeper {
  private offset = 0;
  private ino?: number;

  constructor(
    private sys: Sys,
    private p: KeeperPaths,
    private rootUid = 0,
    private max = TAILSCALED_LOG_MAX,
    private chunk = READ_CHUNK,
  ) {}

  largestRead = 0;

  growth(): number {
    try {
      const st = lstatSync(this.p.tailscaledLog);
      return st.isFile() ? (st.ino !== this.ino ? st.size : Math.max(0, st.size - this.offset)) : 0;
    } catch {
      return 0;
    }
  }

  async pass(): Promise<string | undefined> {
    const said: string[] = [];
    this.largestRead = 0;
    let fd: number;
    try {
      fd = openSync(this.p.tailscaledLog, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    let moveAside = false;
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return undefined;
      if (st.ino !== this.ino || st.size < this.offset) {
        this.ino = st.ino;
        this.offset = 0;
      }
      const asRoot = process.getuid?.() === 0;
      moveAside = (st.mode & 0o777) !== 0o640 || (asRoot && (st.uid !== this.rootUid || st.gid !== ADMIN_GID));
      const end = st.size;
      let from = this.offset;
      if (end - from > READ_MAX) {
        said.push(`skipped ${Math.round((end - from - READ_MAX) / 1_000_000)} MB of tailscaled's log that grew faster than a pass reads`);
        from = end - READ_MAX;
      }
      this.blankFrom(fd, from, end);
      if (end > this.max && !moveAside) {
        // Only what tailscaled writes between the last read and the truncate is lost.
        const keep = readAll(fd, Math.min(end, this.max), Math.max(0, end - this.max));
        const again = fstatSync(fd).size;
        const late = again > end ? readAll(fd, Math.min(again - end, this.max), Math.max(end, again - this.max)) : "";
        ftruncateSync(fd, 0);
        this.offset = 0;
        place(`${this.p.tailscaledLog}.0`, blanked(keep + late).slice(-this.max), 0o640, ADMIN_GID);
        said.push(`moved tailscaled's log to ${`${this.p.tailscaledLog}.0`.split("/").pop()}`);
        return said.join("; ");
      }
      this.offset = end;
    } finally {
      closeSync(fd);
    }
    if (moveAside) await this.moveAside(said);
    return said.length ? said.join("; ") : undefined;
  }

  // A sign-in link is blanked in place, byte for byte, so the log keeps its length.
  private blankFrom(fd: number, from: number, end: number): void {
    for (let pos = from; pos < end; pos += this.chunk) {
      const n = Math.min(this.chunk, end - pos);
      this.largestRead = Math.max(this.largestRead, n);
      blankLinks(fd, readAll(fd, n, pos), pos);
    }
  }

  // A log every user could read goes aside, readable by root only, and tailscaled restarts to open a new one (a few seconds of dropped sessions).
  private async moveAside(said: string[]): Promise<void> {
    const aside = `${this.p.tailscaledLog}.old`;
    renameSync(this.p.tailscaledLog, aside);
    const fd = openSync(aside, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    placeTailscaledLog(this.p, (path, uid, gid) => process.getuid?.() === 0 && fchownPath(path, uid, gid), this.rootUid);
    this.offset = 0;
    this.ino = undefined;
    let restarted = false;
    if ((await this.sys.run("/bin/launchctl", ["print", `system/${TAILSCALED_LABEL}`], { timeoutMs: LAUNCHCTL_MS })).code === 0) restarted = (await this.sys.run("/bin/launchctl", ["kickstart", "-k", `system/${TAILSCALED_LABEL}`], { timeoutMs: LAUNCHCTL_MS })).code === 0;
    said.push(`tailscaled's log could be read by every user, so it was moved to ${aside.split("/").pop()} for root only, and a new one made${restarted ? "; tailscaled restarted to open it" : "; tailscaled didn't restart, so it writes to the old file until it does"}`);
  }
}
