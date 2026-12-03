// Approver-key signatures checked with ssh-keygen, as nobody, in root's own folder. Signed requests
// and the approver key change both come through verifySignature.
import { skFlags as readFlags } from "../core/sshsig.ts";
import { inVerifyFolder } from "../core/verifyfolder.ts";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { APPROVER_NAMESPACE, type Verifier } from "../approver.ts";
import type { RunResult, Sys } from "../sys.ts";
import { workspaces } from "../copy/index.ts";

export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const PRINCIPAL = "taskbox-approve";
// The key type and its base64, as ssh-keygen -K writes it.
export const APPROVER_KEY = /^sk-ecdsa-sha2-nistp256@openssh\.com [A-Za-z0-9+/]{100,400}={0,2}$/;

// base64url with no padding, and only the one spelling of each value, so a second spelling of the
// same bytes can't pass a check the first failed.
const B64URL = /^[A-Za-z0-9_-]+$/;
export const toB64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");
export function fromB64url(v: string, max: number): string | undefined {
  if (v.length > Math.ceil((max * 4) / 3) || !B64URL.test(v)) return undefined;
  const b = Buffer.from(v, "base64url");
  if (b.toString("base64url") !== v) return undefined;
  const t = b.toString("utf8");
  return Buffer.from(t, "utf8").equals(b) ? t : undefined;
}

export interface VerifyDeps {
  run(cmd: string, args: string[], opts?: { stdin?: string | Uint8Array; timeoutMs?: number }): Promise<RunResult>;
  // The checker's own folder, that nobody else can write (755 or 711). Each check's files sit in a
  // folder of root's at 755, at 644, so ssh-keygen as nobody reads them and can change nothing.
  tmp: string;
}

export function tmpProblem(tmp: string, uid = process.getuid?.() ?? 0): string | undefined {
  try {
    const st = lstatSync(tmp);
    if (!st.isDirectory()) return workspaces.checkerNotFolder;
    if (st.uid !== uid) return workspaces.checkerNotOwn;
    if ((st.mode & 0o022) !== 0) return workspaces.checkerWritable;
    return undefined;
  } catch {
    return workspaces.checkerMissing;
  }
}

const ARMOUR = /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]{100,2000}-----END SSH SIGNATURE-----\n?$/;

// Undefined when the signature is the key's, over message, in the namespace, with the user present.
export async function verifySignature(d: VerifyDeps, o: { key: string; message: string; signature: string; namespace: typeof APPROVER_NAMESPACE | "taskbox-control" }): Promise<string | undefined> {
  if (!APPROVER_KEY.test(o.key)) return workspaces.approveNoKeyPinned;
  if (!ARMOUR.test(o.signature)) return workspaces.signatureNotRead;
  const flags = skFlags(new TextEncoder().encode(o.signature), o.namespace);
  if (flags === undefined || (flags & 0x01) === 0) return workspaces.signatureNotPresent;
  const bad = tmpProblem(d.tmp);
  if (bad) return workspaces.checkerFolderBad(bad);
  const signers = `${PRINCIPAL} namespaces="${o.namespace}" ${o.key}\n`;
  const r = await inVerifyFolder(d.tmp, { signers, signature: o.signature, readable: true }, (f) => d.run(SSH_KEYGEN, ["-Y", "verify", "-f", f.signers, "-I", PRINCIPAL, "-n", o.namespace, "-s", f.signature], { stdin: o.message, timeoutMs: 20_000 }));
  return r.code !== 0 ? workspaces.statementNotSigned : undefined;
}

// Fails closed: any other namespace, a key that isn't a security key's P-256 key, no user presence,
// or anything that throws is false.
export function keyChangeVerifier(d: VerifyDeps): Verifier {
  return async (o) => {
    if (o.namespace !== APPROVER_NAMESPACE) return false;
    try {
      return (await verifySignature(d, { key: o.key, message: o.message, signature: o.signature, namespace: APPROVER_NAMESPACE })) === undefined;
    } catch {
      return false;
    }
  };
}

// A cleared environment, and it reads root's files at 644 in a 755 folder, so it can change nothing.
export const asNobody =
  (sys: Pick<Sys, "run">): VerifyDeps["run"] =>
  (cmd, args, opts) =>
    sys.run("/usr/bin/sudo", ["-n", "-u", "nobody", "--", "/usr/bin/env", "-i", "HOME=/var/empty", "PATH=/usr/bin:/bin", cmd, ...args], opts);

// One that is there and wrong is left as it is, and tmpProblem refuses it.
export function verifyFolder(path: string, o: { chown?: (path: string, uid: number, gid: number) => void; rootUid?: number } = {}): string {
  try {
    lstatSync(path);
  } catch {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    mkdirSync(path, { mode: 0o755 });
    o.chown?.(path, o.rootUid ?? 0, 0);
    chmodSync(path, 0o755);
  }
  return path;
}

// Flag 1 (OpenSSH PROTOCOL.u2f): the user was present.
export function skFlags(armoured: Uint8Array, namespace: string): number | undefined {
  return readFlags(armoured, namespace);
}
