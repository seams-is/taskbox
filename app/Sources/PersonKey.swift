// This Mac's person key (src/shell/keys.ts, person.ts): a P-256 key in the Secure Enclave with the access
// control .userPresence, so each signature needs Touch ID or this Mac's login password, on every Mac. The app
// makes it once and keeps its enclave-bound handle in a file (useless on any other Mac); it writes the public
// key beside it for the agent to pin. Only the app signs with it, after asking the person.
// Where the key lives is a PersonKeyStore: the Secure Enclave for the app; a stand-in for a dev build or test
// harness on temp folders (Agent.override), which never touches the Secure Enclave, keychain or Touch ID.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

// A key that signs: its public point, and a signature over a digest's message.
struct PersonSigner {
  let x963: Data
  let sign: (Data) throws -> Data
}

protocol PersonKeyStore: Sendable {
  // The key kept here, or nil. reason: what the person's Touch ID or password sheet says, for the real store.
  func load(asking reason: String?) -> PersonSigner?
  func make() throws -> PersonSigner
}

// The Secure Enclave, its handle in a file.
struct EnclaveStore: PersonKeyStore {
  let handle: URL

  func load(asking reason: String?) -> PersonSigner? {
    let context = reason.map { r in
      let c = LAContext()
      c.localizedReason = r
      return c
    }
    guard let data = try? Data(contentsOf: handle),
      let key = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: context)
    else { return nil }
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }

  func make() throws -> PersonSigner {
    guard SecureEnclave.isAvailable else { throw PersonKey.Failure(why: "this Mac has no Secure Enclave, so it can't make the key approvals are signed with") }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
      throw PersonKey.Failure(why: "the Secure Enclave's access control couldn't be made: \(error?.takeRetainedValue().localizedDescription ?? "no reason given")")
    }
    let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
    try PersonKey.write(key.dataRepresentation, to: handle)
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }
}

// The stand-in: a software key in the temp folder. Signs without asking anyone.
struct StandInStore: PersonKeyStore {
  let file: URL

  func load(asking reason: String?) -> PersonSigner? {
    guard let data = try? Data(contentsOf: file), let key = try? P256.Signing.PrivateKey(rawRepresentation: data) else { return nil }
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }

  func make() throws -> PersonSigner {
    let key = P256.Signing.PrivateKey()
    try PersonKey.write(key.rawRepresentation, to: file)
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }
}

enum PersonKey {
  static let dir = URL(fileURLWithPath: Agent.socketPath).deletingLastPathComponent().appendingPathComponent("key")
  static let pub = dir.appendingPathComponent("person.pub")
  static let application = "ssh:taskbox-person"
  static let namespace = "taskbox-person"
  // The app as it ships always uses the Secure Enclave. On temp folders, the stand-in, unless the harness asks
  // for the real one (TASKBOX_PERSON_KEY=enclave: release/selftest-person.sh, in a VM).
  static let store: any PersonKeyStore = Agent.override == nil || ProcessInfo.processInfo.environment["TASKBOX_PERSON_KEY"] == "enclave"
    ? EnclaveStore(handle: dir.appendingPathComponent("person.key"))
    : StandInStore(file: dir.appendingPathComponent("person.test-key"))

  struct Failure: Error { let why: String }

  // The key's public line: made now if there is none. Making it asks nothing; signing does.
  @discardableResult static func ensure() throws -> String {
    let key = try store.load(asking: nil) ?? store.make()
    let line = SSHSig.publicLine(x963: key.x963, application: application)
    if (try? String(contentsOf: pub, encoding: .utf8)) != "\(line)\n" { try write(Data("\(line)\n".utf8), to: pub) }
    return line
  }

  static func write(_ data: Data, to url: URL) throws {
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let tmp = url.appendingPathExtension("new")
    FileManager.default.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: 0o600])
    _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
  }

  // Asks the person (Touch ID, or the Mac's password where there's no Touch ID), then signs text. Blocking.
  static func sign(_ text: String, reason: String) throws -> String {
    try ensure()
    guard let key = store.load(asking: reason) else { throw Failure(why: "this Mac's approval key can't be read: quit Taskbox and open it again") }
    do {
      return try SSHSig.armoured(message: Data(text.utf8), namespace: namespace, x963: key.x963, application: application, flags: 0x01,
                                 counter: UInt32(truncatingIfNeeded: Int(Date().timeIntervalSince1970)), sign: key.sign)
    } catch {
      throw Failure(why: "Touch ID or the password wasn't given, so nothing was done.")
    }
  }
}
