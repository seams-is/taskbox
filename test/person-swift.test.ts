// The app's person signatures (app/Sources/SSHSig.swift) in the format the agent checks: the Swift encoder is
// built here with a software P-256 key in place of the Secure Enclave's, and what it signs must check in
// process (person.ts's way, the user-present flag needed) and with Apple's own ssh-keygen.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skKeyProblem, signsInProcess } from "../src/shell/sshsig.ts";
import { PERSON_NS, proofText } from "../src/shell/person.ts";

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "person-swift-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!swiftc)("the app's person signatures", () => {
  test("check in process and with ssh-keygen; a changed message or a cleared presence flag doesn't", () => {
    const main = join(dir, "main.swift");
    writeFileSync(
      main,
      `import CryptoKit
import Foundation
let key = P256.Signing.PrivateKey()
let message = Data(CommandLine.arguments[1].utf8)
let flags = UInt8(CommandLine.arguments[2])!
print(SSHSig.publicLine(x963: key.publicKey.x963Representation, application: "ssh:taskbox-person"))
print(try SSHSig.armoured(message: message, namespace: "taskbox-person", x963: key.publicKey.x963Representation, application: "ssh:taskbox-person", flags: flags, counter: 7) { try key.signature(for: $0).rawRepresentation }, terminator: "")
`,
    );
    const bin = join(dir, "sign");
    const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-swift-version", "6", "-o", bin, join(import.meta.dir, "..", "app", "Sources", "SSHSig.swift"), main]);
    expect(built.stderr.toString()).toBe("");
    const text = proofText({ mac: "mac-a", on: "taskbox-1", action: "approve", id: "ws", at: 1_800_000_000_000 });
    // Several runs: r and s with and without a high bit, so mpint padding is covered.
    for (let i = 0; i < 8; i++) {
      const out = Bun.spawnSync([bin, text, "1"]).stdout.toString();
      const [pub, ...rest] = out.split("\n");
      const sig = rest.join("\n");
      expect(skKeyProblem(pub)).toBeUndefined();
      expect(signsInProcess(pub!, text, sig, PERSON_NS, true)).toBe(true);
      expect(signsInProcess(pub!, `${text}x`, sig, PERSON_NS, true)).toBe(false);
      expect(signsInProcess(pub!, text, sig, "taskbox-peer", true)).toBe(false);
      writeFileSync(join(dir, "sig"), sig);
      const keygen = Bun.spawnSync(["/usr/bin/ssh-keygen", "-Y", "check-novalidate", "-n", PERSON_NS, "-s", join(dir, "sig")], { stdin: new TextEncoder().encode(text) });
      expect(keygen.exitCode).toBe(0);
    }
    const [pub0, ...rest0] = Bun.spawnSync([bin, text, "0"]).stdout.toString().split("\n");
    expect(signsInProcess(pub0!, text, rest0.join("\n"), PERSON_NS, true)).toBe(false);
  }, 120_000);
});
