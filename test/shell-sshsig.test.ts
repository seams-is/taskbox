// A security key's SSH key lines and signatures: the key's shape, the in-process check of a signature,
// and the hashes sc_auth names Secure Enclave keys by.
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { labelHashes, PEER_NS, pointHash } from "../src/shell/keys.ts";
import { signsInProcess, skKeyProblem } from "../src/shell/sshsig.ts";
import { keyPair, sshsig } from "./sshsig.ts";

const str = (b: Buffer | string) => {
  const x = Buffer.from(b);
  const n = Buffer.alloc(4);
  n.writeUInt32BE(x.length);
  return Buffer.concat([n, x]);
};
// A real P-256 point, as a plain ssh public key line and as a security key's.
function point(): Buffer {
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
}
const plain = (q = point()) => `ecdsa-sha2-nistp256 ${Buffer.concat([str("ecdsa-sha2-nistp256"), str("nistp256"), str(q)]).toString("base64")}`;
const p256 = () => skEcdsa(point() as Buffer<ArrayBuffer>);
const skEcdsa = (q = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]), app = "ssh:") => `sk-ecdsa-sha2-nistp256@openssh.com ${Buffer.concat([str("sk-ecdsa-sha2-nistp256@openssh.com"), str("nistp256"), str(q), str(app)]).toString("base64")}`;
const skEd = (pk = Buffer.alloc(32, 9)) => `sk-ssh-ed25519@openssh.com ${Buffer.concat([str("sk-ssh-ed25519@openssh.com"), str(pk), str("ssh:")]).toString("base64")}`;

const A = p256();
const B = p256();

describe("skKeyProblem", () => {
  const good: [string, string][] = [
    ["a security key's P-256 key, as ssh-keygen -K gives for the Secure Enclave", A],
    ["another", skEcdsa()],
  ];
  for (const [what, k] of good) test(`takes ${what}`, () => expect(skKeyProblem(k)).toBeUndefined());

  const rsa = `ssh-rsa ${Buffer.concat([str("ssh-rsa"), str(Buffer.from([1, 0, 1])), str(Buffer.alloc(257, 1))]).toString("base64")}`;
  const ed = `ssh-ed25519 ${Buffer.concat([str("ssh-ed25519"), str(Buffer.alloc(32, 1))]).toString("base64")}`;
  const [type, b64] = A.split(" ") as [string, string];
  const blob = Buffer.from(b64, "base64");
  const refused: [string, unknown][] = [
    ["nothing", undefined],
    ["a plain P-256 key, whose signature can't show the owner was present", plain()],
    ["a security key's ed25519 key", skEd()],
    ["a number", 3],
    ["an RSA key", rsa],
    ["a plain ed25519 key", ed],
    ["a comment after it", `${A} pat@mac`],
    ["two spaces", `${type}  ${b64}`],
    ["a newline after it", `${A}\n`],
    ["a second line", `${A}\n${B}`],
    ["base64 that isn't base64", `${type} ${b64.slice(0, -2)}!!`],
    ["the type of one key and the blob of another", `sk-ecdsa-sha2-nistp256@openssh.com ${plain().split(" ")[1]}`],
    ["a cut blob", `${type} ${blob.subarray(0, blob.length - 4).toString("base64")}`],
    ["bytes after the blob", `${type} ${Buffer.concat([blob, Buffer.from([0, 0, 0, 0])]).toString("base64")}`],
    ["another curve", `${type} ${Buffer.concat([str(type), str("nistp384"), str(Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]))]).toString("base64")}`],
    ["a compressed point", `${type} ${Buffer.concat([str(type), str("nistp256"), str(Buffer.concat([Buffer.from([2]), Buffer.alloc(32)]))]).toString("base64")}`],
    ["a security key with no application", `sk-ecdsa-sha2-nistp256@openssh.com ${Buffer.concat([str("sk-ecdsa-sha2-nistp256@openssh.com"), str("nistp256"), str(Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]))]).toString("base64")}`],
    ["a security key whose application isn't ssh's", skEcdsa(undefined, "web:x")],
    ["an ed25519 security key of the wrong length", skEd(Buffer.alloc(31))],
    ["a length past the end", `${type} ${Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from(type)]).toString("base64")}`],
    ["a very long line", `${type} ${"A".repeat(2000)}`],
  ];
  for (const [what, k] of refused) test(`refuses ${what}`, () => expect(skKeyProblem(k)).toMatch(/^not one ssh public key line/));
});

