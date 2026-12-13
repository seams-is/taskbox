// Checks a public release before anything is unpacked; the installed release's signers file pins the
// key. A statement of any other `v` is refused, so a later format can never be read as this one.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseSshsig } from "./shell/sshsig.ts";
import { inVerifyFolder } from "./release/verifyfolder.ts";
import { EMBEDDED } from "./shell/embedded.ts";
import { sha256 } from "./shell/work/order.ts";
type RunResult = { code: number; stdout: string; stderr: string };

// The words this module prints.
const words = {
  notAReleaseVersion: "not a release version",
  signersNoKey: "no release key is pinned yet",
  signersTooMany: "the signers file pins more than two keys",
  signersBadLine: "the signers file has a line Workshop doesn't take",
  verifyNoWrite: "Workshop couldn't write the files ssh-keygen checks",
  verifyNotSigned: "the release isn't signed by a pinned release key",
  verifyNotPresent: "the signature doesn't show its signer was present",
  verifyNoPin: "the signature doesn't show the security key checked its PIN",
  installedNoVersion: "the installed release has no version Workshop reads",
  signersUnreadable: "the signers file can't be read",
  statementOtherVersion: (v: number) => `the signed statement is version ${v}, which this release doesn't read`,
  statementUnreadable: "the signed statement isn't one Workshop reads",
  statementWrongVersion: (version: string, want: string) => `the signed statement is for ${version}, and this asks for ${want}`,
  betaOnStable: (version: string) => `${version} is a beta release, and this Mac is on stable`,
  releaseOlder: (version: string, installed: string) => `${version} is older than the installed ${installed}. Going back is workshop rollback, to a kept install`,
  releaseInstalledAlready: (version: string) => `${version} is installed already. workshop update --repair installs it again`,
  releaseNotRecorded: (version: string) => `${version} isn't the tarball recorded at its install, so --repair won't take it`,
  releaseMajorJump: (version: string, installed: string) => `${version} is more than one major version past the installed ${installed}`,
  releaseNeedsFirst: (version: string, minFrom: string) => `${version} needs ${minFrom} or later first. workshop update --to ${minFrom} installs it`,
  tarballNotSigned: "the tarball isn't the one that was signed",
  releaseCarries: (name: string) => `the release carries ${name}, which its statement doesn't name`,
  assetNotSigned: (name: string) => `${name} isn't the one that was signed`,
  schemaOutside: (version: string, lo: number, hi: number, schema: number) => `${version} reads settings schema ${lo} to ${hi}, and this Mac's settings are schema ${schema}`,
  describeRelease: (version: string, channel: string) => `  Release: ${version} (${channel})`,
  describePr: (pr: number) => `  PR:      #${pr} on Workshop's repo`,
  describeMerged: (at: string) => `  Merged:  ${at} UTC`,
  describeCommit: (short: string, full: string) => `  Commit:  ${short} (${full})`,
  describeTarball: (name: string, sha: string) => `  Tarball: ${name}, SHA-256 ${sha}`,
  describeAsset: (name: string, sha: string) => `  Asset:   ${name}, SHA-256 ${sha}`,
  describeNotes: (notes: string) => `  Notes:   ${notes}`,
} as const;

// A signature made for any other use of the key can't pass as a release's.
export const NAMESPACE = "taskbox-release";
export const PRINCIPAL = "taskbox-release";
export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const STATEMENT_V = 1;
export const STATEMENT_MAX = 16_384;
export const STATEMENT = "statement.json";
export const SIGNATURE = "statement.json.sig";
export const MAX_MAJOR_JUMP = 1;
// No leading zeros, as semver has it (rule 2), so two tags never name one version.
export const RELEASE_TAG = /^v(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-rc\.([1-9]\d{0,3}))?$/;

export type Channel = "stable" | "beta";

export interface Statement {
  v: 1;
  name: "workshop";
  version: string;
  channel: Channel;
  tag: string;
  tarball: string;
  sha256: string;
  tree: string;
  assets: Record<string, string>;
  minFrom: string;
  settingsSchema: [number, number];
  answers: [number, number];
  pr: number;
  mergedAt: string;
  commit: string;
  notes: string;
}

