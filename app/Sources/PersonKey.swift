// This Mac's person key (src/shell/keys.ts, person.ts): a P-256 key in the Secure Enclave with the access
// control .userPresence, so each signature needs Touch ID or this Mac's login password, on every Mac. The app
// makes it once and keeps its enclave-bound handle in a file (useless on any other Mac); it writes the public
// key beside it for the agent to pin. Only the app signs with it, after asking the person.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum PersonKey {
  static let dir = URL(fileURLWithPath: Agent.socketPath).deletingLastPathComponent().appendingPathComponent("key")
  static let handle = dir.appendingPathComponent("person.key")
  static let pub = dir.appendingPathComponent("person.pub")
  static let application = "ssh:taskbox-person"
  static let namespace = "taskbox-person"

  struct Failure: Error { let why: String }

  private static func load(_ context: LAContext? = nil) -> SecureEnclave.P256.Signing.PrivateKey? {
    guard let data = try? Data(contentsOf: handle) else { return nil }
    return try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: context)
  }

  // The key's public line: made now if there is none. Making it asks nothing; signing does.
  @discardableResult static func ensure() throws -> String {
    let key: SecureEnclave.P256.Signing.PrivateKey
    if let k = load() {
      key = k
    } else {
      guard SecureEnclave.isAvailable else { throw Failure(why: "this Mac has no Secure Enclave, so it can't make the key approvals are signed with") }
      var error: Unmanaged<CFError>?
      guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
        throw Failure(why: "the Secure Enclave's access control couldn't be made: \(error?.takeRetainedValue().localizedDescription ?? "no reason given")")
      }
      key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try write(key.dataRepresentation, to: handle)
    }
    let line = SSHSig.publicLine(x963: key.publicKey.x963Representation, application: application)
    if (try? String(contentsOf: pub, encoding: .utf8)) != "\(line)\n" { try write(Data("\(line)\n".utf8), to: pub) }
    return line
  }

  private static func write(_ data: Data, to url: URL) throws {
    let tmp = url.appendingPathExtension("new")
    FileManager.default.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: 0o600])
    _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
  }

  // Asks the person (Touch ID, or the Mac's password where there's no Touch ID), then signs text. Blocking.
  static func sign(_ text: String, reason: String) throws -> String {
    try ensure()
    let context = LAContext()
    context.localizedReason = reason
    guard let key = load(context) else { throw Failure(why: "this Mac's approval key can't be read: quit Taskbox and open it again") }
    do {
      return try SSHSig.armoured(message: Data(text.utf8), namespace: namespace, x963: key.publicKey.x963Representation, application: application, flags: 0x01,
                                 counter: UInt32(truncatingIfNeeded: Int(Date().timeIntervalSince1970))) { try key.signature(for: $0).rawRepresentation }
    } catch {
      throw Failure(why: "Touch ID or the password wasn't given, so nothing was done.")
    }
  }
}
