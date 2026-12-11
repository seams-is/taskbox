// Setting up a Mac to release taskbox: bun release/setup.ts, run by the owner in the Terminal app from a clone.
// Safe to run again any time: it checks what is there and only asks about what isn't.
//   1. tools: gh installed and logged in, Apple's command line tools, bun at its pin in versions.json
//   2. the Sparkle key in the login Keychain, through Sparkle's generate_keys at its pin: found, restored from an
//      offline backup, or made (then backed up to a file the owner moves offline); checked against the key
//      app/Info.plist pins, and a PR opened for it if the owner says so. A pinned key is never replaced silently.
//   3. the Developer ID Application and Installer identities for the team, with their expiry. Read-only.
//   4. release/setup-github.sh, which stores the release's secrets on GitHub (it asks for them itself).
// It installs nothing and never shadows a system tool: Apple's tools by full path. No secret goes in an argument.
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pinnedKey } from "./appcast.ts";
import { type Run, spawn, sparkleTool, Stop } from "./publish.ts";
import { TEAM } from "../src/shell/update/app.ts";

export const REPO = "seams-is/taskbox";
export const PLACEHOLDER = "SPARKLE_PUBLIC_KEY";
const SECURITY = "/usr/bin/security";
const XCODE_SELECT = "/usr/bin/xcode-select";
const WARN_DAYS = 90;
// What generate_keys -p says when the login Keychain holds no Sparkle key, as against a denied or cancelled prompt.
const NO_KEY = /no existing (signing )?key|not find|couldn't find|-25300|errSecItemNotFound/i;

export interface Deps {
  gh(args: string[]): Promise<Run>; // null-safe: code 127 when gh isn't installed
  tool(path: string, args: string[]): Promise<Run>; // Apple's own tools, by full path
  generateKeys(args: string[]): Promise<Run>; // Sparkle's generate_keys at its pin: the login Keychain
  setupGithub(): Promise<number>; // release/setup-github.sh, on this Terminal
  bunVersion: string;
  bunPin: string;
  plist: string; // this clone's app/Info.plist
  exists(path: string): boolean;
  now: Date;
  out(line: string): void;
  ask(q: string): Promise<string | undefined>;
}

