// This Mac's device key: a P-256 key made in the Secure Enclave by Apple's sc_auth, used through Apple's
// ssh-keygen and its Secure Enclave provider. It is presence-free, so the
// background process can sign every read and answer; it says which Mac signed, never that a person was there.
// The handle file names the enclave key and holds no secret: copied to another Mac it signs nothing.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "./run.ts";
import { signsInProcess, skKeyProblem } from "./sshsig.ts";

export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const SC_AUTH = "/usr/sbin/sc_auth";
export const SK_PROVIDER = "/usr/lib/ssh-keychain.dylib";
export const DEVICE_LABEL = "taskbox-device";
export const PEER_NS = "taskbox-peer";
// The person key: a second Secure Enclave key, made with -t bio, so each signature needs Touch ID at this Mac.
// Only Taskbox.app signs with it (person.ts). A Mac with no Touch ID can't make one, and has none.
export const PERSON_LABEL = "taskbox-person";
const SIGN_MS = 20_000;

export interface DeviceKey {
  key: string; // "sk-ecdsa-sha2-nistp256@openssh.com <base64>"
  sign(message: string): Promise<string>; // an armoured SSH signature under taskbox-peer
}

// A signature by this key over these bytes, under taskbox-peer. In process: P-256 over PROTOCOL.sshsig.
export const verify = (key: string, message: string, armoured: string): boolean => signsInProcess(key, message, armoured, PEER_NS, false);

// The key in dir, or a new one made there; or why the Secure Enclave can't be used.
export async function enclaveKey(run: Runner, dir: string): Promise<DeviceKey | { why: string }> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const handle = join(dir, "device");
  if (!existsSync(`${handle}.pub`)) {
    const made = await makeKey(run, dir, handle, DEVICE_LABEL, "none");
    if (made) return { why: made };
  }
  const key = readFileSync(`${handle}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  if (skKeyProblem(key)) return { why: `${handle}.pub isn't a Secure Enclave key` };
  return {
    key,
    async sign(message) {
      const r = await run([SSH_KEYGEN, "-Y", "sign", "-n", PEER_NS, "-f", handle], { limitMs: SIGN_MS, maxBytes: 8_000, stdin: new TextEncoder().encode(message), env: { SSH_SK_PROVIDER: SK_PROVIDER } });
      if (r.code !== 0 || !verify(key, message, r.stdout)) throw new Error(`this Mac's key didn't sign (ssh-keygen exit ${r.code}): a bug to report`);
      return r.stdout;
    },
  };
}

// This Mac's person key, as a public key line: the one pinned before, else one made now in dir/person. undefined
// when this Mac can't make one: sc_auth -t bio needs Touch ID set up (it fails without, though it exits 0).
export async function personKey(run: Runner, dir: string, log: (l: string) => void): Promise<string | undefined> {
  const handle = join(dir, "person");
  if (!existsSync(`${handle}.pub`)) {
    const why = await makeKey(run, dir, handle, PERSON_LABEL, "bio");
    if (why) return void log(`no person key on this Mac, so approvals happen at a Mac with Touch ID: ${why}`);
  }
  const key = readFileSync(`${handle}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  return skKeyProblem(key) ? void log(`${handle}.pub isn't a Secure Enclave key: a bug to report`) : key;
}

// type none: no Touch ID per signature, so the background process can sign (the device key). bio: Touch ID for
// every signature (the person key). Only an identity made just now is taken, never one already listed.
async function makeKey(run: Runner, dir: string, handle: string, label: string, type: "none" | "bio"): Promise<string | undefined> {
  const list = async () => {
    const r = await run([SC_AUTH, "list-ctk-identities"], { limitMs: 30_000, maxBytes: 200_000 });
    return r.code === 0 ? labelHashes(r.stdout, label) : undefined;
  };
  const before = await list();
  if (!before) return "sc_auth can't list this Mac's keys";
  const r = await run([SC_AUTH, "create-ctk-identity", "-l", label, "-k", "p-256-ne", "-t", type], { limitMs: 60_000, maxBytes: 64_000 });
  if (r.code !== 0) return `sc_auth couldn't make a Secure Enclave key (exit ${r.code})`;
  const made = ((await list()) ?? []).filter((h) => !before.includes(h));
  if (made.length !== 1) return made.length ? `sc_auth made ${made.length} keys labelled ${label}, expected 1` : type === "bio" ? "Touch ID isn't set up on this Mac" : `sc_auth made no key labelled ${label}`;
  const tmp = mkdtempSync(join(dir, "export-"));
  try {
    // -K writes every key the provider holds into the folder it runs in; only this one's pair is kept.
    const got = await run([SSH_KEYGEN, "-w", SK_PROVIDER, "-K", "-N", ""], { limitMs: 60_000, maxBytes: 64_000, cwd: tmp, env: { SSH_SK_PROVIDER: SK_PROVIDER, SSH_ASKPASS: "/usr/bin/true", SSH_ASKPASS_REQUIRE: "force" } });
    if (got.code !== 0) return `ssh-keygen couldn't read the new key (exit ${got.code})`;
    const lineOf = (f: string) => readFileSync(join(tmp, f), "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
    const pub = readdirSync(tmp).find((f) => f.endsWith(".pub") && !skKeyProblem(lineOf(f)) && pointHash(lineOf(f)) === made[0]);
    if (!pub) return "ssh-keygen didn't list the new key";
    renameSync(join(tmp, pub.slice(0, -4)), handle);
    renameSync(join(tmp, pub), `${handle}.pub`);
    writeFileSync(join(dir, label === DEVICE_LABEL ? "made" : `${label}.made`), `${made[0]}\n`, { mode: 0o600 });
    return undefined;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// The 40-hex hashes sc_auth list-ctk-identities shows for keys with this label.
export function labelHashes(out: string, label: string): string[] {
  const hashes = new Set<string>();
  for (const line of out.split("\n").slice(0, 1000)) {
    const w = line.trim().split(/\s+/);
    if (!w.includes(label)) continue;
    const h = w.filter((x) => /^[0-9A-Fa-f]{40}$/.test(x));
    if (h.length === 1) hashes.add(h[0]!.toUpperCase());
  }
  return [...hashes];
}

// The hash sc_auth names a key by: SHA-1 of its EC point.
export function pointHash(key: string): string {
  const blob = Buffer.from(key.split(" ")[1]!, "base64");
  let at = 0;
  const next = () => {
    const n = blob.readUInt32BE(at);
    const v = blob.subarray(at + 4, at + 4 + n);
    at += 4 + n;
    return v;
  };
  next();
  next();
  return createHash("sha1").update(next()).digest("hex").toUpperCase();
}
