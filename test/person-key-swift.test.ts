// The app's person key store (app/Sources/PersonKey.swift) against a fake store, with no keychain, Secure Enclave
// or Touch ID: a key is made and pinned only when there is none, never because the keychain couldn't be read;
// Remove's --remove deletes it only with the person's yes. And the app's decoder (app/Sources/Models.swift) reads
// what an rc.5 background process sends, for the upgrade's mixed app and agent.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const swiftc = existsSync("/usr/bin/xcrun") && Bun.spawnSync(["/usr/bin/xcrun", "--find", "swiftc"]).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "person-key-swift-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const src = (f: string) => join(import.meta.dir, "..", "app", "Sources", f);

function build(name: string, files: string[], main: string): string {
  // Top-level code only runs from a file named main.swift.
  mkdirSync(join(dir, name));
  writeFileSync(join(dir, name, "main.swift"), main);
  const bin = join(dir, `${name}.bin`);
  const built = Bun.spawnSync(["/usr/bin/xcrun", "swiftc", "-swift-version", "6", "-o", bin, ...files.map(src), join(dir, name, "main.swift")]);
  expect(built.stderr.toString().split("\n").filter((l) => l.includes("error:"))).toEqual([]);
  return bin;
}

describe.skipIf(!swiftc)("the app's person key, against a fake store", () => {
  test("a read error makes no key and pins nothing; only 'none' makes one; Remove deletes it only with a yes", () => {
    const bin = build("store", ["PersonKey.swift", "SSHSig.swift", "Copy.swift"], `import CryptoKit
import Foundation

// What PersonKey.swift needs of the app: where the agent's state is, and that this isn't a release.
enum Agent {
  static let socketPath = "/tmp/taskbox-test-none/agent.sock"
  static let override: String? = "test"
}

enum Found { case key, none, error }

final class Fake: PersonKeyStore, @unchecked Sendable {
  var key: Found
  var pin: Found
  var yes = true
  var made = 0, pins = 0, forgot = 0
  let k = P256.Signing.PrivateKey()
  init(key: Found, pin: Found) { (self.key, self.pin) = (key, pin) }
  func load(asking reason: String?) throws -> PersonSigner? {
    switch key {
    case .error: throw PersonKey.Failure(why: "errSecInteractionNotAllowed")
    case .none: return nil
    case .key:
      let (k, yes) = (self.k, self.yes)
      return PersonSigner(x963: k.publicKey.x963Representation) { d in
        guard yes else { throw PersonKey.Failure(why: "cancelled") }
        return try k.signature(for: d).rawRepresentation
      }
    }
  }
  func make() throws -> PersonSigner { made += 1; key = .key; return try load(asking: nil)! }
  func pinned() throws -> String? {
    switch pin {
    case .error: throw PersonKey.Failure(why: "errSecInteractionNotAllowed")
    case .none: return nil
    case .key: return "the pinned line"
    }
  }
  func pin(_ line: String) throws { pins += 1 }
  func forget() { forgot += 1 }
}

func ensure(_ f: Fake) -> String {
  do {
    let r = try PersonKey.ensure(f)
    return "ok changed=\\(r.changed) made=\\(f.made) pins=\\(f.pins)"
  } catch {
    return "threw made=\\(f.made) pins=\\(f.pins)"
  }
}
print("locked-key", ensure(Fake(key: .error, pin: .none)))
print("locked-pin", ensure(Fake(key: .key, pin: .error)))
print("none", ensure(Fake(key: .none, pin: .none)))
print("changed", ensure(Fake(key: .key, pin: .key)))
func forget(_ f: Fake) -> String { "\\(PersonKey.forgetAsked(f, reason: "test")) forgot=\\(f.forgot)" }
print("forget-yes", forget(Fake(key: .key, pin: .key)))
let no = Fake(key: .key, pin: .key)
no.yes = false
print("forget-no", forget(no))
print("forget-locked", forget(Fake(key: .error, pin: .key)))
print("forget-none", forget(Fake(key: .none, pin: .none)))
`);
    const out = Bun.spawnSync([bin]).stdout.toString().trim().split("\n");
    expect(out).toEqual([
      "locked-key threw made=0 pins=0",
      "locked-pin threw made=0 pins=0",
      "none ok changed=false made=1 pins=1",
      "changed ok changed=true made=0 pins=0",
      "forget-yes true forgot=1",
      "forget-no false forgot=0",
      "forget-locked false forgot=0",
      "forget-none true forgot=1",
    ]);
  }, 180_000);
});

describe.skipIf(!swiftc)("the app's decoder, beside an rc.5 background process", () => {
  test("reads its watch line whole: the menu shows its rows, and nothing is dropped", () => {
    const bin = build("decode", ["Models.swift", "Copy.swift"], `import Foundation
let line = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let s = try JSONDecoder().decode(Snapshot.self, from: line)
print(s.name, s.agent ?? "-", s.view.needsYou.map { "\\($0.mac)|\\($0.item ?? "-")|\\($0.command ?? "-")" }.joined(separator: ","), (s.items ?? []).map(\\.state).joined(separator: ","), s.view.peers.map(\\.name).joined(separator: ","), s.caps == nil, s.restartDue ?? "-")
`);
    const r = Bun.spawnSync([bin, join(import.meta.dir, "fixtures", "rc5-watch.json")]);
    expect(r.stderr.toString()).toBe("");
    expect(r.stdout.toString().trim()).toBe("the-box 4.0.0-rc.5 the-box|host-1|- asking,starting mac-a true -");
  }, 180_000);
});
