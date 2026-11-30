// The first install of a box, from a signed release. Runs as root, at the box's keyboard or through taskbox box install's ssh -t.
// The release is verified against the release keys this copy pins before anything is unpacked or installed. No GitHub App or token takes part.
import { bug, BUG } from "./bug.ts";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  openSync,
  writeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DOWNLOAD_LIMIT_MS, GitHubError } from "./ghfail.ts";
import { readInstallId } from "./answers.ts";
import { allOk, type Check, type CheckContext, hashTree, macos, runChecks } from "./checks.ts";
import { rows } from "./rows/index.ts";
import { kitFor, type EngineName } from "./vm.ts";
import { GUARDWATCH_LABEL, watchPaths } from "./guardwatch.ts";
import { tidyRetired } from "./retired.ts";
import { AGENT_LABEL, awayOf, LAUNCHCTL_MS, type Config, GATE_SHELL, GUARD_LABEL, loadConfigFrom, previousLabels, REMOTE_SHELL, TAILNET_TAG, tagOf, TAILSCALED_LABEL, type Installed, loadVersions, type Paths, type Pin } from "./config.ts";
import { gitTreeSha, SAFE_UNTAR, SIGNERS_IN_TREE, TARBALL_LIMIT, UNPACKED_LIMIT, unpackRelease } from "./hop.ts";
import { clean } from "./progress.ts";
import { commandLinkFix, commandLinkProblem, placeCommandLink, prune, relink, swapIn, withUpdateLock } from "./layout.ts";
import { poolOf, unknownAccountKeys, workspacesProblem } from "./access.ts";
import { type AccountDeps, type AccountEvent, agentSteps, applyAccountsStep, applyOldAgentStep, applyScreenSharing, ensureUnlock, guidOf, isAgentRole, makeAgent, makeService, planAccountsStep, planAgent, planScreenSharing, planService, readRecord, recordedIds, screenSharingLines, uidOf as accountUid, writeRecord } from "./accounts.ts";
import { eventLog } from "./core/events.ts";
import { rootStateOf } from "./core/paths.ts";
import { poolTrust } from "./core/approvers.ts";
import { asNobody, keyChangeVerifier, verifyFolder } from "./workspace/approval.ts";
import { approverLine, approverPlan, fingerprint, type Pin as KeyPin, type KeyChange, ROTATE_ASK, rotateConfirmed, type Verifier } from "./approver.ts";
import { type PoolRecord, readPin, readPoolRecord, writePin } from "./pin.ts";
import { EMBEDDED } from "./embedded.ts";
import { describeStatement, SIGNATURE, signerLines, signerPrints, STATEMENT, type Statement, verifyRelease, type VerifyDeps } from "./release.ts";
import { writeTrust } from "./trust.ts";
import { SUDO } from "./elevate.ts";
import { type InstallRecord, writeInstallRecord } from "./update/records.ts";
import { settingsFilesForApp, SHA, updateState, writeInForce, writeValidated } from "./settings/inforce.ts";
import { validateCommit } from "./settings/commit.ts";
import { thisBox } from "./settings/repo.ts";
import { writeBoxKeys } from "./connectflow.ts";
import type { Log } from "./log.ts";
import type { Sys } from "./sys.ts";
import { placeTailscaledLog } from "./tslog.ts";
import { keepSocket, newSocketMemory } from "./tssocket.ts";
import { TAILSCALE_OFF } from "./tsrotate.ts";

export interface InstallDeps {
  sys: Sys;
  paths: Paths;
  log: Log;
  say(line: string): void;
  ask(prompt: string): Promise<string>;
  chown(path: string, uid: number, gid: number, recursive?: boolean): void;
  owner: string;
  ownerHome: string;
  workRoot: string;
  release: string;
  settingsRepo: string;
  guestTest?: boolean;
  signers?: string;
  keygen?: VerifyDeps;
  rootUid?: number;
  tty(argv: string[]): number;
  verify?: Verifier;
}

export const RELEASE_FILES = { statement: STATEMENT, signature: SIGNATURE, settings: "taskbox.json", commit: "taskbox.json.commit" } as const;
const TARBALL_FILE = /^taskbox-v[0-9][0-9A-Za-z.-]{0,40}\.tar\.gz$/;
const SMALL_MAX = 16_384;
const SETTINGS_MAX = 512_000;
export const GUEST_SKIPS = ["FileVault's disk unlock", "the Tailscale sign-in", "the GitHub Apps (connect github)"] as const;
// A guest's SSH is how it is reached, and Tart's macOS images run with SIP off.
export const GUEST_ROWS = ["Sharing services off", "FileVault", "System Integrity Protection", "SSD health", "Free disk"];

// Anything that throws, the folder included, is a refusal (approverPlan).
export const updateVerifier =
  (d: Pick<InstallDeps, "sys" | "paths" | "chown" | "rootUid">): Verifier =>
  (o) =>
    keyChangeVerifier({ run: asNobody(d.sys), tmp: verifyFolder(d.paths.verifyTmp, { chown: d.chown, rootUid: d.rootUid }) })(o);

export const CANT_REACH = "taskbox can't reach GitHub. Check the box's network, then run the install again.";
const NET_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EAI_AGAIN", "ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket", "UND_ERR_CONNECT_TIMEOUT"]);

export function cantReach(e: unknown): boolean {
  if (e instanceof GitHubError && (e.kind === "network" || e.kind === "timeout")) return true;
  for (let x = e as { code?: unknown; name?: unknown; cause?: unknown } | undefined, n = 0; x && n < 4; x = x.cause as typeof x, n++) {
    if (typeof x.code === "string" && NET_CODES.has(x.code)) return true;
    if (x.name === "TimeoutError") return true;
  }
  return false;
}

export class Stop extends Error {
  constructor(
    message: string,
    readonly owner = false,
  ) {
    super(message);
  }
}