const KEYS = "answers,assets,channel,commit,mergedAt,minFrom,name,notes,pr,settingsSchema,sha256,tag,tarball,tree,v,version";
export const VERSION = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-rc\.([1-9]\d{0,3}))?$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
export const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const range = (r: unknown) => Array.isArray(r) && r.length === 2 && r.every((n) => Number.isInteger(n) && n >= 1 && n <= 999) && r[0] <= r[1];

export interface Version {
  major: number;
  minor: number;
  patch: number;
  rc?: number;
}

export function parseVersion(v: unknown): Version | undefined {
  if (typeof v !== "string") return undefined;
  const m = VERSION.exec(v.startsWith("v") ? v.slice(1) : v);
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), ...(m[4] !== undefined ? { rc: Number(m[4]) } : {}) };
}

// Throws on anything it can't read, so no caller compares what it didn't read.
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(words.notAReleaseVersion);
  for (const k of ["major", "minor", "patch"] as const) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  const rx = x.rc ?? Infinity;
  const ry = y.rc ?? Infinity;
  return rx === ry ? 0 : rx < ry ? -1 : 1;
}
export const bare = (v: string) => v.replace(/^v/, "");

export const channelOf = (version: string): Channel => (parseVersion(version)?.rc !== undefined ? "beta" : "stable");
// No Mac on stable leaves the stable channel's releases.
export const onChannel = (version: string, channel: Channel) => channel === "beta" || channelOf(version) === "stable";
export const tagOf = (version: string) => `v${bare(version)}`;
export const tarballName = (version: string) => `workshop-v${bare(version)}.tar.gz`;
// The app's installer pkg on a release, which the statement names and the updater downloads.
export const pkgName = (version: string) => `Workshop-v${bare(version)}.pkg`;

// Read alone, so a statement of an unknown format is told apart from one that doesn't read.
export function statementVersion(text: string): number | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) && Number.isSafeInteger((v as { v?: unknown }).v) ? (v as { v: number }).v : undefined;
  } catch {
    return undefined;
  }
}

