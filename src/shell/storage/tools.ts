// Storage's two tools, pinned like Tart (versions.json, embedded): versitygw serves the store, rclone encrypts,
// copies, mounts and serves the endpoint. Each is downloaded from its own release, checked against its SHA-256,
// unpacked with macOS's own tar (which reads .zip too) into the user's taskbox folder, and run only by full path.
// The Linux rclone is never run here: it is shared, read-only, into Linux jobs that mount a bucket.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Fetch, get } from "../fetch.ts";
import type { Runner } from "../run.ts";
import { EMBEDDED } from "../embedded.ts";
import { sha256 } from "../work/order.ts";
import { type Pin, TAR, toolsDir } from "../setup/tart.ts";
import { say } from "../../copy/copy.ts";

export const STORAGE_TOOLS = ["versitygw", "rclone", "rcloneLinux"] as const;
export type StorageTool = (typeof STORAGE_TOOLS)[number];
const PINS = JSON.parse(EMBEDDED["versions.json"]) as Record<StorageTool, Pin>;
export const toolPin = (t: StorageTool): Pin => PINS[t];
const TOOL_MAX = 150_000_000;
// The program inside each archive.
const BIN: Record<StorageTool, string> = { versitygw: "versitygw", rclone: "rclone", rcloneLinux: "rclone" };

export const toolDir = (support: string, t: StorageTool, pin = toolPin(t)) => join(toolsDir(support), `${t}-${pin.version}`);
export const toolPath = (support: string, t: StorageTool, pin = toolPin(t)) => join(toolDir(support, t, pin), BIN[t]);

export interface ToolDeps {
  run: Runner;
  fetch: Fetch;
  support: string;
  pins?: Partial<Record<StorageTool, Pin>>;
}

// Finds the program anywhere one folder down (each release nests it in a folder named for the release).
function found(dir: string, bin: string): string | undefined {
  if (existsSync(join(dir, bin))) return join(dir, bin);
  for (const n of readdirSync(dir)) if (statSync(join(dir, n)).isDirectory() && existsSync(join(dir, n, bin))) return join(dir, n, bin);
  return undefined;
}

// The program's SHA-256 as unpacked, kept beside it: checked before each use, so a copy changed since is never
// run (or shared into a VM). Hashed again only when the file's inode, size or times change.
const hashFile = (bin: string) => `${bin}.sha256`;
const checked = new Map<string, string>(); // path: the stat it last matched at
const statKey = (bin: string) => {
  const st = statSync(bin);
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
};
export function toolIntact(bin: string): boolean {
  try {
    const at = statKey(bin);
    if (checked.get(bin) === at) return true;
    const ok = existsSync(hashFile(bin)) && readFileSync(hashFile(bin), "utf8").trim() === sha256(readFileSync(bin));
    if (ok) checked.set(bin, at);
    else checked.delete(bin);
    return ok;
  } catch {
    return false;
  }
}

// The pinned tool, downloaded if it isn't here yet (or isn't the copy unpacked); only the pinned version is kept.
// Idempotent.
export async function ensureTool(d: ToolDeps, t: StorageTool, log: (line: string) => void = () => undefined): Promise<{ ok: true; path: string } | { ok: false; why: string }> {
  const pin = d.pins?.[t] ?? toolPin(t);
  const want = toolPath(d.support, t, pin);
  if (existsSync(want)) {
    if (toolIntact(want)) return { ok: true, path: want };
    log(say("storage.tool-changed", { tool: t, version: pin.version }));
  }
  const tools = toolsDir(d.support);
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  const g = await get(d.fetch, pin.url, TOOL_MAX, 900_000);
  if (!g.ok) return { ok: false, why: say("storage.tool-offline", { tool: t, version: pin.version, why: g.why }) };
  if (sha256(g.value) !== pin.sha256) return { ok: false, why: say("storage.tool-mismatch", { tool: t, version: pin.version }) };
  const tmp = join(tools, `.${t}-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(tmp, { mode: 0o700 });
    const file = join(tmp, basename(new URL(pin.url).pathname));
    writeFileSync(file, g.value, { mode: 0o600 });
    const x = await d.run([TAR, "-xf", file, "-C", tmp], { limitMs: 300_000, maxBytes: 64_000 });
    rmSync(file, { force: true });
    const bin = x.code === 0 ? found(tmp, BIN[t]) : undefined;
    if (!bin) return { ok: false, why: say("storage.tool-unpack", { tool: t, version: pin.version }) };
    const final = toolDir(d.support, t, pin);
    rmSync(final, { recursive: true, force: true });
    mkdirSync(final, { mode: 0o755 });
    renameSync(bin, join(final, BIN[t]));
    writeFileSync(hashFile(want), `${sha256(readFileSync(want))}\n`, { mode: 0o600 });
    for (const n of readdirSync(tools)) if (n.startsWith(`${t}-`) && n !== `${t}-${pin.version}`) rmSync(join(tools, n), { recursive: true, force: true });
    return { ok: true, path: want };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