export function earlierWorkspaces(pin: KeyPin, pool: PoolRecord | "bad"): string[] {
  const out: string[] = [];
  if (pin.state === "pinned") out.push(`Approver key: an earlier install on this box pinned ${fingerprint(pin.key)}, and this install keeps it. If that isn't your key, type no, then taskbox key reset approver once taskbox is installed.`);
  else if (pin.state === "cleared") out.push("Approver key: an earlier install on this box cleared its key, and the keys it cleared stay refused.");
  else if (pin.state === "bad") out.push("Approver key: an earlier install left a pinned key taskbox can't read, so no new key is taken until taskbox key reset approver.");
  if (pool === "bad") out.push("The workspace account's record from an earlier install can't be read, so taskbox leaves that account alone.");
  else for (const name of Object.keys(pool.made)) out.push(`The workspace account ${name}, from an earlier install, stays, and keeps its files.`);
  return out;
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

async function fetchPinned(d: InstallDeps, name: string, pin: Pin, dir: string, headers: Record<string, string> = {}): Promise<string> {
  if (!/^https:\/\//.test(pin.url)) throw new Stop(`${name}'s pin isn't an https address. ${bug("Nothing else was installed.")}`);
  const res = await d.sys.fetch(pin.url, { redirect: "follow", signal: d.sys.timeout(DOWNLOAD_LIMIT_MS), headers: { "User-Agent": "taskbox", ...headers } });
  if (!res.ok) throw new Stop(`could not download ${name} (${res.status}). Nothing else was installed.`, true);
  const data = new Uint8Array(await res.arrayBuffer());
  if (sha256(data) !== pin.sha256) throw new Stop(`${name} ${pin.version} does not match its pin. Nothing else was installed.`);
  const file = join(dir, name + (pin.url.endsWith(".zip") ? ".zip" : ".tar.gz"));
  writeFileSync(file, data);
  return file;
}

const uidOf = (d: Pick<InstallDeps, "sys">, user: string) => accountUid(d.sys, user);

export { TAILSCALE_OFF };

export const hasState = (d: Pick<InstallDeps, "paths">, home: string) => existsSync(join(home, ".taskbox", d.paths.project)) || existsSync(join(home, ".taskbox", "app-key.pem"));
const stateOf = (d: InstallDeps) => (service: string) => hasState(d, join(dirname(d.paths.serviceHome), service));
const stateIn = (d: InstallDeps) => () => {
  const users = dirname(d.paths.serviceHome);
  try {
    return readdirSync(users).filter((n) => !n.startsWith(".") && hasState(d, join(users, n)));
  } catch {
    return [];
  }
};
const AGAIN = "Run the install again";
type AgentDeps = Pick<InstallDeps, "sys" | "paths" | "say" | "ask" | "tty" | "chown" | "rootUid"> & { again?: string };
const accountDeps = (d: AgentDeps): AccountDeps => ({ sys: d.sys, say: d.say, ask: d.ask, tty: d.tty, chown: d.chown, rootUid: d.rootUid ?? 0, recorded: () => recordedIds(d.paths.accountsRecord, d.paths.poolRecord, d.rootUid ?? 0), again: d.again ?? AGAIN });
const accountEvent = (d: Pick<InstallDeps, "sys" | "paths" | "rootUid">): AccountEvent => {
  const log = eventLog("guard", { dir: rootStateOf(d.paths).events, owner: d.rootUid ?? 0 }, d.sys);
  return (type, subject, text) => void log.write({ type, subject, actor: "install", text });
};
const agentHomeFor = (d: Pick<InstallDeps, "paths">, user: string) => join(dirname(dirname(d.paths.opt)), "private/var", `taskbox-${user}`);

function plist(template: string): string {
  if (/SENTRY/.test(template)) throw new Stop("the LaunchAgent sets a Sentry variable");
  return template;
}

// As nobody, with PATH only, from a folder made readable to it.
const nobodyKeygen = (sys: Pick<Sys, "run">): VerifyDeps => ({ readable: true, run: (cmd, args, opts) => sys.run(SUDO, ["-n", "-u", "nobody", "--", "/usr/bin/env", "-i", "HOME=/var/empty", "PATH=/usr/bin:/bin", cmd, ...args], opts) });

function small(dir: string, name: string, max: number): Uint8Array | undefined {
  const path = join(dir, name);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size > max) throw new Stop(`${name} in the release folder isn't a file taskbox reads. Nothing was installed.`);
  return new Uint8Array(readFileSync(path));
}

export function releaseFiles(dir: string): { statement: Uint8Array; signature: Uint8Array; tarball: string } {
  const statement = small(dir, RELEASE_FILES.statement, SMALL_MAX);
  const signature = small(dir, RELEASE_FILES.signature, SMALL_MAX);
  const tarballs = readdirSync(dir).filter((n) => TARBALL_FILE.test(n));
  if (!statement || !signature || tarballs.length !== 1) {
    throw new Stop(`The release isn't complete beside install.sh: it takes ${RELEASE_FILES.statement}, ${RELEASE_FILES.signature} and one taskbox-vX.Y.Z.tar.gz from the release page, in one folder. Nothing was installed.`, true);
  }
  return { statement, signature, tarball: join(dir, tarballs[0]!) };
}

export function settingsIn(dir: string, repo: string): { text: string; sha: string } {
  const text = small(dir, RELEASE_FILES.settings, SETTINGS_MAX);
  const commit = small(dir, RELEASE_FILES.commit, 128);
  const sha = commit ? new TextDecoder().decode(commit).trim() : "";
  if (!text || !SHA.test(sha)) throw new Stop(`The settings from ${repo} aren't beside install.sh: taskbox box install puts them there, and install.sh --settings reads a public settings repo itself. Nothing was installed.`, true);
  return { text: new TextDecoder().decode(text), sha };
}

// Listing and unpacked size are checked and every restoring flag is off before the tree, which may hold no link or odd file.
async function stageTree(d: InstallDeps, tarball: string, dir: string, st: Statement, pinned: string): Promise<string | undefined> {
  const stop = await unpackRelease(d.sys, tarball, dir);
  if (stop) return stop.step === "size" ? "its files are larger than taskbox takes, or it isn't gzip" : stop.step === "list" ? (stop.why ?? "tar couldn't list it") : "it didn't unpack";
  refuseOddEntries(dir);
  let tree: string;
  try {
    tree = gitTreeSha(dir);
  } catch (e) {
    return `it holds ${(e as Error).message}`;
  }
  if (tree !== st.tree) return "its files aren't the tree its statement names";
  const carried = existsSync(join(dir, SIGNERS_IN_TREE)) ? readFileSync(join(dir, SIGNERS_IN_TREE), "utf8") : "";
  const same = signerLines(carried).sort().join("\n") === signerLines(pinned).sort().join("\n");
  return same ? undefined : "it pins other release keys than this copy of taskbox";
}

export async function install(d: InstallDeps): Promise<void> {
  return withUpdateLock(
    d.paths,
    () => d.sys.now(),
    () => {
      throw new Stop("An update, undo or rollback is running. Nothing was installed. Run the install again once it ends.", true);
    },
    () => installUnlocked(d),
  );
}

async function installUnlocked(d: InstallDeps): Promise<void> {
  const root = d.rootUid ?? 0;
  const guest = d.guestTest === true;
  // A guest test skips FileVault, Tailscale and rows a box must pass, so it runs only in a VM.
  if (guest && (await d.sys.run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], { timeoutMs: 10_000 })).stdout.trim() !== "1") {
    throw new Stop("install.sh --guest-test runs only in a VM: this Mac isn't one. Nothing was installed. On a box, run install.sh without it.", true);
  }
  const set = settingsIn(d.release, d.settingsRepo);
  let raw: Record<string, unknown>;
  try {
    const v = JSON.parse(set.text) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("it isn't a JSON object");
    raw = v as Record<string, unknown>;
  } catch (e) {
    throw new Stop(`taskbox.json from ${d.settingsRepo} isn't JSON taskbox reads (${clean((e as Error).message).slice(0, 80)}). Nothing was installed. Fix it in a PR there, then run the install again.`, true);
  }
  let cfg: Config;
  try {
    cfg = loadConfigFrom(raw);
  } catch (e) {
    throw new Stop(`taskbox.json from ${d.settingsRepo} can't be used: ${clean((e as Error).message).replace(/^taskbox\.json: /, "").slice(0, 160)}. Nothing was installed. Fix it in a PR there, then run the install again.`, true);
  }

  // The box's own settings are made true first, so the preflight confirms them rather than refusing one taskbox could set.
  const ctx: CheckContext = { sys: d.sys, cfg, paths: d.paths, uid: 0, serviceUid: undefined };
  const version = await runChecks([["macOS version", macos]], ctx);
  if (allOk(version)) await settleBox(d, cfg);
  const checked = allOk(version) ? await runChecks(rows("preflight", ctx), ctx) : version;
  const pre = guest ? checked.map((c) => (GUEST_ROWS.includes(c.name) && c.status === "FAIL" ? { ...c, status: "SKIP" as const, detail: `a guest test skips it: ${c.detail}` } : c)) : checked;
  printChecks(d, pre);
  if (!allOk(pre)) throw new Stop("A preflight check failed. Nothing was installed.", true);

  // Checked before anything is unpacked; made only after the yes.
  const plan = await planService(accountDeps(d), d.paths.service, readRecord(d.paths.accountsRecord), stateOf(d), stateIn(d));
  if (typeof plan === "string") throw new Stop(plan, true);
  // taskbox goes on every user's PATH through /usr/local/bin, so that folder must be root's alone.
  const linkWhy = commandLinkProblem(d.paths, root, false);
  if (linkWhy) throw new Stop(`${linkWhy}, so taskbox can't put its command there. Nothing was installed. ${commandLinkFix(linkWhy)}`, true);

  const work = mkdtempSync(join(d.workRoot, "taskbox-"));
  chmodSync(work, 0o755); // ssh-keygen reads its folder as nobody
  try {
    // The signature against the keys this copy pins comes before the statement, the hash and the tree.
    const rel = releaseFiles(d.release);
    const pinned = d.signers ?? EMBEDDED["signers/allowed_signers"];
    const free = freeBytes(d.workRoot);
    if (free !== undefined && free < TARBALL_LIMIT + UNPACKED_LIMIT) throw new Stop(`${d.workRoot} has less than ${Math.round((TARBALL_LIMIT + UNPACKED_LIMIT) / 1e9)} GB free for the release. Nothing was installed.`, true);
    const size = lstatSync(rel.tarball).size;
    if (size > TARBALL_LIMIT) throw new Stop(`${basename(rel.tarball)} is larger than taskbox takes. Nothing was installed.`);
    const tarballSha256 = sha256(new Uint8Array(readFileSync(rel.tarball)));
    const v = await verifyRelease(d.keygen ?? nobodyKeygen(d.sys), { statement: rel.statement, signature: rel.signature, pinned, workRoot: work, installed: null, tarballSha256 });
    if (!v.ok) throw new Stop(`The release wasn't installed: ${v.why}. Nothing was installed.`, v.code === "hash" || v.code === "signature");
    const st = v.statement;
    if (st.tarball !== basename(rel.tarball)) throw new Stop(`The signed statement names ${st.tarball}, and the folder holds ${basename(rel.tarball)}. Nothing was installed.`, true);
    const src = join(work, "app");
    const why = await stageTree(d, rel.tarball, src, st, pinned);
    if (why) throw new Stop(`${st.tag}'s tarball can't be installed: ${why}. ${bug("Nothing was installed.")}`);

    const c = validateCommit({ sha: set.sha, repo: d.settingsRepo, box: boxName(cfg), product: set.text, overlay: undefined, now: d.sys.now() });
    if (!c.ok) throw new Stop(`taskbox.json from ${d.settingsRepo} can't be used: ${c.why}. Nothing was installed. Fix it in a PR there, then run the install again.`, true);
    const accounts = cfg.accounts;
    // The agent is an account taskbox made, and only that: any other is refused here, with nothing changed.
    const agentPlan = accounts.agent !== undefined ? await planAgent(d.sys, accounts.agent, readRecord(d.paths.accountsRecord), REMOTE_SHELL) : {};
    if ("stop" in agentPlan) throw new Stop(agentPlan.stop, agentPlan.owner);
    const wsWhy = workspacesProblem({ approverKey: raw.approverKey, approverKeyChange: raw.approverKeyChange, accounts }); // shape, not trust
    if (wsWhy) throw new Stop(`taskbox.json from ${d.settingsRepo} can't turn workspaces on (${wsWhy.replace(/^taskbox\.json: /, "")}). Nothing was installed. Fix it in a PR there.`, true);
    const pinNow = readPin(d.paths.approverPin, root);
    const approver = await approverPlan(pinNow, raw.approverKey as string | undefined, raw.approverKeyChange as KeyChange | undefined, readInstallId(d.paths.installId, root), d.verify ?? updateVerifier(d)); // not trust: approverPlan decides, against the pin
    if ("refuse" in approver) throw new Stop(approver.refuse, true);
    // approvers.json alone decides it, not the settings' own key.
    const trusted = poolTrust(rootStateOf(d.paths).approvers, root);
    const step = await planAccountsStep(d.sys, d.paths, accounts, poolOf(accounts, trusted), d.paths.agent, REMOTE_SHELL, root);
    const list = await planScreenSharing(d.sys, accounts.people, readRecord(d.paths.accountsRecord), step.people);

    d.say("This installs:");
    for (const l of describeStatement(st)) d.say(l);
    d.say(`  Signed:  ${v.signer ?? "a release key"}, a key this copy of taskbox pins`);
    d.say(`  Settings: taskbox.json from ${d.settingsRepo}, commit ${set.sha.slice(0, 7)}`);
    if (plan.make) d.say(guest ? `  It also makes the account ${d.paths.service}, which runs jobs.` : `  It also makes the account ${d.paths.service}, which runs jobs. You type its password, then your admin name and password, then its password again, so it can unlock the disk.`);
    else if (plan.ask) d.say(`  ${plan.ask}`);
    if (agentPlan.line) d.say(`  ${agentPlan.line}`);
    const keyLine = approverLine(approver);
    if (keyLine) d.say(`  ${keyLine}`);
    for (const l of earlierWorkspaces(pinNow, readPoolRecord(d.paths.poolRecord, root))) d.say(`  ${l}`);
    for (const l of step.lines) d.say(`  ${l}`);
    // Passed over, so a box reads a newer release's block, but never without a word: a typo shows here.
    const unknown = unknownAccountKeys(raw.accounts).map((k) => k.replace(/[^\x20-\x7e]/g, "").slice(0, 40));
    if (unknown.length) d.say(`  This taskbox passes over keys it doesn't know in taskbox.json: ${unknown.map((k) => `accounts.${k}`).join(", ")}. If one is a typo, don't type yes: fix it in a PR in ${d.settingsRepo}.`);
    if (typeof list === "string") d.say(`  ${list}, so it leaves the list as it is. taskbox check says what's on it.`);
    else for (const l of screenSharingLines(list)) d.say(`  ${l}`);
    if (guest) for (const s of GUEST_SKIPS) d.say(`  Guest test: skips ${s}.`);
    else {
      d.say(`  Before you type yes: in Tailscale's admin console, Access controls, add this to "tagOwners", with your Tailscale login in place of YOUR_LOGIN, and save:`);
      d.say(`    "${tagOf(cfg)}": ["YOUR_LOGIN"]`);
    }
    // A new key asks its own question, apart from the yes: the admin reads the fingerprint to type it.
    if (approver.change === "rotate" && (guest || !rotateConfirmed(approver.fingerprint, await d.ask(ROTATE_ASK)))) throw new Stop(`That isn't the end of ${approver.fingerprint}, so the box keeps ${approver.from}. Nothing was installed.`, true);
    const answer = guest ? "yes" : (await d.ask(`Type yes to install ${clean(st.version).slice(0, 24)}: `)).trim().toLowerCase();
    if (guest) d.say(`Guest test: yes to ${st.version}, as typed.`);
    if (answer !== "yes") throw new Stop(`You typed "${answer.replace(/[^\x20-\x7e]/g, "").slice(0, 40)}". Stopped. Nothing was installed.`);
    const claimed = "claim" in agentPlan && agentPlan.claim === true && accounts.agent !== undefined;
    if (claimed && (guest || (await d.ask(`Type ${accounts.agent} to let taskbox take that account as its agent: `)).trim() !== accounts.agent)) {
      throw new Stop(`That isn't ${accounts.agent}, so taskbox doesn't take it as the agent. Nothing was installed. Name a new account in accounts.agent, and taskbox makes it.`, true);
    }

    const made = plan.make ? await makeService(accountDeps(d), d.paths.service, d.paths.accountsRecord, guest ? randomBytes(24).toString("base64url") : undefined) : plan.uid;
    if (typeof made === "string") throw new Stop(made, true);
    const serviceUid = made;
    if (guest) d.say(`  Guest test: skipped ${GUEST_SKIPS[0]} for ${d.paths.service}.`);
    else {
      const unlockWhy = await ensureUnlock(accountDeps(d), d.paths.service);
      if (unlockWhy) throw new Stop(`${unlockWhy} Nothing else was installed.`, true);
    }
    // The service whose state this box keeps, so a later install refuses to leave it behind.
    const rec = readRecord(d.paths.accountsRecord);
    if (rec.inUse?.service !== d.paths.service) writeRecord(d, d.paths.accountsRecord, { ...rec, inUse: { service: d.paths.service } });
    if (accounts.agent !== undefined) await placeAgent(d, accounts.agent, agentHomeFor(d, accounts.agent), claimed);
    const stepDone = await applyAccountsStep(accountDeps(d), d.paths, step, { poolShell: GATE_SHELL, event: accountEvent(d) });
    for (const l of stepDone.said) d.say(`  ${l}`);
    if (stepDone.stop) throw new Stop(stepDone.stop, true);
    if (approver.change === "first" || approver.change === "rotate") writePin(d, d.paths.approverPin, { key: approver.key, gen: approver.gen, cleared: approver.cleared });

    const versions = loadVersions(src);
    const files: Record<string, string> = {};
    const hex = (x: unknown) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
    const ts = versions.tailscale;
    if (!ts || typeof ts.url !== "string" || !hex(ts.sha256) || !hex(ts.files?.tailscale) || !hex(ts.files?.tailscaled)) throw new Stop(`This release pins no tailscaled download, so nothing else was installed. ${BUG}`);
    if (cfg.linux && !versions.runnerLinux) throw new Stop(`taskbox.json has a Linux kind, and this release pins no Linux runner, so nothing else was installed. ${BUG}`);
    const kit = kitFor(cfg.engine);
    for (const name of ["bun", ...kit.pins, "runner", ...(cfg.linux ? (["runnerLinux"] as const) : []), "tailscale"] as const) {
      const pin: Pin = name === "tailscale" ? { version: ts.version, url: ts.url, sha256: ts.sha256 } : versions[name]!;
      d.say(`  Downloading ${name} ${pin.version}...`);
      // Its API address gives the bytes for this Accept.
      files[name] = await fetchPinned(d, name, pin, work, name === "tailscale" ? { Accept: "application/octet-stream" } : {});
      d.say(`  ${name} ${pin.version}: matches its pin`);
    }

    mkdirSync(dirname(d.paths.opt), { recursive: true });
    placeShared(d.paths, serviceUid, (path, uid, gid) => d.chown(path, uid, gid), root);
    placeInstallId(d.paths, (path, uid, gid) => d.chown(path, uid, gid), root);
    const next = mkdtempSync(`${dirname(d.paths.opt)}/taskbox-${st.version}-`);
    mkdirSync(join(next, "bin"), { recursive: true });
    mkdirSync(join(next, "runner"), { recursive: true });
    renameSync(src, join(next, "app"));
    await mustRun(d, "/usr/bin/ditto", ["-x", "-k", files.bun!, join(work, "bun")]);
    cpSync(join(work, "bun/bun-darwin-aarch64/bun"), join(next, "bin/bun"));
    await kit.place({ files, work, next, run: (cmd, args) => mustRun(d, cmd, args), setuid: (path) => setSetuid(d.sys, path) });
    cpSync(files.runner!, join(next, "runner/actions-runner.tar.gz"));
    if (files.runnerLinux) cpSync(files.runnerLinux, join(next, "runner/actions-runner-linux.tar.gz"));
    mkdirSync(join(work, "tailscale"));
    await mustRun(d, "/usr/bin/tar", ["-xzf", files.tailscale!, "-C", join(work, "tailscale"), ...SAFE_UNTAR]);
    for (const b of ["tailscale", "tailscaled"] as const) {
      const from = join(work, "tailscale", b);
      if (!existsSync(from) || lstatSync(from).isSymbolicLink() || !lstatSync(from).isFile()) throw new Stop(`the tailscale download has no ${b}. ${bug("Nothing else was installed.")}`);
      if (sha256(new Uint8Array(readFileSync(from))) !== ts.files![b]) throw new Stop(`${b} doesn't match its pin. ${bug("Nothing else was installed.")}`);
      cpSync(from, join(next, "bin", b));
    }
    symlinkSync("../app/src/cli.ts", join(next, "bin/taskbox"));
    symlinkSync("../app/src/shell.ts", join(next, "bin/taskbox-shell"));
    symlinkSync("../app/src/gate.ts", join(next, "bin/taskbox-gate"));
    d.chown(next, 0, 0, true);
    await mustRun(d, "/bin/chmod", ["-R", "go-w", next]);
    chmodSync(next, 0o755); // mkdtemp makes it 700, and the service runs the loop from it
    for (const f of ["bin/bun", "bin/tailscale", "bin/tailscaled", "app/src/cli.ts", "app/src/shell.ts", "app/src/gate.ts"]) chmodSync(join(next, f), 0o755);
    await kit.finish(next, d.paths.service, (path) => setSetuid(d.sys, path), (cmd, args) => mustRun(d, cmd, args));
    const at = d.sys.now();
    const statementText = new TextDecoder().decode(rel.statement);
    const signatureText = new TextDecoder().decode(rel.signature);
    const record: InstallRecord = { v: 1, version: st.version, statement: statementText, signature: signatureText, sha256: st.sha256, settingsCommit: set.sha, at, by: `install by ${d.owner}`.slice(0, 120), from: null, ended: "installed" };
    writeInstallRecord(next, record, { rootUid: root, chown: d.chown });
    const v2: Installed = { commit: st.commit, pr: st.pr, title: `taskbox ${st.version}`, mergedAt: st.mergedAt, tag: st.tag, installedAt: new Date(at).toISOString(), files: hashTree(next), format: 2, release: { repo: cfg.publicRepo ?? "", statement: statementText.replace(/\n$/, ""), signature: signatureText, signer: v.signer ?? "" }, v3Since: v3SinceFor(d.paths, new Date(at).toISOString()) };
    writeFileSync(join(next, "installed.json"), JSON.stringify(v2, null, 2), { mode: 0o644 });
    d.chown(join(next, "installed.json"), 0, 0);

    // The guard's settings op reads the repo from here on.
    const sf = settingsFilesForApp(d.paths.app);
    writeValidated(sf, c.v, { rootUid: root, chown: d.chown });
    writeInForce(sf, { v: 1, sha: c.v.sha, at, held: [], doc: c.v.doc, overlayKeys: [], overlayIgnored: [], unknown: c.v.unknown }, { rootUid: root, chown: d.chown });
    await updateState(sf, { rootUid: root, chown: d.chown }, (s) => ({ state: { ...s, repo: d.settingsRepo, inUse: c.v.sha }, out: undefined }));
    writeBoxKeys({ boxFile: d.paths.boxSettings, rootUid: root, chown: d.chown, say: () => {} }, { settingsRepo: d.settingsRepo });
    // The release keys it pins wait for an admin's yes at the box's own screen (trust.ts): until then
    // the box takes no update and starts no workspace. A guest test has no screen to check them at.
    if (!guest) writeTrust(d.paths, { v: 1, signers: signerPrints(pinned).slice(0, 4), placedAt: at }, { rootUid: root, chown: d.chown });

    // An install run again over one that stopped keeps that one for undo.
    let old: string | undefined;
    try {
      old = swapIn(d.paths, next);
    } catch (e) {
      rmSync(next, { recursive: true, force: true });
      throw new Stop(`${(e as Error).message}. Nothing else was installed.`);
    }
    if (old) {
      try {
        relink(d.paths.prev, basename(old));
        d.chown(d.paths.prev, 0, 0);
        await keepInert(d.sys, old);
      } catch (e) {
        rmSync(d.paths.prev, { force: true });
        d.say(`The install before wasn't kept, so undo has nothing to go back to: ${(e as Error).message}`);
      }
    }
    prune(d.paths);
    rmSync(d.paths.pathsD, { force: true });
    placeCommandLink(d.paths, (path, uid, gid) => d.chown(path, uid, gid));
    if (typeof list !== "string" && (list.make || list.add.length || list.drop.length)) {
      const failed = await applyScreenSharing(accountDeps(d), list, d.paths.accountsRecord);
      d.say(failed.length ? `  Screen Sharing's list: ${failed.join("; ")}. taskbox check says what's on it.` : "  Screen Sharing's list: changed as above.");
    }
    // Root's, group admin, mode 640, so only admins read the tailnet users it names (tslog.ts).
    try {
      placeTailscaledLog(d.paths, (path, uid, gid) => d.chown(path, uid, gid), root);
    } catch (e) {
      d.say(`  tailscaled's log couldn't be made first (${clean((e as Error).message).slice(0, 80)}), so launchd makes it, and the guard puts its mode right within a minute.`);
    }

    const agent = plist(readFileSync(join(d.paths.app, "launchd", `${AGENT_LABEL}.plist`), "utf8"));
    writeFileSync(d.paths.agentPlist, agent, { mode: 0o644 });
    d.chown(d.paths.agentPlist, 0, 0);
    const notStarted: string[] = [];
    if (!(await loadDaemon(d, GUARD_LABEL, d.paths.guardPlist, "the guard"))) notStarted.push("the guard");
    if (!(await loadDaemon(d, GUARDWATCH_LABEL, watchPaths(d.paths).plist, "guardwatch"))) notStarted.push("guardwatch");
    for (const what of await tidyRetired(d)) d.say(`  Removed ${what}, which taskbox no longer has.`);
    // Its socket's folder only root and the service account may enter (tssocket.ts).
    if (await dropReloadJob(d.sys, d.paths)) d.say("  Removed a LaunchDaemon an undo left to load tailscaled again.");
    mkdirSync(d.paths.tailscaleState, { recursive: true, mode: 0o700 });
    const sockWhy = await keepSocket(d.sys, d.paths, newSocketMemory(), root).catch((e: Error) => e.message);
    if (sockWhy) d.say(`  tailscaled's socket folder: ${sockWhy}. The guard puts it right on its next pass, and taskbox check says so.`);
    if (!(await loadDaemon(d, TAILSCALED_LABEL, d.paths.tailscaledPlist, "tailscaled"))) notStarted.push("tailscaled");
    if (guest) d.say(`  Guest test: skipped ${GUEST_SKIPS[1]}.`);
    else await tailscaleUp(d, cfg.runnerNamePrefix, tagOf(cfg));

    await makeServiceHome(d);
    for (const l of await applyOldAgentStep(accountDeps(d), d.paths, step, { ...(d.paths.agent !== undefined ? { oldAgentHome: agentHomeFor(d, d.paths.agent) } : {}), event: accountEvent(d) })) d.say(`  ${l}`);
    if (accounts.agent !== undefined) d.say(`  Coding tools and the controller reach the box as ${accounts.agent}: the controller pairs with that name.`);
    if (notStarted.length) throw new Stop(`The install isn't finished: ${notStarted.join(" and ")} didn't start. Run the install again.`, true);
    d.say(guest ? `Installed ${st.version} as a guest test. ${GUEST_SKIPS[2]} is the controller's next step on a real box.` : `Installed ${st.version}. At the box's screen, as your admin user, type taskbox confirm and check the release keys it shows against taskbox sign --fingerprint on the signing Mac. Then, from the controller: taskbox box add, then taskbox connect github.`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function boxName(cfg: Config): string {
  try {
    return thisBox();
  } catch {
    return cfg.runnerNamePrefix.toLowerCase().slice(0, 63);
  }
}

// A failed step doesn't stop the install: the preflight or check row after it names what is still wrong.
export const SETTLE_MS = 30_000;
export async function settleBox(d: InstallDeps, cfg: Config): Promise<void> {
  const run = async (cmd: string, args: string[]) => (await d.sys.run(cmd, args, { timeoutMs: SETTLE_MS })).code === 0;
  const fw = "/usr/libexec/ApplicationFirewall/socketfilterfw";
  const pm = await d.sys.run("/usr/bin/pmset", ["-g"], { timeoutMs: SETTLE_MS });
  const plan = awayOf(cfg).restartPlan;
  const steps: [string, () => Promise<boolean | undefined>][] = [
    ["firewall on", () => run(fw, ["--setglobalstate", "on"])],
    ["stealth mode on", () => run(fw, ["--setstealthmode", "on"])],
    ["never sleeps, display off after 10 min", () => run("/usr/bin/pmset", ["-a", "sleep", "0", "displaysleep", "10"])],
    // Desktops only: a portable Mac's pmset has no autorestart.
    ["starts after a power cut", async () => (/^\s*autorestart\s/m.test(pm.stdout) ? run("/usr/bin/pmset", ["-a", "autorestart", "1"]) : undefined)],
    // systemsetup exits 0 even when it refuses, so the step counts only when it reads back on.
    ["automatic time", async () => (await run("/usr/sbin/systemsetup", ["-setusingnetworktime", "on"])) && /^Network Time: On$/m.test((await d.sys.run("/usr/sbin/systemsetup", ["-getusingnetworktime"], { timeoutMs: SETTLE_MS })).stdout)],
    // With kvm or filevault-off a restart for an update comes back by itself, so it is left alone.
    ["macOS updates off", async () => (plan === "kvm" || plan === "filevault-off" ? undefined : run("/usr/bin/defaults", ["write", "/Library/Preferences/com.apple.SoftwareUpdate", "AutomaticallyInstallMacOSUpdates", "-bool", "false"]))],
    [`AirPlay Receiver off for ${d.owner}`, () => airplayOff(d, d.owner, d.ownerHome)],
    [`AirPlay Receiver off for ${d.paths.service}`, () => airplayOff(d, d.paths.service, d.paths.serviceHome)],
  ];
  const ok: string[] = [];
  const bad: string[] = [];
  for (const [what, step] of steps) {
    const r = await step();
    if (r !== undefined) (r ? ok : bad).push(what);
  }
  d.say(`  Box settings: ${ok.join(", ") || "none set"}.`);
  if (bad.length) d.say(couldntSet(bad));
}

const couldntSet = (what: string[]) => `  taskbox couldn't set: ${what.join(", ")}. The checks below say what is still wrong.`;

// AirPlay Receiver listens on 5000 and 7000. Its key is the user's own, so the write runs as that user
// with their HOME and root does no file operation in their home. launchctl asuser reaches a running ControlCenter.
export async function airplayOff(d: InstallDeps, user: string, home: string): Promise<boolean | undefined> {
  const uid = await uidOf(d, user);
  if (uid === undefined || !existsSync(home)) return undefined;
  const write = ["/usr/bin/sudo", "-H", "-u", user, "/usr/bin/defaults", "-currentHost", "write", "com.apple.controlcenter", "AirplayRecieverEnabled", "-bool", "false"]; // Apple's spelling
  const session = (await d.sys.run("/bin/launchctl", ["print", `gui/${uid}`], { timeoutMs: LAUNCHCTL_MS })).code === 0;
  const [cmd, ...args] = session ? ["/bin/launchctl", "asuser", String(uid), ...write] : write;
  return (await d.sys.run(cmd!, args, { timeoutMs: SETTLE_MS })).code === 0;
}

// Before the service's first login, which would start ControlCenter with AirPlay Receiver on.
export async function makeServiceHome(d: InstallDeps): Promise<void> {
  if (existsSync(d.paths.serviceHome)) return;
  await mustRun(d, "/usr/sbin/createhomedir", ["-c", "-u", d.paths.service]);
  if (!(await airplayOff(d, d.paths.service, d.paths.serviceHome))) d.say(couldntSet([`AirPlay Receiver off for ${d.paths.service}`]));
}

export const RELOAD_JOB = "local.taskbox.tailscaled-reload";
export function reloadPlistPath(p: Pick<Paths, "tailscaledPlist">): string {
  return join(dirname(p.tailscaledPlist), `${RELOAD_JOB}.plist`);
}
export async function dropReloadJob(sys: Sys, p: Pick<Paths, "tailscaledPlist">): Promise<boolean> {
  const job = reloadPlistPath(p);
  if (!lstatExistsI(job)) return false;
  await sys.run("/bin/launchctl", ["bootout", `system/${RELOAD_JOB}`], { timeoutMs: LAUNCHCTL_MS });
  rmSync(job, { force: true });
  return true;
}

// bootout returns at once, but a job stays listed while its process exits: about 3 s for tailscaled.
export const BOOTOUT_WAIT_S = 20;
export async function gone(sys: InstallDeps["sys"], target: string, maxS = BOOTOUT_WAIT_S): Promise<boolean> {
  for (let i = 0; ; i++) {
    if ((await sys.run("/bin/launchctl", ["print", target], { timeoutMs: LAUNCHCTL_MS })).code !== 0) return true;
    if (i >= maxS) return false;
    await sys.sleep(1000);
  }
}

function freeBytes(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

// Two tailscaleds would fight over one socket: if the old guard or tailscaled is still loaded after bootout,
// nothing new loads, old files stay, and the update stops. The loop may hold a job, so only its old file
// goes and the next login loads the new one.
export async function retirePrevious(d: Pick<InstallDeps, "sys" | "paths" | "say">, prefix: string): Promise<void> {
  const old = previousLabels(prefix);
  const daemons = dirname(d.paths.guardPlist);
  const pairs = [[old.guard, "the guard"], [old.tailscaled, "tailscaled"]] as const;
  const loaded = async (label: string) => (await d.sys.run("/bin/launchctl", ["print", `system/${label}`], { timeoutMs: LAUNCHCTL_MS })).code === 0;
  const was: string[] = [];
  for (const [label] of pairs) {
    if (await loaded(label)) was.push(label);
    await d.sys.run("/bin/launchctl", ["bootout", `system/${label}`], { timeoutMs: LAUNCHCTL_MS });
  }
  const stuck: string[] = [];
  for (const [label, what] of pairs) if (!(await gone(d.sys, `system/${label}`))) stuck.push(what);
  if (stuck.length) {
    for (const [label] of pairs) {
      const file = join(daemons, `${label}.plist`);
      if (was.includes(label) && !(await loaded(label)) && existsSync(file)) await d.sys.run("/bin/launchctl", ["bootstrap", "system", file], { timeoutMs: LAUNCHCTL_MS });
    }
    throw new Stop(`${stuck.join(" and ")} under the old name didn't stop, so the services keep their old names and nothing new was loaded. Type taskbox update again; if it says this twice, restart the Mac, then type taskbox update.`, true);
  }
  // Each new plist is written right before its old one goes, so a power cut leaves one of the two on
  // disk for every service, never none.
  const app = join(d.paths.app, "launchd");
  for (const [now, then, file] of [
    [GUARD_LABEL, old.guard, d.paths.guardPlist],
    [TAILSCALED_LABEL, old.tailscaled, d.paths.tailscaledPlist],
    [AGENT_LABEL, old.loop, d.paths.agentPlist],
  ] as const) {
    if (existsSync(join(app, `${now}.plist`))) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, plist(readFileSync(join(app, `${now}.plist`), "utf8")), { mode: 0o644 });
    }
    rmSync(join(dirname(file), `${then}.plist`), { force: true });
  }
}

// The agent's home is root's, empty and read-only, so whoever reaches it over Tailscale SSH can change nothing.
// Never /Users/<agent>: macOS keeps folders there that even root can't chown once the user has logged in.
// claimed: an admin typed the name of an account taskbox placed. No other account taskbox didn't make is taken.
export async function placeAgent(d: AgentDeps, user: string, target: string = agentHomeFor(d, user), claimed = false): Promise<void> {
  const deps = accountDeps(d);
  const uid = await uidOf(d, user);
  if (uid === undefined) {
    const made = await makeAgent(deps, user, REMOTE_SHELL, target, d.paths.accountsRecord);
    if (typeof made === "string") throw new Stop(made, true);
    d.say(`  Made the account ${user}, for agents and the controller over Tailscale SSH. It has no password.`);
  } else if (!isAgentRole(readRecord(d.paths.accountsRecord).made[user]?.role)) {
    if (!claimed) throw new Stop(`${user} is an account taskbox didn't make, and no admin has typed its name at the box to take it as the agent. Nothing else was installed. At the box, as your admin user, type taskbox update.`, true);
    const rec = readRecord(d.paths.accountsRecord);
    const guid = await guidOf(d.sys, user);
    rec.made[user] = { role: "placed", uid, ...(guid ? { guid } : {}) };
    writeRecord(d, d.paths.accountsRecord, rec);
    try {
      accountEvent(d)("account.placed", user, `Took the account ${user} as the agent, after an admin's yes at the box.`);
    } catch {}
  }
  const root = d.rootUid ?? 0;
  if (!lstatExistsI(target)) {
    mkdirSync(target, { mode: 0o755 });
    d.chown(target, root, 0);
    chmodSync(target, 0o755);
  }
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== root || (st.mode & 0o022) !== 0) throw new Stop(`${target} is there and isn't taskbox's. ${bug("Nothing else was installed.")}`);
  if (uid === undefined) return;
  const why = await agentSteps(deps, user, REMOTE_SHELL, target);
  if (why) throw new Stop(why, true);
}
// Run at the guard's start, so each release's own code puts the agent back. It never makes the account.
export async function keepAgent(d: Pick<InstallDeps, "sys" | "paths" | "chown" | "rootUid">, user: string | undefined): Promise<string | undefined> {
  try {
    if (user === undefined || (await uidOf(d, user)) === undefined) return undefined;
    const plan = await planAgent(d.sys, user, readRecord(d.paths.accountsRecord), REMOTE_SHELL);
    if ("stop" in plan) return plan.stop;
    // Never taken here: an account taskbox didn't make waits for an admin's typed yes at the box.
    if (plan.claim) return `${user} waits for an admin to type its name at the box, in taskbox update, before taskbox takes it as the agent`;
    await placeAgent({ ...d, say: () => {}, ask: async () => "", tty: () => 1, again: "Type taskbox update again" }, user);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

// The guard's LaunchDaemon sends stdout and stderr to /dev/null, so a line on stderr alone is never seen.
export async function guardAgent(d: Pick<InstallDeps, "sys" | "paths" | "chown" | "rootUid">, user: string | undefined, log: Log): Promise<void> {
  const why = await keepAgent(d, user);
  if (why) log.write(`the agent wasn't put back: ${why.replace(/ Nothing was installed\./g, "")}`);
}

const lstatExistsI = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

export const TAILSCALE_STARTING = ["NoState", "Starting"];
export const TAILSCALE_SETTLE_MS = 30_000;
const LOGIN_LINK = /https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]+/;
const APPROVE_LINK = /https:\/\/login\.tailscale\.com\/admin\/machines[A-Za-z0-9/_-]*/;
const printable = (t: string) => t.replace(/[^\x20-\x7e]/g, " ").trim();

// A tagged device is nobody's own, so only the policy's tag:taskbox rules reach it, never the default rule that
// allows root. MagicDNS stays off: the box's DNS is what every VM asks. The tailnet is pinned once: a later
// sign-in to another logs out of it (tsrotate.ts).
async function pinHere(d: InstallDeps): Promise<void> {
  const { pinTailnet, tailnetPinPath } = await import("./tsrotate.ts");
  const { rootStateOf } = await import("./core/paths.ts");
  await pinTailnet({ sys: d.sys, tailscale: d.paths.tailscale, socket: d.paths.tailscaleSocket, pinFile: tailnetPinPath(rootStateOf(d.paths).dir), rootUid: d.rootUid ?? 0, chown: d.chown }).catch(() => undefined);
}

export async function tailscaleUp(d: InstallDeps, hostname: string, tag: string = TAILNET_TAG): Promise<void> {
  const ts = (args: string[]) => d.sys.run(d.paths.tailscale, [`--socket=${d.paths.tailscaleSocket}`, ...args], { timeoutMs: 20_000 });
  // tailscaled may have restarted a moment ago, so a box already signed in isn't taken for one that needs to.
  let state = "";
  let tags: unknown;
  const until = d.sys.now() + TAILSCALE_SETTLE_MS;
  for (;;) {
    const r = await ts(["status", "--json"]);
    try {
      const j = JSON.parse(r.stdout) as { BackendState?: string; Self?: { Tags?: unknown } };
      state = j.BackendState ?? "";
      tags = j.Self?.Tags;
    } catch {}
    if ((state && !TAILSCALE_STARTING.includes(state)) || d.sys.now() >= until) break;
    await d.sys.sleep(2000);
  }
  if (TAILSCALE_STARTING.includes(state)) {
    // Signed in before, and still connecting: signing in again would show nothing to open.
    d.say("Tailscale is still starting, so its settings weren't checked. Type taskbox update again in a few minutes.");
    return;
  }
  const retag = state === "Running" && Array.isArray(tags) && tags.length > 0 && !tags.includes(tag);
  if (retag) d.say(`The box is on the tailnet with another tag than ${tag}, so it signs in again with ${tag}.`);
  if (state === "Running" && !retag) {
    // accept-routes is on by default on macOS.
    const set = await ts(["set", "--ssh", "--accept-dns=false", ...TAILSCALE_OFF, "--webclient=false"]);
    if (set.code !== 0) d.say(`Tailscale's settings didn't change (${printable(set.stderr).slice(0, 120)}). Type taskbox update again.`);
    await pinHere(d);
    return;
  }
  // Tailscale refuses the tag until the policy lists who may apply it (tailscale.com/kb/1068).
  d.say(`Before the box signs in: in Tailscale's admin console, Access controls, add this to "tagOwners", with your Tailscale login in place of YOUR_LOGIN, and save:`);
  d.say(`  "${tag}": ["YOUR_LOGIN"]`);
  let asked = false;
  let approve = false;
  const p = d.sys.spawn(d.paths.tailscale, [`--socket=${d.paths.tailscaleSocket}`, "up", "--ssh", "--accept-dns=false", ...TAILSCALE_OFF, `--advertise-tags=${tag}`, `--hostname=${hostname}`, "--timeout=15m"], {
    onLine: (l) => {
      const login = LOGIN_LINK.exec(l)?.[0];
      if (login) {
        if (!asked) d.say("Sign the box in to Tailscale: open the link below on another device you trust. This waits up to 15 minutes.");
        asked = true;
        d.say(`  ${login}`);
        return;
      }
      const admin = APPROVE_LINK.exec(l)?.[0];
      if (admin && !approve) {
        approve = true;
        d.say("Approve the box in Tailscale's admin console, on another device you trust. This waits up to 15 minutes.");
        d.say(`  ${admin}`);
      }
    },
  });
  const code = await p.exited;
  if (code === 0) {
    d.say("The box is on the tailnet, with Tailscale SSH.");
    await pinHere(d);
  }
  else if (retag) d.say(`The box didn't move to ${tag} on the tailnet: Tailscale may not take a new tag on a box already signed in. Check that "tagOwners" has "${tag}", then type taskbox update again. If it stays so, sign the box out of Tailscale's admin console (Machines), and update again to sign it in with ${tag}.`);
  else d.say(`The box didn't sign in to Tailscale. Check that "tagOwners" has "${tag}", then type taskbox update again${asked ? ", and open the link it prints" : approve ? ", once the box is approved" : ""}.`);
}

async function loadDaemon(d: InstallDeps, label: string, plistPath: string, what: string): Promise<boolean> {
  const text = plist(readFileSync(join(d.paths.app, "launchd", `${label}.plist`), "utf8"));
  mkdirSync(dirname(plistPath), { recursive: true });
  writeFileSync(plistPath, text, { mode: 0o644 });
  d.chown(plistPath, 0, 0);
  await d.sys.run("/bin/launchctl", ["bootout", `system/${label}`], { timeoutMs: LAUNCHCTL_MS });
  let boot = { code: -1, stdout: "", stderr: "" };
  for (let i = 0; i < 5 && boot.code !== 0; i++) {
    if (i) await d.sys.sleep(2000);
    boot = await d.sys.run("/bin/launchctl", ["bootstrap", "system", plistPath], { timeoutMs: LAUNCHCTL_MS });
  }
  if (boot.code !== 0) d.say(`${what} didn't start (${boot.stderr.trim().slice(0, 120) || `launchctl exit ${boot.code}`}). Run the install again.`);
  return boot.code === 0;
}

// A link or someone else's folder stops the install, so nobody but the service writes what job list shows.
export function placeShared(p: Paths, serviceUid: number, chown: (path: string, uid: number, gid: number) => void, rootUid = 0): void {
  for (const [dir, uid, mode] of [[dirname(p.shared), rootUid, 0o755], [p.shared, serviceUid, 0o755]] as const) {
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      mkdirSync(dir, { mode: 0o700 });
      chown(dir, uid, uid === rootUid ? 0 : 20);
      // Bun 1.4.4's chmodSync drops the sticky bit (read: 0o1733 set, 0o733 read back); chmod keeps it.
      const r = Bun.spawnSync(["/bin/chmod", mode.toString(8), dir], { env: {} });
      if (r.exitCode !== 0 || (lstatSync(dir).mode & 0o7777) !== mode) throw new Stop(`${dir} couldn't be given its mode. ${bug("Nothing was installed.")}`);
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== mode) {
      throw new Stop(`${dir} is there and isn't taskbox's. ${bug("Nothing was installed.")}`);
    }
  }
}

