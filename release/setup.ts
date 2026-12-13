// Setting up a Mac to release workshop: bun release/setup.ts, run by the owner in the Terminal app from a clone.
// Safe to run again any time: it checks what is there and only asks about what isn't.
// bun release/setup.ts --check: every key, identity, secret and setting a release needs, checked and changed in
// no way, with no secret printed (docs/secrets.md lists them all): what is missing, different or near expiry says
// so, and the exit status is 1.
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
import { pinnedKey, REPO } from "./appcast.ts";
import { type Run, spawn, sparkleTool, Stop } from "./publish.ts";
import { guardClone } from "./clone.ts";
import { TEAM } from "../src/shell/update/app.ts";

export { REPO };
export const PLACEHOLDER = "SPARKLE_PUBLIC_KEY";
const SECURITY = "/usr/bin/security";
const XCODE_SELECT = "/usr/bin/xcode-select";
const WARN_DAYS = 90;

// generate_keys (Sparkle 2.10.1, generate_keys/main.swift) prints each failure on stdout as "ERROR: " and a message,
// coloured on a terminal, and exits 1. Only NO_KEY means there is no key; every other message is mapped to what
// happened and what to do here. ITEM is the Keychain item's name in Keychain Access.
export const NO_KEY = "No existing signing key found!";
const ITEM = '"Private key for signing Sparkle updates" (Keychain Access, login keychain, Passwords)';
const plain = (r: Run) => `${r.stdout}\n${r.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
export const hasNoKey = (r: Run) => r.code !== 0 && plain(r).includes(NO_KEY);
export function keysProblem(r: Run, doing: string): string {
  const t = plain(r);
  const has = (m: string) => t.includes(m);
  const n = /error: (-?\d+)/.exec(t)?.[1];
  if (has("User canceled the authorization request.")) return `the Keychain prompt was cancelled while ${doing}. Run this again and click Allow when macOS asks.`;
  if (has("Access denied. Can't check existing keys in the keychain.") || has("System denied access to the Keychain."))
    return `macOS denied access to the login Keychain while ${doing}. In Keychain Access, lock the login keychain, unlock it again, then run this again.`;
  if (has("The operating system has blocked access to the Keychain."))
    return `macOS blocked the Keychain while ${doing}: it allows it only in a session on the Mac itself. Run this in the Terminal app on the Mac, not over SSH.`;
  if (has("Item found, but is corrupt or has been overwritten!") || has("Stored private key must be 32 or 96 bytes"))
    return `the Sparkle key in your login Keychain is damaged. If you have its offline backup: delete ${ITEM}, then run this again and restore it (r). If you don't, report it before changing anything.`;
  if (has("You already have a conflicting key in your Keychain which was not found during lookup."))
    return `your login Keychain already has a Sparkle key item that couldn't be read. Look at ${ITEM}; if it is broken and you have the backup, delete it and run this again to restore (r).`;
  if (has("Unable to access an existing item in the Keychain due to an unknown error:") || has("could not be saved to the Keychain due to an unknown error:"))
    return `the Keychain returned error ${n ?? "(unknown)"} while ${doing}. Look it up at https://osstatus.com/search/results?search=${n ?? ""}, then run this again; if it keeps happening, report it.`;
  if (has("private-key-file already exists:")) return `there is already a file there, and generate_keys never overwrites one. Run this again and pick another path.`;
  if (has("Failed to write exported file:")) return `the backup file couldn't be written. Check the drive is plugged in and writable, then run this again: the key is in your login Keychain, and it asks to back it up.`;
  if (has("Failed to read private-key-file:") || has("Failed to decode base64 encoded key data from:") || has("Imported key must be 32 or 96 bytes"))
    return `that file isn't a Sparkle key backup (one written by generate_keys -x). Find the right file, then run this again.`;
  if (has("Unable to initialize random seed.")) return `macOS couldn't give generate_keys random bytes for a new key. Restart the Mac, then run this again.`;
  const line = t.trim().split("\n").pop()?.slice(0, 200) || `exit ${r.code}`;
  return `generate_keys stopped while ${doing}, with a message this doesn't know: ${line}. Nothing else was changed. This is a bug in release/setup.ts: report it with the lines above.`;
}

