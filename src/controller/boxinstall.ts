// box install: sets up a fresh Mac over LAN SSH. The controller verifies its own release first; taskbox never sees a password.
// The Mac's host key is checked by ssh itself, against a known-hosts file apart from the pairings'.
import { controller } from "../copy/index.ts";
import { BUG } from "../bug.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { EXIT } from "../command.ts";
import { REPO } from "./home.ts";
import { appendEvent } from "./events.ts";
import { readConfig } from "./home.ts";
import { findRelease, get, MAX, releaseNext, releaseProblem, SIGNATURE, STATEMENT, tarballName } from "./releases.ts";
import { footer } from "./screens.ts";
import { SSH, sshPath } from "./ssh.ts";
import { currentTag, pinFile, signersIn, type UpdateDeps } from "./update.ts";
import { existsSync } from "node:fs";
import type { Deps } from "./reach.ts";

export type Gh = (args: string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;
const printable = (s: string, max: number) => s.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, max);

export const GH_AT = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
export function ownerGh(d: Deps): Gh | undefined {
  const at = GH_AT.find((p) => (d.exists ?? existsSync)(p));
  if (!at) return undefined;
  return async (args, stdin) => {
    const r = await d.run(["/usr/bin/env", `HOME=${d.userHome}`, at, ...args], { limitMs: 60_000, maxBytes: 4_000_000, ...(stdin !== undefined ? { stdin: new TextEncoder().encode(stdin) } : {}) });
    return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
}

export const HOST = /^([a-z_][a-z0-9_-]{0,31})@([A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*)$/;
export const FOLDER = "taskbox-install";

export function lanOptions(knownHosts: string): string[] {
  const o = (k: string, v: string | number) => ["-o", `${k}=${v}`];
  return ["-F", "/dev/null", ...o("StrictHostKeyChecking", "ask"), ...o("UserKnownHostsFile", sshPath(knownHosts)), ...o("GlobalKnownHostsFile", "/dev/null"), ...o("IdentitiesOnly", "yes"), ...o("IdentityAgent", "none"), ...o("ForwardAgent", "no"), ...o("ForwardX11", "no"), ...o("ClearAllForwardings", "yes"), ...o("ControlMaster", "no"), ...o("ControlPath", "none"), ...o("PermitLocalCommand", "no"), ...o("ProxyCommand", "none"), ...o("ConnectTimeout", 15)];
}

export interface InstallDeps extends UpdateDeps {
  term?(argv: string[]): Promise<number>;
  gh?: Gh;
  after?(name: string, out: (l: string) => void): Promise<number>;
}

// Read through the admin's own GitHub session: the Mac can't read a private repo before it has an App.
export async function settingsFile(gh: Gh, repo: string): Promise<{ text: string; sha: string } | { why: string }> {
  const head = await gh(["api", "-H", "Accept: application/vnd.github.sha", `repos/${repo}/commits/HEAD`]);
  const sha = head.stdout.trim();
  if (head.code !== 0) return { why: /HTTP 404/.test(head.stderr) ? controller.boxInstallRepoNotReadable(repo) : controller.boxInstallGithubAnswered(printable(head.stderr, 120)) };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { why: controller.boxInstallHeadNotCommit };
  const r = await gh(["api", `repos/${repo}/contents/taskbox.json?ref=${sha}`]);
  if (r.code !== 0) return { why: /HTTP 404/.test(r.stderr) ? controller.boxInstallNoSettingsFile(repo) : controller.boxInstallGithubAnswered(printable(r.stderr, 120)) };
  try {
    const v = JSON.parse(r.stdout) as { content?: unknown; encoding?: unknown };
    if (typeof v.content !== "string" || v.encoding !== "base64") return { why: controller.boxInstallSettingsNoContent };
    const text = Buffer.from(v.content, "base64").toString("utf8");
    if (text.length > 512_000) return { why: controller.boxInstallSettingsTooLarge };
    const o = JSON.parse(text) as unknown;
    if (!o || typeof o !== "object" || Array.isArray(o)) return { why: controller.boxInstallSettingsNotObject };
    return { text, sha };
  } catch {
    return { why: controller.boxInstallSettingsNotJson };
  }
}

export function boxNameOf(text: string): string | undefined {
  try {
    const n = (JSON.parse(text) as { runnerNamePrefix?: unknown }).runnerNamePrefix;
    return typeof n === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(n) ? n.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export async function boxInstall(d: InstallDeps, host: string, settings: string | undefined, out: (l: string) => void): Promise<number> {
  const stop = (line: string, next: string, code: number = EXIT.failed) => {
    for (const l of [line, ...footer(controller.boxInstallNothingInstalled, controller.boxInstallNothingChanged, next)]) out(l);
    return code;
  };
  const m = HOST.exec(host);
  if (!m) return stop(controller.boxInstallNeedsHost, controller.boxInstallTypeAgain, EXIT.usage);
  if (settings === undefined || !REPO.test(settings)) return stop(controller.boxInstallNeedsSettings, controller.boxInstallTypeAgain, EXIT.usage);
  if (!d.tty || !d.term) return stop(controller.boxInstallNeedsTerminal, controller.boxInstallTypeInTerminal, EXIT.usage);
  const c = readConfig(d.home);
  if (!c.ok || !c.config.source) return stop(controller.boxInstallNotController, controller.boxInstallInstallController);
  const tag = currentTag(d.home);
  if (!tag) return stop(controller.boxInstallNoReleaseInUse, controller.boxInstallTypeSelfUpdate);
  const signers = existsSync(pinFile(d.home)) ? pinFile(d.home) : signersIn(join(d.home.current, "app"));

  out(controller.boxInstallStart(tag, m[2]!, m[1]!));
  out(controller.boxInstallFetching);
  const found = await findRelease(d.fetch, c.config.source, tag, 15_000, c.config.channel);
  if (!found.ok) return stop(releaseProblem(found.why, c.config.source, tag), releaseNext(found.why, controller.boxInstallNextNoSuchTag, controller.boxInstallAgain));
  const files: Record<string, Uint8Array> = {};
  for (const [name, max] of [[STATEMENT, MAX[STATEMENT]], [SIGNATURE, MAX[SIGNATURE]], [tarballName(tag), MAX.tarball]] as const) {
    const g = await get(d.fetch, found.value.assets[name]!, max, name === tarballName(tag) ? 600_000 : 30_000);
    if (!g.ok) return stop(releaseProblem(g.why, c.config.source, tag), releaseNext(g.why, BUG, controller.boxInstallAgain));
    files[name] = g.value;
  }
  const work = join(d.home.dir, `.box-install-${randomBytes(6).toString("hex")}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    const v = await d.verify({ statement: files[STATEMENT]!, signature: files[SIGNATURE]!, tarball: files[tarballName(tag)]!, workRoot: work, installed: null, signers, want: tag, channel: c.config.channel });
    if (!v.ok) return stop(controller.boxInstallNotInstalled(v.why.replace(/[^\x20-\x7e]/g, "").slice(0, 160)), BUG);
    const gh = d.gh ?? ownerGh(d);
    if (!gh) return stop(controller.boxInstallNoGh, controller.boxInstallInstallGh);
    out(controller.boxInstallSettingsFrom(settings));
    const sf = await settingsFile(gh, settings);
    if ("why" in sf) return stop(controller.boxInstallSettingsNotRead(sf.why), controller.boxInstallGhAuthStatus);
    files["taskbox.json"] = new TextEncoder().encode(sf.text);
    files["taskbox.json.commit"] = new TextEncoder().encode(`${sf.sha}\n`);
    for (const [name, data] of Object.entries(files)) writeFileSync(join(work, name), data, { mode: 0o600 });

    const lan = lanOptions(join(d.home.dir, "known_hosts.lan"));
    const term = d.term;
    out(controller.boxInstallCopying(FOLDER, m[2]!, m[1]!));
    if ((await term([SSH, ...lan, host, `/bin/rm -rf ${FOLDER} && /bin/mkdir -m 700 ${FOLDER}`])) !== 0) return stop(controller.boxInstallSshNoReach(host), controller.boxInstallTurnOnRemoteLogin);
    const scp = ["/usr/bin/scp", ...lan, ...Object.keys(files).map((n) => join(work, n)), `${host}:${FOLDER}/`];
    if ((await term(scp)) !== 0) return stop(controller.boxInstallNotCopied, controller.boxInstallRunAgain);

    out(controller.boxInstallInstalling);
    const t = tarballName(tag);
    const run = `cd ${FOLDER} && /bin/rm -rf taskbox && /usr/bin/tar -xzf ${t} && /bin/sh taskbox/install.sh --settings ${settings}`;
    const code = await term([SSH, "-t", ...lan, host, run]);
    if (code !== 0) {
      appendEvent(d.home, d.now(), "box.install-failed", controller.boxInstallFailedEvent(m[2]!), { host: m[2]!, tag });
      return stop(controller.boxInstallStopped(m[2]!, code), controller.boxInstallFixThenRun);
    }

    out(controller.boxInstallClosing);
    await term([SSH, "-t", ...lan, host, "/usr/bin/sudo /bin/launchctl disable system/com.openssh.sshd && /usr/bin/sudo /bin/launchctl bootout system/com.openssh.sshd && /usr/bin/sudo /sbin/shutdown -r +1"]);
    const back = await d.run([SSH, ...lan, "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, "true"], { limitMs: 20_000, maxBytes: 4_000 });
    const off = back.code !== 0;
    appendEvent(d.home, d.now(), "box.installed", controller.boxInstalledEvent(tag, m[2]!), { host: m[2]!, tag, remoteLoginOff: off });
    out(off ? controller.boxInstallRemoteLoginOff(m[2]!) : controller.boxInstallRemoteLoginStillOn(m[2]!));
    // An admin checks the release keys at the Mac's screen. Nothing is pinned from this controller's word alone.
    out(controller.boxInstallAtScreen(m[2]!));
    const name = boxNameOf(sf.text);
    if (!off || !name || !d.after) {
      for (const l of footer(controller.boxInstallNow(tag, m[2]!), controller.boxInstallDid, controller.boxInstallNext)) out(l);
      return off ? EXIT.ok : EXIT.failed;
    }
    await d.ask(controller.boxInstallPressReturn);
    out(controller.boxInstallPairing(name));
    return await d.after(name, out);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
