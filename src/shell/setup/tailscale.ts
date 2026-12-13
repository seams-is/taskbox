// Setup's Tailscale step on a Mac without the Tailscale app: Tailscale's own pkg, downloaded and opened in
// Installer.app only once macOS says it is signed by Tailscale's Developer ID team and notarized. The person
// installs it, signs in and approves its VPN there: those are Tailscale's steps. Else its Mac App Store page.
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Fetch, get } from "../fetch.ts";
import type { Runner } from "../run.ts";
import { TAILSCALE_APP } from "../tailnet.ts";
import { say } from "../../copy/copy.ts";

export const TAILSCALE_PKG_URL = "https://pkgs.tailscale.com/stable/Tailscale-latest-macos.pkg";
export const TAILSCALE_TEAM = "W5364U7YZB"; // Tailscale Inc.'s Apple Developer team
export const TAILSCALE_STORE = "macappstore://apps.apple.com/app/id1475387142";
export const TAILSCALE_PKG_MAX = 300_000_000;
const OPEN = "/usr/bin/open";
const PKGUTIL = "/usr/sbin/pkgutil";
const SPCTL = "/usr/sbin/spctl";
const SIGN_IN = say("tailscale.sign-in");

export interface TailscaleDeps {
  run: Runner;
  fetch: Fetch;
  support: string; // ~/Library/Application Support/workshop
  app?: string;
  exists(path: string): boolean;
}

export const tailscaleDir = (support: string) => join(support, "tailscale");

// Why pkgutil's and spctl's words don't show a pkg from Tailscale's team, notarized; undefined when they do.
export function pkgProblem(signature: string, spctlCode: number | null): string | undefined {
  const first = /^\s*1\. Developer ID Installer: .*\(([A-Z0-9]{10})\)\s*$/m.exec(signature)?.[1];
  if (first !== TAILSCALE_TEAM) return first ? say("tailscale.other-team", { team: first }) : say("tailscale.no-developer-id");
  if (!/Notarization: trusted by the Apple notary service/.test(signature)) return say("tailscale.not-notarized");
  if (spctlCode !== 0) return say("tailscale.gatekeeper");
  return undefined;
}

// Opens what the person needs next, and says what to do there: the Tailscale app when it is here, else its
// checked installer, else its App Store page.
export async function openTailscale(d: TailscaleDeps): Promise<string> {
  const app = d.app ?? TAILSCALE_APP;
  const open = async (argv: string[]) => (await d.run([OPEN, ...argv], { limitMs: 30_000, maxBytes: 16_000 }).catch(() => undefined))?.code === 0;
  if (d.exists(app)) {
    return (await open([app])) ? say("tailscale.open") : say("tailscale.open-it", { signIn: SIGN_IN });
  }
  const why = await installer(d);
  if (typeof why !== "string") {
    if (await open(["-b", "com.apple.installer", why.pkg])) return say("tailscale.installer-open", { signIn: SIGN_IN });
  }
  const store = await open([TAILSCALE_STORE]);
  const signIn = SIGN_IN;
  if (typeof why === "string") return store ? say("tailscale.store-open-because", { why, signIn }) : say("tailscale.install-from-because", { why, signIn });
  return store ? say("tailscale.store-open", { signIn }) : say("tailscale.install-from", { signIn });
}

// Tailscale's newest pkg, downloaded into Workshop's own folder and checked; or why not.
async function installer(d: TailscaleDeps): Promise<{ pkg: string } | string> {
  const dir = tailscaleDir(d.support);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const g = await get(d.fetch, TAILSCALE_PKG_URL, TAILSCALE_PKG_MAX, 900_000);
  if (!g.ok) return say("tailscale.download-failed", { why: g.why });
  const pkg = join(dir, "Tailscale.pkg");
  writeFileSync(`${pkg}.part`, g.value, { mode: 0o600 });
  renameSync(`${pkg}.part`, pkg);
  const sig = await d.run([PKGUTIL, "--check-signature", pkg], { limitMs: 60_000, maxBytes: 64_000 }).catch(() => undefined);
  const gk = await d.run([SPCTL, "--assess", "--type", "install", pkg], { limitMs: 60_000, maxBytes: 64_000 }).catch(() => undefined);
  const bad = pkgProblem(sig?.stdout ?? "", gk?.code ?? null);
  if (bad) {
    rmSync(pkg, { force: true });
    return bad;
  }
  return { pkg };
}

// Once Tailscale is up its installer isn't needed.
export const dropInstaller = (support: string) => rmSync(tailscaleDir(support), { recursive: true, force: true });