export interface Deps {
  gh(args: string[]): Promise<Run>; // null-safe: code 127 when gh isn't installed
  tool(path: string, args: string[]): Promise<Run>; // Apple's own tools, by full path
  generateKeys(args: string[]): Promise<Run>; // Sparkle's generate_keys at its pin: the login Keychain
  setupGithub(args?: string[]): Promise<number>; // release/setup-github.sh, on this Terminal
  root: string; // this clone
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
    throw new Stop(`this is bun ${d.bunVersion}; Workshop pins ${d.bunPin} (versions.json). Run it with the pinned bun instead: "$(scripts/fetch.sh bun)/bun-darwin-aarch64/bun" release/setup.ts (fetch.sh downloads it once and checks its SHA-256).`);
  d.out(`  bun ${d.bunVersion}`);
}

// 2. The Sparkle key: the public key of the one in the login Keychain, after finding, restoring or making it.
export async function sparkleKey(d: Deps): Promise<string> {
  d.out("looking for the Sparkle key in your login Keychain (allow it if macOS asks) ...");
  const p = await d.generateKeys(["-p"]);
  let key = p.code === 0 ? keyIn(p.stdout) : undefined;
  if (p.code === 0 && !key) throw new Stop(`generate_keys didn't show a key this can read (${lastLine(p)}). This is a bug in release/setup.ts: report it with the lines above.`);
  if (key) {
    d.out(`  found it: public key ${key}`);
    if (!pinnedKey(d.plist) && (await answer(d, "Is this key backed up offline already (y), or back it up now (anything else)? ")).toLowerCase() !== "y") await backup(d);
    return key;
  }
  if (!hasNoKey(p)) throw new Stop(keysProblem(p, "reading the Sparkle key"));
  d.out("  there is no Sparkle key in your login Keychain.");
  const pick = (await answer(d, "Restore it from your offline backup file (r), make a new one (n), or stop (anything else)? ")).toLowerCase();
  if (pick === "r") {
    const f = expand(await answer(d, "Path of the backup file (drag it into this window): "));
    if (!d.exists(f)) throw new Stop(`there is no file at ${f}. Check the path, then run this again.`);
    d.out("restoring the Sparkle key into your login Keychain ...");
    const r = await d.generateKeys(["-f", f]);
    if (r.code !== 0) throw new Stop(keysProblem(r, "restoring the Sparkle key"));
  } else if (pick === "n") {
    if (pinnedKey(d.plist)) d.out("  NOTE: app/Info.plist already pins a key. If you still have its backup, stop and restore that instead.");
    d.out("making a new Sparkle key in your login Keychain ...");
    const r = await d.generateKeys([]);
    if (r.code !== 0) throw new Stop(keysProblem(r, "making the Sparkle key"));
  } else throw new Stop("stopped: no Sparkle key was restored or made.");
  const q = await d.generateKeys(["-p"]);
  if (q.code !== 0) throw new Stop(keysProblem(q, "reading the Sparkle key back"));
  key = keyIn(q.stdout);
  if (!key) throw new Stop(`generate_keys didn't show the key it stored (${lastLine(q)}). This is a bug in release/setup.ts: report it with the lines above.`);
  d.out(`  public key ${key}`);
  if (pick === "n") await backup(d);
  return key;
}

