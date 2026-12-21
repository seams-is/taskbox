// The app's person key store (app/Sources/PersonKey.swift) against a fake store, with no keychain, Secure Enclave
// or Touch ID: a key is made and pinned only when there is none, never because the keychain couldn't be read;
// Remove's --remove deletes it only with the person's yes, and never waits on a sheet no one answers. And the app's
// decoder (app/Sources/Models.swift) reads what an rc.5 background process sends, for the upgrade's mixed app and agent.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildSwift, source, SWIFTC } from "./swift-kit.ts";
import { tmp } from "./tmpclean.ts";

async function build(name: string, files: string[], main: string): Promise<string> {
  return (await buildSwift({ dir: tmp(`person-key-${name}-`), name, main, sources: files.map(source) })).bin;
}

describe.skipIf(!SWIFTC)("the app's person key, against a fake store", () => {
  test("a read error makes no key and pins nothing; only 'none' makes one; Remove deletes it only with a yes, and goes on when no one answers", async () => {
    const bin = await build("store", ["PersonKey.swift", "SSHSig.swift", "Copy.swift"], `import CryptoKit
import Foundation

// What PersonKey.swift needs of the app: where the agent's state is, and that this isn't a release.
enum Agent {
  static let socketPath = "/tmp/taskbox-test-none/agent.sock"
  static let override: String? = "test"
}

enum Found { case key, none, error }
// How the person answers the sheet: yes, no, not at all until it is taken away, or a signature that never ends.
enum Person { case yes, no, away, stuck }

final class Fake: PersonKeyStore, @unchecked Sendable {
  var key: Found
  var pin: Found
  var person = Person.yes
  var made = 0, pins = 0, forgot = 0
  let k = P256.Signing.PrivateKey()
  init(key: Found, pin: Found) { (self.key, self.pin) = (key, pin) }
  func load(asking ask: PersonSheet?) throws -> PersonSigner? {
    switch key {
    case .error: throw PersonKey.Failure(why: "errSecInteractionNotAllowed")
    case .none: return nil
    case .key:
      let (k, person) = (self.k, self.person)
      let away = DispatchSemaphore(value: 0)
      ask?.onCancel { away.signal() }
      return PersonSigner(x963: k.publicKey.x963Representation) { d in
        switch person {
        case .yes: return try k.signature(for: d).rawRepresentation
        case .no: throw PersonKey.Failure(why: "cancelled")
        case .away: away.wait(); throw PersonKey.Failure(why: "invalidated")
        case .stuck: while true { sleep(60) }
        }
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
func forget(_ f: Fake, _ person: Person = .yes) -> String {
  f.person = person
  let at = Date()
  let r = PersonKey.forgetAsked(f, reason: "test", within: 0.5, grace: 0.5)
  return "\\(r) forgot=\\(f.forgot) waited=\\(Date().timeIntervalSince(at) < 3)"
}
print("forget-yes", forget(Fake(key: .key, pin: .key)))
print("forget-no", forget(Fake(key: .key, pin: .key), .no))
print("forget-away", forget(Fake(key: .key, pin: .key), .away))
print("forget-stuck", forget(Fake(key: .key, pin: .key), .stuck))
print("forget-locked", forget(Fake(key: .error, pin: .key)))
print("forget-none", forget(Fake(key: .none, pin: .none)))
`);
    const out = Bun.spawnSync([bin]).stdout.toString().trim().split("\n");
    expect(out).toEqual([
      "locked-key threw made=0 pins=0",
      "locked-pin threw made=0 pins=0",
      "none ok changed=false made=1 pins=1",
      "changed ok changed=true made=0 pins=0",
      "forget-yes yes forgot=1 waited=true",
      "forget-no no forgot=0 waited=true",
      "forget-away unanswered forgot=0 waited=true",
      "forget-stuck unanswered forgot=0 waited=true",
      "forget-locked no forgot=0 waited=true",
      "forget-none yes forgot=1 waited=true",
    ]);
  }, 180_000);
});

describe.skipIf(!SWIFTC)("the app's decoder, beside an rc.5 background process", () => {
  test("reads its watch line whole: the menu shows its rows, and nothing is dropped", async () => {
    const bin = await build("decode", ["Models.swift", "Copy.swift"], `import Foundation
let line = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let s = try JSONDecoder().decode(Snapshot.self, from: line)
print(s.name, s.agent ?? "-", s.view.needsYou.map { "\\($0.mac)|\\($0.item ?? "-")" }.joined(separator: ","), (s.items ?? []).map(\\.state).joined(separator: ","), s.view.peers.map(\\.name).joined(separator: ","), s.caps == nil, s.restartDue ?? "-")
`);
    const r = Bun.spawnSync([bin, join(import.meta.dir, "fixtures", "rc5-watch.json")]);
    expect(r.stderr.toString()).toBe("");
    expect(r.stdout.toString().trim()).toBe("the-box 4.0.0-rc.5 the-box|host-1 asking,starting mac-a true -");
  }, 180_000);
});
