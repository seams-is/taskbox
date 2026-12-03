// Root's workspaces state, read with no link followed and no FIFO waited on. The guard and the gate
// read it here, so this file imports nothing but store.ts and core/rootfile.ts.
import { closeSync, constants, fstatSync, openSync, statfsSync } from "node:fs";
import { readUpTo } from "../core/rootfile.ts";
import { type FileRead, readState, STATE_MAX, type StateRead } from "./store.ts";
import { workspaces as workspacesText } from "../copy/index.ts";

// A link or anything that can't be opened reads as bad, never as missing.
export function readStateFile(path: string, rootUid = 0): StateRead {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? readState(null, rootUid) : { kind: "bad", why: workspacesText.stateNotOpened };
  }
  try {
    const st = fstatSync(fd);
    const f: FileRead = { bytes: new Uint8Array(0), uid: st.uid, mode: st.mode, nlink: st.nlink, isFile: st.isFile() };
    if (!st.isFile()) return readState(f, rootUid);
    f.bytes = readUpTo(fd, Math.min(st.size, STATE_MAX + 1));
    return readState(f, rootUid);
  } catch {
    return { kind: "bad", why: workspacesText.stateNotRead };
  } finally {
    closeSync(fd);
  }
}

// statfs writes nothing and starts no process.
export function freeBytesAt(path: string): number | undefined {
  try {
    const st = statfsSync(path);
    const n = Number(st.bavail) * Number(st.bsize);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}