async function backup(d: Deps): Promise<void> {
  for (;;) {
    const f = expand(await answer(d, "Where to write the key's backup file (for example a USB drive: /Volumes/NAME/workshop-sparkle-key)? "));
    if (d.exists(f)) {
      d.out(`  there is already a file at ${f}; generate_keys won't overwrite it. Pick another path.`);
      continue;
    }
    d.out(`writing the backup to ${f} ...`);
    const r = await d.generateKeys(["-x", f]);
    if (r.code !== 0 && plain(r).includes("private-key-file already exists:")) {
      d.out(`  there is already a file at ${f}; generate_keys won't overwrite it. Pick another path.`);
      continue;
    }
    if (r.code !== 0) throw new Stop(keysProblem(r, "backing up the Sparkle key"));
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
    d.out("  !!! reinstall Workshop by hand. If you have the pinned key's backup, restore it instead (generate_keys -f).");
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
  // man security: find-identity -v lists only valid identities (certificate + private key; expired ones left out),
  // under the X.509 basic policy when no -p is given. Each line is `  N) <SHA-1, 40 hex> "<certificate name>"`.
  // Developer ID names are "Developer ID Application: NAME (TEAMID)" and "Developer ID Installer: NAME (TEAMID)"
  // (developer.apple.com, Developer ID).
  const r = await d.tool(SECURITY, ["find-identity", "-v"]);
  if (r.code !== 0) throw new Stop(`security couldn't list your identities (${lastLine(r)}). Run this again; if it still fails, report it.`);
  const ids = [...r.stdout.matchAll(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.+)"\s*$/gm)].map((m) => ({ sha1: m[1]!.toUpperCase(), name: m[2]! }));
  const missing: string[] = [];
  const doubled: { name: string; older: string[]; newer: string }[] = [];
  const day = (t: Date) => t.toISOString().slice(0, 10);
  for (const kind of ["Developer ID Application", "Developer ID Installer"]) {
    const found = ids.filter((i) => i.name.startsWith(`${kind}: `) && i.name.endsWith(` (${TEAM})`));
    if (found.length === 0) {
      missing.push(kind);
      d.out(`  missing: ${kind} for team ${TEAM}`);
      continue;
    }
    const dated: { name: string; until?: Date }[] = [];
    for (const { sha1, name: n } of found) {
      // man security: find-certificate -a finds every match (-c matches on name), -p prints each as PEM. The one
      // for this identity is the one whose SHA-1 fingerprint is find-identity's hash; its expiry is read with
      // node:crypto's X.509 parser, not from text.
      const c = await d.tool(SECURITY, ["find-certificate", "-a", "-c", n, "-p"]);
      let until: Date | undefined;
      for (const pem of c.code === 0 ? (c.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []) : []) {
        try {
          const x = new X509Certificate(pem);
          if (x.fingerprint.replace(/:/g, "").toUpperCase() === sha1) until = new Date(x.validTo);
        } catch {}
      }
      d.out(until ? `  ${n}: expires ${day(until)}` : `  ${n}: found (its expiry couldn't be read; check it in Keychain Access)`);
      dated.push({ name: n, until });
    }
    // Only the newest of a kind is the one to renew; an older one beside it is a leftover.
    dated.sort((x, y) => (y.until?.getTime() ?? 0) - (x.until?.getTime() ?? 0));
    const newest = dated[0]!;
    const days = newest.until ? Math.floor((newest.until.getTime() - d.now.getTime()) / 86_400_000) : Infinity;
    if (days < WARN_DAYS) d.out(`  WARNING ${newest.name}: expires ${day(newest.until!)}, in ${days} days. Make a new one in Xcode (Settings, Accounts, Manage Certificates) and run this again.`);
    for (const name of new Set(dated.map((x) => x.name))) {
      const same = dated.filter((x) => x.name === name);
      if (same.length > 1) doubled.push({ name, newer: same[0]!.until ? day(same[0]!.until) : "unknown", older: same.slice(1).map((x) => (x.until ? day(x.until) : "unknown")) });
    }
  }
  if (doubled.length)
    d.out(
      `  NOTE ${doubled.map((x) => `"${x.name}" is here ${x.older.length + 1} times (expiring ${x.newer}, and ${x.older.join(", ")})`).join("; ")}, as after a renewal. codesign -s with that name can't tell which to use: in Keychain Access, My Certificates, delete the older one. The .p12 in the release environment (DEVELOPER_ID_P12) should hold the newer identities: if unsure, export them again and run bash release/setup-github.sh --secrets.`,
    );
  if (missing.length)
    throw new Stop(
      `your login Keychain has no ${missing.join(" or ")} identity for team ${TEAM} (or it has expired, or its private key isn't on this Mac). In Xcode, Settings, Accounts, Manage Certificates, add it (+). Then run this again.`,
    );
  d.out("  for the release run: in Keychain Access, My Certificates, select both identities, File, Export Items, as one .p12 with a password. setup-github.sh asks for it next if GitHub has none; bash release/setup-github.sh --secrets replaces the one there.");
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
    d.out("done: this Mac can release workshop.");
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  }
}

// --check: each part checked, the rest still checked after one fails. Changes nothing.
export async function check(d: Deps): Promise<number> {
  let problems = 0;
  const part = async (title: string, f: () => Promise<void>) => {
    d.out(`== ${title}`);
    try {
      await f();
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      problems++;
      d.out(`  MISSING  ${e.message}`);
    }
  };
  await part("tools", () => tools(d));
  await part("the Sparkle key", async () => {
    d.out("reading the Sparkle key's public half from your login Keychain (allow it if macOS asks) ...");
    const p = await d.generateKeys(["-p"]);
    if (hasNoKey(p)) throw new Stop("there is no Sparkle key in your login Keychain. Run bun release/setup.ts to restore it from its offline backup.");
    if (p.code !== 0) throw new Stop(keysProblem(p, "reading the Sparkle key"));
    const key = keyIn(p.stdout);
    const pinned = pinnedKey(d.plist);
    if (!key) throw new Stop(`generate_keys didn't show a key this can read (${lastLine(p)}). This is a bug in release/setup.ts: report it.`);
    if (key !== pinned) throw new Stop(`the Sparkle key in your login Keychain (${key}) isn't the one app/Info.plist pins (${pinned ?? "none"}). Run bun release/setup.ts.`);
    d.out("  ok       the Sparkle key in your login Keychain is the one the app pins");
    d.out("  NOTE     its offline backup can't be checked from here: keep the drive it is on somewhere safe");
  });
  await part("Developer ID identities", () => identities(d));
  await part("the old release key (retired once v4.0.0-rc.6 is out)", async () => {
    const left = [join(d.root, "signers", "allowed_signers"), join(homedir(), ".ssh", "taskbox-release")].filter((f) => d.exists(f));
    for (const f of left) d.out(`  NOTE     still here: ${f} (docs/secrets.md says how to retire it)`);
    if (!left.length) d.out("  ok       retired");
  });
  await part("GitHub", async () => {
    if ((await d.setupGithub(["--check"])) !== 0) throw new Stop("release/setup-github.sh --check found something missing (above).");
  });
  d.out(problems ? `${problems} part${problems > 1 ? "s" : ""} need${problems > 1 ? "" : "s"} you (above). Nothing was changed.` : "everything a release needs is here. Nothing was changed.");
  return problems ? 1 : 0;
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
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] && args[0] !== "--check")) {
    console.log("usage: bun release/setup.ts [--check]   (set up this Mac to release workshop; --check only checks, and changes nothing)");
    process.exit(2);
  }
  await guardClone(args[0] === "--check");
  process.exitCode = await (args[0] === "--check" ? check : setup)({
    gh: async (a) => (Bun.which("gh") ? spawn(["gh", ...a]) : { code: 127, stdout: "", stderr: "gh: not found" }),
    tool: (p, a) => spawn([p, ...a]),
    generateKeys: async (a) => inherit([(gk ??= await sparkleTool(root, "generate_keys", (l) => console.log(l))), ...a]),
    setupGithub: (a = []) => Bun.spawn(["/bin/bash", join(root, "release", "setup-github.sh"), ...a], { stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, WORKSHOP_CLONE_CHECKED: "1" } }).exited,
    root,
    bunVersion: Bun.version,
    bunPin: versions.bun.version,
    plist: readFileSync(join(root, "app", "Info.plist"), "utf8"),
    exists: existsSync,
    now: new Date(),
    out: (l) => console.log(l),
    ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
  });
}