const lastLine = (r: Run) => (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;
const expand = (p: string) => resolve(p.trim().replace(/^~(?=\/|$)/, homedir()));
const keyIn = (s: string) => {
  const k = /\b([A-Za-z0-9+/]{43}=)/.exec(s)?.[1];
  return k && Buffer.from(k, "base64").length === 32 ? k : undefined;
};
async function answer(d: Deps, q: string): Promise<string> {
  const a = await d.ask(q);
  if (a === undefined) throw new Stop("no answer was typed. Run this in a Terminal window and answer each question.");
  return a.trim();
}

// 1. The tools the release needs. Checks only; says how to get what's missing.
export async function tools(d: Deps): Promise<void> {
  d.out("checking gh is installed and logged in ...");
  const v = await d.gh(["--version"]);
  if (v.code !== 0) throw new Stop("gh (GitHub's command line tool) isn't installed. Get it from https://cli.github.com, then run this again.");
  const a = await d.gh(["auth", "status"]);
  if (a.code !== 0) throw new Stop(`gh isn't logged in, or its login has expired (${lastLine(a)}). Run gh auth login, then this again.`);
  d.out("  gh: logged in");
  d.out("checking Apple's command line tools ...");
  const x = await d.tool(XCODE_SELECT, ["-p"]);
  if (x.code !== 0) throw new Stop(`Apple's command line tools aren't installed. Run ${XCODE_SELECT} --install (or install Xcode), then run this again.`);
  d.out(`  command line tools: ${x.stdout.trim()}`);
  d.out("checking bun is at its pin ...");
  if (d.bunVersion !== d.bunPin)
    throw new Stop(`this is bun ${d.bunVersion}; taskbox pins ${d.bunPin} (versions.json). Run: curl -fsSL https://bun.sh/install | bash -s bun-v${d.bunPin}, then run this again.`);
  d.out(`  bun ${d.bunVersion}`);
}

// 2. The Sparkle key: the public key of the one in the login Keychain, after finding, restoring or making it.
export async function sparkleKey(d: Deps): Promise<string> {
  d.out("looking for the Sparkle key in your login Keychain (allow it if macOS asks) ...");
  const p = await d.generateKeys(["-p"]);
  let key = p.code === 0 ? keyIn(p.stdout) : undefined;
  if (key) {
    d.out(`  found it: public key ${key}`);
    if (!pinnedKey(d.plist) && (await answer(d, "Is this key backed up offline already (y), or back it up now (anything else)? ")).toLowerCase() !== "y") await backup(d);
    return key;
  }
  if (!NO_KEY.test(`${p.stdout}\n${p.stderr}`))
    throw new Stop(`generate_keys couldn't read your login Keychain (${lastLine(p)}). If macOS asked for access and it was cancelled or denied, run this again and allow it.`);
  d.out("  there is no Sparkle key in your login Keychain.");
  const pick = (await answer(d, "Restore it from your offline backup file (r), make a new one (n), or stop (anything else)? ")).toLowerCase();
  if (pick === "r") {
    const f = expand(await answer(d, "Path of the backup file (drag it into this window): "));
    if (!d.exists(f)) throw new Stop(`there is no file at ${f}. Check the path, then run this again.`);
    d.out("restoring the Sparkle key into your login Keychain ...");
    const r = await d.generateKeys(["-f", f]);
    if (r.code !== 0) throw new Stop(`generate_keys couldn't restore the key (${lastLine(r)}). Check it is the file generate_keys -x wrote, then run this again.`);
  } else if (pick === "n") {
    if (pinnedKey(d.plist)) d.out("  NOTE: app/Info.plist already pins a key. If you still have its backup, stop and restore that instead.");
    d.out("making a new Sparkle key in your login Keychain ...");
    const r = await d.generateKeys([]);
    if (r.code !== 0) throw new Stop(`generate_keys couldn't make a key (${lastLine(r)}). Run this again.`);
  } else throw new Stop("stopped: no Sparkle key was restored or made.");
  const q = await d.generateKeys(["-p"]);
  key = q.code === 0 ? keyIn(q.stdout) : undefined;
  if (!key) throw new Stop(`generate_keys didn't show the key it stored (${lastLine(q)}). This is a bug in release/setup.ts: report it with the lines above.`);
  d.out(`  public key ${key}`);
  if (pick === "n") await backup(d);
  return key;
}

async function backup(d: Deps): Promise<void> {
  for (;;) {
    const f = expand(await answer(d, "Where to write the key's backup file (for example a USB drive: /Volumes/NAME/taskbox-sparkle-key)? "));
    if (d.exists(f)) {
      d.out(`  there is already a file at ${f}; generate_keys won't overwrite it. Pick another path.`);
      continue;
    }
    d.out(`writing the backup to ${f} ...`);
    const r = await d.generateKeys(["-x", f]);
    if (r.code !== 0) throw new Stop(`generate_keys couldn't write the backup (${lastLine(r)}). The key is in your login Keychain: run this again to back it up.`);
    d.out(`  backed up. Move ${f} offline now (a USB drive in a drawer), and delete any other copy: with it, anyone can ship an update to every Mac.`);
    return;
  }
}

// The key the app pins, checked against the Keychain's. A pin to fill is offered as a PR; a different pin is
// never replaced without the owner typing so, as every Mac would then have to reinstall.
export async function checkPin(d: Deps, key: string): Promise<void> {
  d.out("checking app/Info.plist pins this key ...");
  const pinned = pinnedKey(d.plist);
  if (pinned === key) {
    d.out("  app/Info.plist pins it");
    return;
  }
  const change = `in app/Info.plist, change <key>SUPublicEDKey</key><string>${pinned ?? PLACEHOLDER}</string> to <string>${key}</string>`;
  if (pinned) {
    d.out("");
    d.out("  !!! WARNING: app/Info.plist pins ANOTHER Sparkle key than the one in your login Keychain.");
    d.out(`  !!! pinned: ${pinned}`);
    d.out(`  !!! yours:  ${key}`);
    d.out("  !!! Macs on the current release take updates only from the pinned key. Changing it means every Mac must");
    d.out("  !!! reinstall taskbox by hand. If you have the pinned key's backup, restore it instead (generate_keys -f).");
    d.out("");
    if ((await answer(d, "Type replace to open a PR that pins your key instead, or anything else to leave the pin: ")) !== "replace") {
      d.out(`  left as it is. To change it by hand: ${change}`);
      return;
    }
  } else {
    d.out("  app/Info.plist doesn't pin a key yet.");
    if ((await answer(d, "Open a PR that pins your key (y), or change it yourself (anything else)? ")).toLowerCase() !== "y") {
      d.out(`  to do it yourself, by PR: ${change}`);
      return;
    }
  }
  await openPinPR(d, key);
}

async function ghOut(d: Deps, args: string[], what: string): Promise<string> {
  const r = await d.gh(args);
  if (r.code !== 0) throw new Stop(`${what} (${lastLine(r)}). Check you can push to ${REPO} (gh auth status), then run this again.`);
  return r.stdout.trim();
}

async function openPinPR(d: Deps, key: string): Promise<void> {
  const branch = `sparkle-key-${key.replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toLowerCase()}`;
  d.out(`opening a PR from ${branch} that pins your key ...`);
  const main = await ghOut(d, ["api", `repos/${REPO}/git/ref/heads/main`, "--jq", ".object.sha"], "couldn't read main");
  const file = JSON.parse(await ghOut(d, ["api", `repos/${REPO}/contents/app/Info.plist?ref=main`], "couldn't read app/Info.plist on main")) as { sha: string; content: string };
  const plist = Buffer.from(file.content, "base64").toString("utf8");
  const next = plist.replace(/(<key>SUPublicEDKey<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${key}$2`);
  if (next === plist) throw new Stop("app/Info.plist on main has no SUPublicEDKey entry to change. This is a bug in release/setup.ts: report it.");
  const has = await d.gh(["api", `repos/${REPO}/git/ref/heads/${branch}`, "--jq", ".object.sha"]);
  if (has.code !== 0) await ghOut(d, ["api", "-X", "POST", `repos/${REPO}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${main}`], "couldn't make the branch");
  else d.out(`  ${branch} is there already; updating it`);
  await ghOut(
    d,
    ["api", "-X", "PUT", `repos/${REPO}/contents/app/Info.plist`, "-f", `branch=${branch}`, "-f", `sha=${file.sha}`, "-f", "message=release: pin the Sparkle key (SUPublicEDKey)", "-f", `content=${Buffer.from(next).toString("base64")}`],
    "couldn't commit app/Info.plist",
  );
  const pr = await d.gh(["pr", "create", "--repo", REPO, "--base", "main", "--head", branch, "--title", "release: pin the Sparkle key", "--body", `Pins the Sparkle public key ${key} (app/Info.plist SUPublicEDKey), from release/setup.ts.`]);
  if (pr.code !== 0 && !/already exists/.test(pr.stderr)) throw new Stop(`couldn't open the PR (${lastLine(pr)}). The branch ${branch} has the change: open a PR from it on GitHub.`);
  d.out(`  PR: ${pr.stdout.trim() || `already open from ${branch}`}. Merge it once CI passes.`);
}

// 3. The Developer ID identities for the team, with private keys, and when they expire. Read-only.
export async function identities(d: Deps): Promise<void> {
  d.out(`checking your login Keychain for the Developer ID identities of team ${TEAM} ...`);
  const r = await d.tool(SECURITY, ["find-identity", "-v"]);
  if (r.code !== 0) throw new Stop(`security couldn't list your identities (${lastLine(r)}). Run this again; if it still fails, report it.`);
  const names = [...new Set([...r.stdout.matchAll(/"([^"]+)"/g)].map((m) => m[1]!))];
  const missing: string[] = [];
  for (const kind of ["Developer ID Application", "Developer ID Installer"]) {
    const found = names.filter((n) => n.startsWith(`${kind}:`) && n.endsWith(`(${TEAM})`));
    if (found.length === 0) {
      missing.push(kind);
      d.out(`  missing: ${kind} for team ${TEAM}`);
      continue;
    }
    for (const n of found) {
      const c = await d.tool(SECURITY, ["find-certificate", "-c", n, "-p"]);
      let until: Date | undefined;
      try {
        until = c.code === 0 ? new Date(new X509Certificate(c.stdout).validTo) : undefined;
      } catch {}
      if (!until) {
        d.out(`  ${n}: found (its expiry couldn't be read)`);
        continue;
      }
      const days = Math.floor((until.getTime() - d.now.getTime()) / 86_400_000);
      const when = until.toISOString().slice(0, 10);
      d.out(days < WARN_DAYS ? `  WARNING ${n}: expires ${when}, in ${days} days. Make a new one in Xcode (Settings, Accounts, Manage Certificates) and run this again.` : `  ${n}: expires ${when}`);
    }
  }
  if (missing.length)
    throw new Stop(
      `your login Keychain has no ${missing.join(" or ")} identity for team ${TEAM}. In Xcode, Settings, Accounts, Manage Certificates, add it (+). Then run this again.`,
    );
  d.out("  for the release run: in Keychain Access, My Certificates, select both identities, File, Export Items, as one .p12 with a password. setup-github.sh asks for it next.");
}

export async function setup(d: Deps): Promise<number> {
  try {
    d.out("== 1 of 4: tools");
    await tools(d);
    d.out("== 2 of 4: the Sparkle key");
    await checkPin(d, await sparkleKey(d));
    d.out("== 3 of 4: Developer ID identities");
    await identities(d);
    d.out("== 4 of 4: the release secrets on GitHub");
    if ((await answer(d, "Store the release secrets on GitHub now, with release/setup-github.sh (y), or skip (anything else)? ")).toLowerCase() !== "y") {
      d.out("skipped: run bash release/setup-github.sh when you have the .p12, .p8 and provisioning profile.");
      return 0;
    }
    const code = await d.setupGithub();
    if (code !== 0) throw new Stop("release/setup-github.sh stopped (its message is above).");
    d.out("done: this Mac can release taskbox.");
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { bun: { version: string } };
  let gk: string | undefined;
  const inherit = async (cmd: string[]): Promise<Run> => {
    const p = Bun.spawn(cmd, { stdin: "inherit", stdout: "pipe", stderr: "inherit" });
    const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return { code, stdout, stderr: "" };
  };
  process.exitCode = await setup({
    gh: async (a) => (Bun.which("gh") ? spawn(["gh", ...a]) : { code: 127, stdout: "", stderr: "gh: not found" }),
    tool: (p, a) => spawn([p, ...a]),
    generateKeys: async (a) => inherit([(gk ??= await sparkleTool(root, "generate_keys", (l) => console.log(l))), ...a]),
    setupGithub: () => Bun.spawn(["/bin/bash", join(root, "release", "setup-github.sh")], { stdio: ["inherit", "inherit", "inherit"] }).exited,
    bunVersion: Bun.version,
    bunPin: versions.bun.version,
    plist: readFileSync(join(root, "app", "Info.plist"), "utf8"),
    exists: existsSync,
    now: new Date(),
    out: (l) => console.log(l),
    ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
  });
}
