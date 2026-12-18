// The bridge from taskbox's own updater to Sparkle, for v4.0.0-rc.6 only: bun release/bridge.ts VERSION, run by the
// owner in the Terminal app. Macs on rc.5 take a release only with a statement signed by the release key they pin
// (signers/allowed_signers), so while that file is in the tree the release run also puts that statement, unsigned,
// in its draft. This shows it, checks it against the draft's own files and the tag, and runs release/publish.ts's
// checks; once the owner presses Enter, it signs the statement with the release key (Touch ID), checks that
// signature as rc.5 will, signs the zip and the feed with the Sparkle key (publish.ts), uploads both, publishes
// the draft and puts the feed up on the release channel (channel.ts): one command. Deleted, with signers/, once rc.6 is out: later releases use bun release/publish.ts.
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describeStatement, NAMESPACE, parseStatement, pkgName, SIGNATURE, STATEMENT, verifySigned, type VerifyDeps } from "../src/release.ts";
import { REVOKES } from "../src/release/revokes.ts";
import { pinnedKey, REPO } from "./appcast.ts";
import { byHand, CHANNEL, putFeed } from "./channel.ts";
import { check, confirm, type Deps as PublishDeps, publishFlags, type Run, sign, signUpdatePath, Stop, tempWork } from "./publish.ts";
import { guardClone } from "./clone.ts";

export const KEY = join(homedir(), ".ssh/taskbox-release/id_ecdsa_sk_rk_taskbox-release");
export type { Run };
export interface Deps extends PublishDeps {
  keygen(args: string[]): Promise<Run>; // /usr/bin/ssh-keygen with the Secure Enclave provider
  verify: VerifyDeps; // ssh-keygen for the check rc.5 makes
  pinned: string; // signers/allowed_signers
  key: string;
}

const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

// The release's notes: how a Mac on rc.5 takes it, at the Mac or reached only remotely. rc.5 stages the pkg in
// ~/Library/Application Support/taskbox/app/.pkg-vVERSION/ (rc.5's updater.ts stage()) and waits for an admin.
// not copy: release notes, read on GitHub, not words taskbox says
export const bridgeNotes = (version: string) => `taskbox ${version}.

A Mac on v4.0.0-rc.5 downloads this by itself, then waits for an admin's approval, once: it updates the VM network filter, which macOS protects. Later updates install with no prompt.

At the Mac: open the Taskbox pkg its notice names, and an admin approves it in Installer.

Over ssh, where Installer can't open: run \`taskbox update\` there first, which downloads this (a Mac checks only hourly, and without it the pkg isn't there yet). Then, as an admin, run this, with ACCOUNT the Mac account taskbox runs as there:

    sudo installer -pkg ~ACCOUNT/"Library/Application Support/taskbox/app/.pkg-v${version}/Taskbox-v${version}.pkg" -target /

Then, if that account isn't logged in at the Mac's screen, log in once (Screen Sharing works) so Taskbox opens again.
`;

