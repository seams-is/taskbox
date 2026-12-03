// Fetches a tool whose pin differs: https, a size cap, SHA-256 checked before anything is unpacked.
// Files are renamed over the old path so a running bun keeps its file; Tart's bundle is renamed aside and put back if the second rename fails. Tailscale's build needs a token, so taskbox update handles it.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOWNLOAD_LIMIT_MS } from "../ghfail.ts";
import { SAFE_UNTAR } from "../hop.ts";
import { readBodyCapped } from "../sys.ts";
import type { Sys } from "../sys.ts";
import { update } from "../copy/index.ts";

export const TOOL_MAX = 256 * 1024 * 1024;
export type Pin = { version?: string; url?: string; sha256?: string };
export const FETCHED = ["bun", "tart", "softnet"] as const;

export interface FetchDeps {
  sys: Pick<Sys, "fetch" | "run" | "timeout">;
  setuid(path: string): Promise<void>;
}

async function must(d: FetchDeps, cmd: string, args: string[]): Promise<void> {
  const r = await d.sys.run(cmd, args, { timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(update.toolCommandFailed(cmd.split("/").pop()!, r.stderr.trim().slice(0, 120) || update.toolExit(r.code)));
}

async function download(d: FetchDeps, name: string, pin: Pin, file: string): Promise<void> {
  if (!pin.url?.startsWith("https://") || !pin.sha256 || !/^[0-9a-f]{64}$/.test(pin.sha256)) throw new Error(update.toolPinIncomplete(name));
  const res = await d.sys.fetch(pin.url, { redirect: "follow", signal: d.sys.timeout(DOWNLOAD_LIMIT_MS) });
  if (!res.ok) throw new Error(update.toolNotDownloaded(name, pin.version, res.status));
  const parts: Uint8Array[] = [];
  await readBodyCapped(res, TOOL_MAX, (b) => parts.push(b), () => new Error(update.toolTooLarge(name, pin.version)));
  const data = Buffer.concat(parts);
  if (createHash("sha256").update(data).digest("hex") !== pin.sha256) throw new Error(update.toolPinMismatch(name, pin.version));
  writeFileSync(file, data, { mode: 0o600 });
}

export async function fetchTool(d: FetchDeps, dir: string, name: (typeof FETCHED)[number], pin: Pin): Promise<void> {
  const at = join(dir, "tools", `${name}-${pin.version}`);
  rmSync(at, { recursive: true, force: true });
  mkdirSync(at, { recursive: true, mode: 0o700 });
  const archive = join(at, name === "bun" ? "bun.zip" : `${name}.tar.gz`);
  await download(d, name, pin, archive);
  if (name === "bun") {
    await must(d, "/usr/bin/ditto", ["-x", "-k", archive, join(at, "x")]);
    cpSync(join(at, "x/bun-darwin-aarch64/bun"), join(dir, "bin/bun.new"));
    await must(d, "/bin/chmod", ["755", join(dir, "bin/bun.new")]);
    renameSync(join(dir, "bin/bun.new"), join(dir, "bin/bun"));
  } else if (name === "softnet") {
    mkdirSync(join(at, "x"));
    await must(d, "/usr/bin/tar", ["-xzf", archive, "-C", join(at, "x"), ...SAFE_UNTAR]);
    const to = existsSync(join(dir, "softnet")) ? join(dir, "softnet/softnet") : join(dir, "bin/softnet");
    cpSync(join(at, "x/softnet"), `${to}.new`);
    await d.setuid(`${to}.new`);
    renameSync(`${to}.new`, to);
  } else {
    await must(d, "/usr/bin/tar", ["-xzf", archive, "-C", at, ...SAFE_UNTAR, "tart.app"]);
    const live = join(dir, "bin/tart.app");
    const aside = join(dir, "tools", "tart-before");
    rmSync(aside, { recursive: true, force: true });
    if (existsSync(live)) renameSync(live, aside);
    try {
      renameSync(join(at, "tart.app"), live);
    } catch (e) {
      if (existsSync(aside)) renameSync(aside, live);
      throw e;
    }
  }
  rmSync(archive, { force: true });
  rmSync(join(at, "x"), { recursive: true, force: true });
}
