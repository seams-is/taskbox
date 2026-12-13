// Release tags and signatures: the tag pattern and its order, ssh-keygen's good-signature line, and the
// presence flag read from an SSHSIG.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goodSignature, NAMESPACE, parseStatement, PRINCIPAL, RELEASE_TAG, type Statement } from "../src/release.ts";
import { skFlags } from "../src/shell/sshsig.ts";

// A security key's SSHSIG, as ssh-keygen -Y sign armours it, with these flags. Its signature bytes
// are zeros: ssh-keygen is faked, and Workshop reads only the flags itself.
function sshsig(flags: number): Uint8Array {
  const s = (b: Buffer | string) => {
    const x = Buffer.from(b);
    const l = Buffer.alloc(4);
    l.writeUInt32BE(x.length);
    return Buffer.concat([l, x]);
  };
  const inner = Buffer.concat([s("sk-ecdsa-sha2-nistp256@openssh.com"), s(Buffer.alloc(72)), Buffer.from([flags, 0, 0, 0, 1])]);
  const ver = Buffer.alloc(4);
  ver.writeUInt32BE(1);
  const blob = Buffer.concat([Buffer.from("SSHSIG"), ver, s("key"), s("taskbox-release"), s(""), s("sha512"), s(inner)]);
  return new TextEncoder().encode(`-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").match(/.{1,70}/g)!.join("\n")}\n-----END SSH SIGNATURE-----\n`);
}

const TAG = "v3.0.0-rc.1";

function statementFor(tree: string, over: Partial<Statement> = {}): Statement {
  return {
    v: 1,
    name: "workshop",
    version: "3.0.0-rc.1",
    channel: "beta",
    tag: TAG,
    tarball: `workshop-${TAG}.tar.gz`,
    sha256: "f".repeat(64),
    tree,
    assets: { "tailscale-1.104.5.tar.gz": "a".repeat(64) },
    minFrom: "2.0.0",
    settingsSchema: [4, 4],
    answers: [3, 4],
    pr: 61,
    mergedAt: "2026-11-30T10:00:00Z",
    commit: "d".repeat(40),
    notes: "",
    ...over,
  };
}

describe("trial tags", () => {
  test("vX.Y.Z-rc.N is a release tag, and semver orders a trial before its release", () => {
    for (const t of ["v3.0.0-rc.1", "v2.6.1", "v10.0.0-rc.12"]) expect(RELEASE_TAG.test(t)).toBe(true);
    for (const t of ["v3.0.0-rc", "v3.0.0-beta.1", "v3.0.0-rc.1.2", "3.0.0", "v3.0"]) expect(RELEASE_TAG.test(t)).toBe(false);
    // Leading zeros aren't release tags, so two tags never name one version.
    for (const t of ["v03.0.0", "v3.00.0", "v3.0.0-rc.01", "v3.0.0-rc.0"]) expect(RELEASE_TAG.test(t)).toBe(false);
    expect(parseStatement(`${JSON.stringify({ ...statementFor("e".repeat(40)), version: "3.0.0-rc.01", tag: "v3.0.0-rc.01", tarball: "workshop-v3.0.0-rc.01.tar.gz" })}\n`)).toBeUndefined();
    expect(parseStatement(`${JSON.stringify(statementFor("e".repeat(40)))}\n`)).toBeDefined();
    expect(parseStatement(`${JSON.stringify({ ...statementFor("e".repeat(40)), channel: "stable" })}\n`)).toBeUndefined(); // a trial is beta
  });
});

describe("signatures", () => {
  // A real signature from a Secure Enclave key, made with Touch ID over a trial file, checked by the
  // real ssh-keygen against a fixture signers file that pins that key, with the user-present flag.
  test.serial("a Secure Enclave key verifies a real signature, and it carries the user-present flag", () => {
    const fx = (n: string) => join(import.meta.dir, "fixtures", n);
    const out = Bun.spawnSync(
      ["/usr/bin/ssh-keygen", "-Y", "verify", "-f", fx("release-key-trial.signers"), "-I", PRINCIPAL, "-n", NAMESPACE, "-s", fx("release-key-trial.txt.sig")],
      { stdin: new Blob([readFileSync(fx("release-key-trial.txt"))]), env: { PATH: "/usr/bin:/bin" } },
    );
    expect(out.exitCode).toBe(0);
    expect(goodSignature(out.stdout.toString())).toBe("SHA256:6svEoyQYx/wAnyJMe9gNoIup7oa5Oq9DDOJz1MOVrGw");
    const flags = skFlags(new Uint8Array(readFileSync(fx("release-key-trial.txt.sig"))));
    expect(flags !== undefined && (flags & 1) === 1).toBe(true);
  });

  test.serial("ssh-keygen's line for a good signature gives the key's type and fingerprint, from the real ssh-keygen", () => {
    const dir = mkdtempSync(join(process.env.TMPDIR!, "workshop-sig-"));
    const run = (args: string[], stdin?: string) => Bun.spawnSync(["/usr/bin/ssh-keygen", ...args], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), env: { PATH: "/usr/bin:/bin" } });
    run(["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", join(dir, "k")]);
    writeFileSync(join(dir, "msg"), "statement\n");
    run(["-Y", "sign", "-n", "taskbox-release", "-f", join(dir, "k"), join(dir, "msg")]);
    writeFileSync(join(dir, "signers"), `taskbox-release namespaces="taskbox-release" ${readFileSync(join(dir, "k.pub"), "utf8")}`);
    const v = run(["-Y", "verify", "-f", join(dir, "signers"), "-I", "taskbox-release", "-n", "taskbox-release", "-s", join(dir, "msg.sig")], "statement\n");
    expect(v.exitCode).toBe(0);
    expect(goodSignature(v.stdout.toString() + v.stderr.toString())).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  test.serial("a signature's presence flag is read from the SSHSIG itself", () => {
    expect(skFlags(sshsig(0x01))).toBe(1);
    expect(skFlags(sshsig(0x00))).toBe(0);
    expect(skFlags(new TextEncoder().encode("not a signature"))).toBeUndefined();
  });

});
