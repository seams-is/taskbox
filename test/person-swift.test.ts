// The app's person signatures (app/Sources/SSHSig.swift) in the format the agent checks: the Swift encoder is
// built here with a software P-256 key in place of the Secure Enclave's, and what it signs must check in
// process (person.ts's way, the user-present flag needed) and with Apple's own ssh-keygen.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { skKeyProblem, signsInProcess } from "../src/shell/sshsig.ts";
import { PERSON_NS, proofText } from "../src/shell/person.ts";
import { buildSwift, run, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

describe.skipIf(!SWIFTC)("the app's person signatures", () => {
  test("check in process and with ssh-keygen; a changed message or a cleared presence flag doesn't", async () => {
    const dir = tmp("person-swift-");
    const { bin, warnings } = await buildSwift({
      dir,
      name: "sign",
      sources: [source("SSHSig.swift")],
      main: `import CryptoKit
import Foundation
let key = P256.Signing.PrivateKey()
let message = Data(CommandLine.arguments[1].utf8)
let flags = UInt8(CommandLine.arguments[2])!
print(SSHSig.publicLine(x963: key.publicKey.x963Representation, application: "ssh:taskbox-person"))
print(try SSHSig.armoured(message: message, namespace: "taskbox-person", x963: key.publicKey.x963Representation, application: "ssh:taskbox-person", flags: flags, counter: 7) { try key.signature(for: $0).rawRepresentation }, terminator: "")
`,
    });
    expect(warnings).toBe("");
    const text = proofText({ machine: "machine_" + "a".repeat(32), on: "machine_" + "b".repeat(32), action: "confirm-code", id: "machine_" + "c".repeat(32), at: 1_800_000_000_000 });
    // Several runs: r and s with and without a high bit, so mpint padding is covered.
    for (let i = 0; i < 8; i++) {
      const out = (await run([bin, text, "1"])).stdout;
      const [pub, ...rest] = out.split("\n");
      const sig = rest.join("\n");
      expect(skKeyProblem(pub)).toBeUndefined();
      expect(signsInProcess(pub!, text, sig, PERSON_NS, true)).toBe(true);
      expect(signsInProcess(pub!, `${text}x`, sig, PERSON_NS, true)).toBe(false);
      expect(signsInProcess(pub!, text, sig, "taskbox-peer", true)).toBe(false);
      writeFileSync(join(dir, "sig"), sig);
      const keygen = await run(["/usr/bin/ssh-keygen", "-Y", "check-novalidate", "-n", PERSON_NS, "-s", join(dir, "sig")], { stdin: text });
      expect(keygen.code).toBe(0);
    }
    const [pub0, ...rest0] = (await run([bin, text, "0"])).stdout.split("\n");
    expect(signsInProcess(pub0!, text, rest0.join("\n"), PERSON_NS, true)).toBe(false);
  }, 120_000);
});