describe("the in-process check of a signature", () => {
  const owner = keyPair();
  const stranger = keyPair();
  const msg = "the bytes the owner signed";
  const sig = (o: { namespace?: string; flags?: number } = {}) => sshsig(owner, new TextEncoder().encode(msg), { namespace: o.namespace ?? PEER_NS, ...(o.flags !== undefined ? { flags: o.flags } : {}) });
  test("refuses other bytes, keys, namespaces and, when asked for, a missing presence flag", () => {
    const good = sig();
    expect(signsInProcess(owner.key, msg, good, PEER_NS)).toBe(true);
    expect(signsInProcess(owner.key, `${msg}!`, good, PEER_NS)).toBe(false);
    expect(signsInProcess(stranger.key, msg, good, PEER_NS)).toBe(false);
    expect(signsInProcess(owner.key, msg, sig({ namespace: "taskbox-release" }), PEER_NS)).toBe(false);
    expect(signsInProcess(owner.key, msg, sig({ flags: 0x04 }), PEER_NS)).toBe(false);
    expect(signsInProcess(owner.key, msg, sig({ flags: 0x04 }), PEER_NS, false)).toBe(true);
    expect(signsInProcess(owner.key, msg, "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n", PEER_NS)).toBe(false);
  });

  test("it and ssh-keygen agree on a real Secure Enclave signature, and on other bytes", () => {
    const fx = (n: string) => join(import.meta.dir, "fixtures/se-signature", n);
    const key = readFileSync(fx("key.pub"), "utf8").trim();
    const message = readFileSync(fx("message.txt"));
    const signature = readFileSync(fx("message.txt.sig"), "utf8");
    const keygen = (m: Uint8Array) => {
      const dir = mkdtempSync(join(process.env.TMPDIR!, "se-"));
      writeFileSync(join(dir, "signers"), `taskbox-release namespaces="taskbox-release" ${key}\n`);
      writeFileSync(join(dir, "sig"), signature);
      return Bun.spawnSync(["/usr/bin/ssh-keygen", "-Y", "verify", "-f", join(dir, "signers"), "-I", "taskbox-release", "-n", "taskbox-release", "-s", join(dir, "sig")], { stdin: new Blob([m]), env: { PATH: "/usr/bin:/bin" } }).exitCode === 0;
    };
    expect(keygen(message)).toBe(true);
    expect(signsInProcess(key, message, signature, "taskbox-release")).toBe(true);
    const other = Buffer.concat([message, Buffer.from("x")]);
    expect(keygen(other)).toBe(false);
    expect(signsInProcess(key, other, signature, "taskbox-release")).toBe(false);
    expect(signsInProcess(key, message, signature, PEER_NS)).toBe(false);
  });
});

describe("sc_auth's names for Secure Enclave keys", () => {
  test("the hash of a key is SHA-1 of its point; the list is read for one label only", () => {
    const k = keyPair();
    const s = Buffer.from(k.key.split(" ")[1]!, "base64");
    const q = s.subarray(4 + s.readUInt32BE(0) + 4 + 8 + 4, 4 + s.readUInt32BE(0) + 4 + 8 + 4 + 65);
    const hash = pointHash(k.key);
    expect(hash).toBe(createHash("sha1").update(q).digest("hex").toUpperCase());
    expect(labelHashes(`Key Type  Public Key Hash  Label\nec-256  ${hash}  workshop-device\ny ${hash.toLowerCase()} other\nz ${"B".repeat(40)} workshop-device ${"C".repeat(40)}\n`, "workshop-device")).toEqual([hash]);
  });
});