export async function bridge(d: Deps, version: string): Promise<number> {
  try {
    const tag = `v${version}`;
    const gh = async (args: string[], what: string) => {
      const r = await d.gh(args);
      if (r.code !== 0) throw new Stop(`${what}: ${r.stderr.trim() || `gh exited ${r.code}`}`);
      return r.stdout;
    };
    const view = JSON.parse(await gh(["release", "view", tag, "--json", "isDraft,assets"], `there's no release ${tag} to sign`)) as { isDraft: boolean; assets: { name: string }[] };
    if (!view.isDraft) throw new Stop(`${tag} is published already: there's nothing to sign`);
    const names = view.assets.map((a) => a.name);
    if (names.includes(SIGNATURE)) throw new Stop(`${tag}'s draft has a ${SIGNATURE} already. Delete it from the draft, then run this again.`);
    for (const n of [STATEMENT, REVOKES, pkgName(version)]) if (!names.includes(n)) throw new Stop(`${tag}'s draft has no ${n}: the release run didn't finish. Re-run it.`);
    await gh(["release", "download", tag, "--dir", d.work, "--pattern", STATEMENT, "--pattern", REVOKES, "--pattern", pkgName(version)], "the draft's files couldn't be downloaded");
    const text = readFileSync(join(d.work, STATEMENT), "utf8");
    const s = parseStatement(text);
    if (!s || s.version !== version) throw new Stop(`the draft's ${STATEMENT} isn't one for ${version} that taskbox reads`);
    for (const n of [REVOKES, pkgName(version)]) if (s.assets[n] !== sha(join(d.work, n))) throw new Stop(`the draft's ${n} isn't the one its statement names. Delete the draft and re-run the release run.`);
    const commit = (await gh(["api", `repos/{owner}/{repo}/commits/${tag}`, "--jq", ".sha"], `${tag} can't be read`)).trim();
    if (commit !== s.commit) throw new Stop(`the statement is for ${s.commit.slice(0, 7)}, and ${tag} is ${commit.slice(0, 7)}`);
    for (const line of describeStatement(s)) d.out(line);
    const draft = await check(d, version);
    await confirm(d.ask, `sign ${tag} with the release key (Touch ID) and your Sparkle key, and publish it`, "stopped: nothing was signed");
    const file = join(d.work, STATEMENT);
    const r = await d.keygen(["-Y", "sign", "-n", NAMESPACE, "-f", d.key, file]);
    if (r.code !== 0) throw new Stop(`ssh-keygen didn't sign: ${r.stderr.trim() || `exit ${r.code}`}. If you cancelled Touch ID, run this again when ready.`);
    const v = await verifySigned(d.verify, { message: new TextEncoder().encode(text), signature: readFileSync(`${file}.sig`), pinned: d.pinned, workRoot: d.work });
    if (!v.ok) throw new Stop(`the signature isn't one rc.5 takes (${v.why}): most likely Touch ID wasn't confirmed. Nothing was uploaded; run this again.`);
    await sign(d, draft);
    await gh(["release", "upload", tag, `${file}.sig`], "the signature couldn't be uploaded");
    await gh(["release", "edit", tag, ...publishFlags(version), "--notes", bridgeNotes(version)], "the draft couldn't be published");
    d.out(`putting its feed up on ${CHANNEL}`);
    const put = await putFeed(d, draft.feed);
    if ("problem" in put) d.out(`  FAILED ${CHANNEL} didn't take it: ${put.problem}. Put it up by hand: ${byHand(tag, REPO)}`);
    else d.out(`  PR: ${put.url} (merges itself once its CI has checked the signature, then deploys)`);
    d.out(`published ${tag}: each Mac on rc.5 needs an admin's approval once, as it updates the VM network filter, which macOS protects; later updates install with no prompt. Over ssh, as an admin: sudo installer -pkg ~ACCOUNT/"Library/Application Support/taskbox/app/.pkg-v${version}/Taskbox-v${version}.pkg" -target / (ACCOUNT: the account taskbox runs as there; run taskbox update there first so the pkg is downloaded), then log in there once if that account isn't (Screen Sharing works) so Taskbox opens again. The release notes say the same.`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.out(`failed   ${e.message}`);
    return 1;
  }
}

if (import.meta.main) {
  const version = process.argv[2];
  if (!version) {
    console.log("usage: bun release/bridge.ts VERSION   (v4.0.0-rc.6 only: sign its statement for Macs on rc.5 and its Sparkle feed, and publish it)");
    process.exit(2);
  }
  await guardClone(false);
  const spawn = async (cmd: string[], env?: Record<string, string>): Promise<Run> => {
    const p = Bun.spawn(cmd, { stdin: "inherit", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };
  const root = join(import.meta.dir, "..");
  const work = tempWork("taskbox-bridge-");
  let tool: string | undefined;
  const verify: VerifyDeps = {
    run: async (cmd, args, o) => {
      const p = Bun.spawn([cmd, ...args], { stdin: o?.stdin === undefined ? "ignore" : new Blob([o.stdin]), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, stdout, stderr };
    },
  };
  try {
    process.exitCode = await bridge(
      {
        gh: (a) => spawn(["gh", ...a]),
        tool: (p, a) => spawn([p, ...a]),
        signUpdate: async (a) => spawn([(tool ??= await signUpdatePath(root, (l) => console.log(l))), ...a]),
        bun: (a) => spawn([process.execPath, ...a]),
        edKey: pinnedKey(readFileSync(join(root, "app", "Info.plist"), "utf8")),
        keygen: (a) => spawn(["/usr/bin/ssh-keygen", ...a], { SSH_SK_PROVIDER: "/usr/lib/ssh-keychain.dylib" }),
        verify,
        pinned: readFileSync(join(root, "signers", "allowed_signers"), "utf8"),
        key: KEY,
        work,
        out: (l) => console.log(l),
        ask: async (q) => (process.stdin.isTTY ? (prompt(q) ?? "") : undefined),
      },
      version,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