// Strict: these fields, these shapes, nothing else, one line.
export function parseStatement(text: string): Statement | undefined {
  if (text.length > STATEMENT_MAX || !text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const s = v as Statement;
  if (Object.keys(s).sort().join(",") !== KEYS) return undefined;
  if (s.v !== STATEMENT_V || s.name !== "workshop" || typeof s.version !== "string" || !VERSION.test(s.version)) return undefined;
  if (s.tag !== tagOf(s.version) || s.tarball !== tarballName(s.version)) return undefined;
  if (s.channel !== channelOf(s.version)) return undefined;
  if (typeof s.sha256 !== "string" || !HEX64.test(s.sha256) || typeof s.tree !== "string" || !HEX40.test(s.tree)) return undefined;
  if (!s.assets || typeof s.assets !== "object" || Array.isArray(s.assets)) return undefined;
  const assets = Object.entries(s.assets);
  if (assets.length > 10 || assets.some(([n, h]) => !ASSET_NAME.test(n) || n === s.tarball || n.startsWith("statement.json") || typeof h !== "string" || !HEX64.test(h))) return undefined;
  if (typeof s.minFrom !== "string" || !VERSION.test(s.minFrom)) return undefined;
  if (!range(s.settingsSchema) || !range(s.answers)) return undefined;
  if (!Number.isInteger(s.pr) || s.pr < 1 || s.pr > 999_999) return undefined;
  if (typeof s.mergedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(s.mergedAt)) return undefined;
  if (typeof s.commit !== "string" || !HEX40.test(s.commit)) return undefined;
  if (typeof s.notes !== "string" || s.notes.length > 2000 || /[\x00-\x1f\x7f]/.test(s.notes)) return undefined;
  return s;
}

// Keys sorted, as the release workflow writes it and workshop sign signs it.
export function statementText(s: Statement): string {
  const rec = s as unknown as Record<string, unknown>;
  const assets = Object.fromEntries(Object.entries(s.assets).sort(([a], [b]) => (a < b ? -1 : 1)));
  return `${JSON.stringify(Object.fromEntries(Object.keys(rec).sort().map((k) => [k, k === "assets" ? assets : rec[k]])))}\n`;
}

export const signerLines = (text: string) => text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
const SIGNER_LINE = /^taskbox-release namespaces="taskbox-release" sk-ecdsa-sha2-nistp256@openssh\.com ([A-Za-z0-9+/]+={0,2})( [\x20-\x7e]{0,80})?$/;

// An empty file pins no key, so nothing verifies.
export function signersProblem(text: string): string | undefined {
  const lines = signerLines(text);
  if (!lines.length) return words.signersNoKey;
  if (lines.length > 2) return words.signersTooMany;
  if (lines.some((l) => !SIGNER_LINE.test(l))) return words.signersBadLine;
  return undefined;
}

export function signerFingerprint(line: string): string | undefined {
  const b = SIGNER_LINE.exec(line.trim())?.[1];
  return b ? `SHA256:${createHash("sha256").update(Buffer.from(b, "base64")).digest("base64").replace(/=+$/, "")}` : undefined;
}
export const signerPrints = (text: string) => signerLines(text).map(signerFingerprint).filter((f): f is string => !!f);

// The application is part of the key itself, so a pinned key made for it is taken only with a
// signature that shows the key checked its PIN. ssh-keygen's allowed signers file has no option for
// that, so Workshop reads the flag. Any other key needs presence only.
export const RELEASE_APP = "ssh:taskbox-release";
// Type, curve, point and application, as SSH wire strings.
export function blobApplication(blob: Buffer): string | undefined {
  try {
    let off = 0;
    const str = () => {
      const n = blob.readUInt32BE(off);
      const v = blob.subarray(off + 4, off + 4 + n);
      if (v.length !== n) throw new Error("short");
      off += 4 + n;
      return v;
    };
    if (str().toString("latin1") !== "sk-ecdsa-sha2-nistp256@openssh.com") return undefined;
    str();
    str();
    const app = str().toString("latin1");
    return off === blob.length ? app : undefined;
  } catch {
    return undefined;
  }
}
export const needsPin = (blob: Buffer) => blobApplication(blob) === RELEASE_APP;

export function goodSignature(out: string): string | undefined {
  return /^Good "taskbox-release" signature for taskbox-release with [A-Z0-9-]{2,20} key (SHA256:[A-Za-z0-9+/]{43})\s*$/m.exec(out)?.[1];
}

export type VerifyCode = "signature" | "statement" | "replay" | "jump" | "min-from" | "hash" | "schema" | "channel";
export type Verdict = { ok: true; statement: Statement; signer?: string } | { ok: false; why: string; code: VerifyCode };

export interface VerifyDeps {
  // A Mac runs it as nobody with PATH only.
  run(cmd: string, args: string[], opts?: { stdin?: string | Uint8Array; timeoutMs?: number }): Promise<RunResult>;
  readable?: boolean;
}

export interface Installed {
  version: string;
  sha256?: string;
}

export interface VerifyInput {
  statement: Uint8Array;
  signature: Uint8Array;
  // Neither: this engine's own pin.
  signers?: string;
  pinned?: string;
  workRoot: string; // never one an environment names
  installed: Installed | null;
  repair?: boolean; // the same version again, only with the recorded SHA-256
  want?: string;
  channel?: Channel;
  tarball?: Uint8Array;
  tarballSha256?: string;
  assets?: Record<string, string>;
  schema?: number;
}

const no = (code: VerifyCode, why: string): Verdict => ({ ok: false, code, why });

// ssh-keygen reads the pin and signature from a folder of its own, written from these bytes, so
// nothing on disk can stand in for them. Its own failure to run throws.
// detail: what ssh-keygen said when it refused, for the release signer to show.
export async function verifySigned(d: VerifyDeps, o: { message: Uint8Array; signature: Uint8Array; pinned: string; workRoot: string }): Promise<{ ok: true; signer?: string } | { ok: false; why: string; detail?: string }> {
  const pinWhy = signersProblem(o.pinned);
  if (pinWhy) return { ok: false, why: pinWhy };
  let ran = false;
  let r: RunResult;
  try {
    r = await inVerifyFolder(o.workRoot, { signers: o.pinned, signature: o.signature, ...(d.readable ? { readable: true } : {}) }, (f) => {
      ran = true;
      return d.run(SSH_KEYGEN, ["-Y", "verify", "-f", f.signers, "-I", PRINCIPAL, "-n", NAMESPACE, "-s", f.signature], { stdin: o.message, timeoutMs: 20_000 });
    });
  } catch (e) {
    if (ran) throw e;
    return { ok: false, why: words.verifyNoWrite };
  }
  if (r.code !== 0) return { ok: false, why: words.verifyNotSigned, detail: `${r.stdout}${r.stderr}`.trim() };
  const sig = parseSshsig(o.signature);
  if (!sig || (sig.flags & 0x01) === 0) return { ok: false, why: words.verifyNotPresent };
  if (needsPin(sig.blob) && (sig.flags & 0x04) === 0) return { ok: false, why: words.verifyNoPin };
  const signer = goodSignature(r.stdout + r.stderr);
  return { ok: true, ...(signer ? { signer } : {}) };
}

// The signature first, so nothing unsigned is read for its meaning.
export async function verifyRelease(d: VerifyDeps, o: VerifyInput): Promise<Verdict> {
  if (o.installed !== null && !parseVersion(o.installed.version)) return no("statement", words.installedNoVersion);
  let pinned: string;
  if (o.pinned !== undefined) pinned = o.pinned;
  else if (o.signers === undefined) pinned = EMBEDDED["signers/allowed_signers"];
  else {
    try {
      pinned = readFileSync(o.signers, "utf8");
    } catch {
      return no("signature", words.signersUnreadable);
    }
  }
  const pinWhy = signersProblem(pinned);
  if (pinWhy) return no("signature", pinWhy);
  const sig = await verifySigned(d, { message: o.statement, signature: o.signature, pinned, workRoot: o.workRoot });
  if (!sig.ok) return no("signature", sig.why);
  const text = new TextDecoder().decode(o.statement);
  const sv = statementVersion(text);
  if (sv !== undefined && sv !== STATEMENT_V) return no("statement", words.statementOtherVersion(sv));
  const s = parseStatement(text);
  if (!s) return no("statement", words.statementUnreadable);
  if (o.want !== undefined && s.version !== bare(o.want)) return no("statement", words.statementWrongVersion(s.version, bare(o.want)));
  if (o.channel && !onChannel(s.version, o.channel)) return no("channel", words.betaOnStable(s.version));
  if (o.installed) {
    const inst = bare(o.installed.version);
    const c = compareVersions(s.version, inst);
    if (c < 0) return no("replay", words.releaseOlder(s.version, inst));
    if (c === 0 && !o.repair) return no("replay", words.releaseInstalledAlready(s.version));
    if (c === 0 && (!o.installed.sha256 || o.installed.sha256 !== s.sha256)) return no("replay", words.releaseNotRecorded(s.version));
    if (parseVersion(s.version)!.major - parseVersion(inst)!.major > MAX_MAJOR_JUMP) return no("jump", words.releaseMajorJump(s.version, inst));
    if (compareVersions(s.minFrom, inst) > 0) return no("min-from", words.releaseNeedsFirst(s.version, s.minFrom));
  }
  const tsha = o.tarball ? sha256(o.tarball) : o.tarballSha256;
  if (tsha !== s.sha256) return no("hash", words.tarballNotSigned);
  for (const [name, sha] of Object.entries(o.assets ?? {})) {
    if (s.assets[name] === undefined) return no("hash", words.releaseCarries(name.replace(/[^\x20-\x7e]/g, "?").slice(0, 60)));
    if (s.assets[name] !== sha) return no("hash", words.assetNotSigned(name));
  }
  if (o.schema !== undefined && (o.schema < s.settingsSchema[0] || o.schema > s.settingsSchema[1])) return no("schema", words.schemaOutside(s.version, s.settingsSchema[0], s.settingsSchema[1], o.schema));
  return { ok: true, statement: s, ...(sig.signer ? { signer: sig.signer } : {}) };
}

export function describeStatement(s: Statement): string[] {
  const clean = (t: string) => t.replace(/[^\x20-\x7e]/g, " ");
  return [
    words.describeRelease(s.version, s.channel),
    words.describePr(s.pr),
    words.describeMerged(s.mergedAt.slice(0, 16).replace("T", " ")),
    words.describeCommit(s.commit.slice(0, 7), s.commit),
    words.describeTarball(s.tarball, s.sha256),
    ...Object.entries(s.assets).map(([n, h]) => words.describeAsset(clean(n), h)),
    ...(s.notes ? [words.describeNotes(clean(s.notes).slice(0, 200))] : []),
  ];
}
