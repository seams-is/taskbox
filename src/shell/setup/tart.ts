// Setup's Tools step: Tart, downloaded from its own release, checked against the hash this engine carries
// (versions.json, embedded), and kept in the user's own taskbox folder. taskbox runs only this copy, by its
// full path: never one found on PATH or in Homebrew's folders.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../controller/releases.ts";
import { get } from "../../controller/releases.ts";
import type { Runner } from "../../controller/run.ts";
import { EMBEDDED } from "../../embedded.ts";

export const TAR = "/usr/bin/tar";
export interface Pin {
  version: string;
  url: string;
  sha256: string;
}
export const TART_PIN: Pin = (JSON.parse(EMBEDDED["versions.json"]) as { tart: Pin }).tart;
export const TART_MAX = 200_000_000;

export const toolsDir = (support: string) => join(support, "tools");
export const tartPath = (support: string, pin: Pin = TART_PIN) => join(toolsDir(support), `tart-${pin.version}`, "tart.app", "Contents", "MacOS", "tart");

export interface TartDeps {
  run: Runner;
  fetch: Fetch;
  support: string; // ~/Library/Application Support/taskbox
  pin?: Pin;
}

const versionOk = async (run: Runner, bin: string, pin: Pin) => {
  if (!existsSync(bin)) return false;
  const r = await run([bin, "--version"], { limitMs: 20_000, maxBytes: 4_000 }).catch(() => undefined);
  return r?.code === 0 && r.stdout.trim() === pin.version;
};

// The pinned Tart, downloaded if it isn't here yet. Idempotent: a second run finds it and does nothing.
export async function ensureTart(d: TartDeps): Promise<{ ok: true; path: string; fetched: boolean } | { ok: false; why: string }> {
  const pin = d.pin ?? TART_PIN;
  const want = tartPath(d.support, pin);
  if (await versionOk(d.run, want, pin)) return { ok: true, path: want, fetched: false };
  const tools = toolsDir(d.support);
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  const g = await get(d.fetch, pin.url, TART_MAX, 900_000);
  if (!g.ok) return { ok: false, why: `Tart ${pin.version} couldn't be downloaded (${g.why}). Check this Mac's internet connection, then run taskbox setup again.` };
  if (createHash("sha256").update(g.value).digest("hex") !== pin.sha256) return { ok: false, why: `the Tart ${pin.version} download isn't the one taskbox pins, so it wasn't used. Run taskbox setup again; if it says this twice, it's a bug to report.` };
  const tmp = join(tools, `.tart-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(tmp, { mode: 0o700 });
    writeFileSync(join(tmp, "tart.tar.gz"), g.value, { mode: 0o600 });
    const x = await d.run([TAR, "-xzf", join(tmp, "tart.tar.gz"), "-C", tmp], { limitMs: 300_000, maxBytes: 64_000 });
    rmSync(join(tmp, "tart.tar.gz"), { force: true });
    if (x.code !== 0 || !(await versionOk(d.run, join(tmp, "tart.app", "Contents", "MacOS", "tart"), pin))) return { ok: false, why: `Tart ${pin.version} didn't unpack and run here. This is a bug to report.` };
    const final = join(tools, `tart-${pin.version}`);
    rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
    // Only the pinned one stays.
    for (const n of readdirSync(tools)) if (n.startsWith("tart-") && n !== `tart-${pin.version}`) rmSync(join(tools, n), { recursive: true, force: true });
    return { ok: true, path: want, fetched: true };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