// Lets a controller tell this box from one installed again. No password: every user on the box may read it.
export function placeInstallId(p: Paths, chown: (path: string, uid: number, gid: number) => void, rootUid = 0): void {
  if (existsSync(p.installId) || isLink(p.installId)) {
    if (!readInstallId(p.installId, rootUid)) throw new Stop(`${p.installId} is there and isn't taskbox's. ${bug("Nothing was installed.")}`);
    return;
  }
  // Renamed into place, so a power cut leaves either no ID or the whole one.
  const tmp = `${p.installId}.tmp`;
  rmSync(tmp, { force: true });
  try {
    const fd = openSync(tmp, "wx", 0o444);
    try {
      writeSync(fd, `${randomBytes(16).toString("hex")}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chown(tmp, rootUid, 0);
    chmodSync(tmp, 0o444);
    renameSync(tmp, p.installId);
    const dir = openSync(dirname(p.installId), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new Stop(`The install ID couldn't be written (${(e as NodeJS.ErrnoException).code ?? "error"}). ${bug("Nothing was installed.")}`);
  }
}
const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

// The VM engine makes the kept install's tools unusable (Tart: Softnet loses the setuid bit) and only
// root can enter the folder, so a tool the new pin replaced for a flaw can't be used.
export async function keepInert(sys: Sys, prev: string, engine?: EngineName): Promise<void> {
  try {
    await kitFor(engine).inert(sys, prev);
  } catch (e) {
    throw new Stop((e as Error).message);
  }
  const r = await sys.run("/bin/chmod", ["700", prev]);
  if (r.code !== 0) throw new Stop(`chmod failed on ${prev}: ${r.stderr.trim().slice(0, 200)}`);
}

// No symlinks: a merged link could point root at a file the service can write.
export function refuseOddEntries(dir: string): void {
  for (const name of readdirSync(dir)) {
    const st = lstatSync(join(dir, name));
    if (st.isDirectory()) refuseOddEntries(join(dir, name));
    // One link only: a hard link could tie a file here to one elsewhere.
    else if (!st.isFile() || st.nlink !== 1) throw new Stop(`the commit holds ${name}, which is not a plain file. Nothing was installed.`);
  }
}

// bun 1.3.13's chmodSync dropped the setuid bit on macOS, so it is set with /bin/chmod and read back.
// Softnet needs it to make its network as root and then drop to the service.
export async function setSetuid(sys: Sys, path: string, expectRoot = true): Promise<void> {
  const r = await sys.run("/bin/chmod", ["4755", path]);
  if (r.code !== 0) throw new Stop(`chmod failed on ${path}: ${r.stderr.trim().slice(0, 200)}`);
  const st = lstatSync(path);
  const mode = st.mode & 0o7777;
  if (!st.isFile() || mode !== 0o4755 || (expectRoot && (st.uid !== 0 || st.gid !== 0))) {
    throw new Stop(`${path} is not a root-owned file with mode 4755 (mode ${mode.toString(8)}, owned by ${st.uid}:${st.gid}). Nothing was swapped in.`);
  }
}

async function mustRun(d: InstallDeps, cmd: string, args: string[]): Promise<void> {
  const r = await d.sys.run(cmd, args);
  if (r.code !== 0) throw new Stop(`${cmd.split("/").pop()} failed: ${r.stderr.trim().slice(0, 200)}`);
}

function printChecks(d: InstallDeps, checks: Check[]): void {
  for (const c of checks) d.say(`${c.status.padEnd(4)} ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
}

// pfstarts.ts: only the first may start the guard's record afresh.
export function v3SinceFor(p: Pick<Paths, "installed">, at: string): string {
  try {
    const was = JSON.parse(readFileSync(p.installed, "utf8")) as { v3Since?: unknown; installedAt?: unknown; release?: unknown };
    if (typeof was.v3Since === "string") return was.v3Since;
    if (typeof was.installedAt === "string" && was.release !== undefined) return was.installedAt;
  } catch {}
  return at;
}
