// This Mac's person key (src/shell/keys.ts, person.ts): a P-256 key in the Secure Enclave with the access
// control .userPresence, so each signature needs Touch ID or this Mac's login password. Only the app signs with
// it, after asking the person. The release keeps the key, and the pin of its public key, in the data protection
// keychain under the app's own access group (keychain-access-groups, authorised by its Developer ID provisioning
// profile: app/build.sh), so only Taskbox, signed by its team, can read, replace or plant either. No file holds
// them. The agent asks the app for the key (Taskbox --person-key) and never reads one anywhere else.
// A key that isn't the pinned one is "changed": nothing is approved with it until the person accepts it here,
// with Touch ID (accept).
// Where the key lives is a PersonKeyStore. An app without the entitlement (a dev build, CI's ad hoc build) and
// every test harness use the stand-in, which never touches the Secure Enclave, keychain or Touch ID.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

// A key that signs: its public point, and a signature over a message.
struct PersonSigner {
  let x963: Data
  let sign: (Data) throws -> Data
}

protocol PersonKeyStore: Sendable {
  // The key kept here, or nil. reason: what the person's Touch ID or password sheet says, for a real store.
  func load(asking reason: String?) -> PersonSigner?
  func make() throws -> PersonSigner
  // The public line accepted for this Mac: set at the first key, and by the person accepting a new one.
  func pinned() -> String?
  func pin(_ line: String) throws
  func forget()
}

// The release's store: the Secure Enclave key and its pin, in the data protection keychain, in the app's
// default access group (the first in its keychain-access-groups).
struct DataProtectionStore: PersonKeyStore {
  static let tag = Data("is.seams.taskbox.person".utf8)
  private var key: [String: Any] {
    [kSecClass as String: kSecClassKey, kSecAttrApplicationTag as String: Self.tag, kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom, kSecUseDataProtectionKeychain as String: true]
  }
  private var pinItem: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "taskbox-person-pin", kSecAttrAccount as String: "pin", kSecUseDataProtectionKeychain as String: true]
  }

  func load(asking reason: String?) -> PersonSigner? {
    var q = key.merging([kSecReturnRef as String: true]) { $1 }
    if let reason {
      let c = LAContext()
      c.localizedReason = reason
      q[kSecUseAuthenticationContext as String] = c
    }
    var out: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let ref = out, CFGetTypeID(ref) == SecKeyGetTypeID() else { return nil }
    return signer(ref as! SecKey)
  }

  func make() throws -> PersonSigner {
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
      throw PersonKey.Failure(why: "the Secure Enclave's access control couldn't be made: \(error?.takeRetainedValue().localizedDescription ?? "no reason given")")
    }
    let attrs: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits as String: 256, kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
      kSecUseDataProtectionKeychain as String: true,
      kSecPrivateKeyAttrs as String: [kSecAttrIsPermanent as String: true, kSecAttrApplicationTag as String: Self.tag, kSecAttrAccessControl as String: access, kSecAttrLabel as String: "taskbox-person"] as [String: Any],
    ]
    guard let made = SecKeyCreateRandomKey(attrs as CFDictionary, &error), let s = signer(made) else {
      throw PersonKey.Failure(why: "the Secure Enclave didn't make the key approvals are signed with: \(error?.takeRetainedValue().localizedDescription ?? "no reason given")")
    }
    return s
  }

  private func signer(_ k: SecKey) -> PersonSigner? {
    guard let pub = SecKeyCopyPublicKey(k), let x963 = SecKeyCopyExternalRepresentation(pub, nil) as Data? else { return nil }
    return PersonSigner(x963: x963) { message in
      var error: Unmanaged<CFError>?
      guard let der = SecKeyCreateSignature(k, .ecdsaSignatureMessageX962SHA256, message as CFData, &error) as Data? else {
        throw PersonKey.Failure(why: error?.takeRetainedValue().localizedDescription ?? "no signature")
      }
      return try P256.Signing.ECDSASignature(derRepresentation: der).rawRepresentation
    }
  }

  func pinned() -> String? {
    var out: CFTypeRef?
    guard SecItemCopyMatching(pinItem.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
    return String(data: d, encoding: .utf8)
  }

  func pin(_ line: String) throws {
    SecItemDelete(pinItem as CFDictionary)
    let r = SecItemAdd(pinItem.merging([kSecValueData as String: Data(line.utf8)]) { $1 } as CFDictionary, nil)
    guard r == errSecSuccess else { throw PersonKey.Failure(why: "the keychain didn't keep the approval key's pin (error \(r))") }
  }

  func forget() {
    SecItemDelete(key as CFDictionary)
    SecItemDelete(pinItem as CFDictionary)
  }
}

// A Secure Enclave key whose handle is a file: only for release/selftest-person.sh, a probe in a VM with no
// provisioning profile, which checks the password in place of Touch ID (TASKBOX_PERSON_KEY=enclave).
struct EnclaveFileStore: PersonKeyStore {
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
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
      throw PersonKey.Failure(why: "the Secure Enclave's access control couldn't be made: \(error?.takeRetainedValue().localizedDescription ?? "no reason given")")
    }
    let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
    try PersonKey.write(key.dataRepresentation, to: handle)
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }

  func pinned() -> String? { nil }
  func pin(_ line: String) throws {}
  func forget() { try? FileManager.default.removeItem(at: handle) }
}

// The stand-in: a software key and its pin in files beside the agent's state. Signs without asking anyone.
struct StandInStore: PersonKeyStore {
  let dir: URL
  private var file: URL { dir.appendingPathComponent("person.test-key") }
  private var pinFile: URL { dir.appendingPathComponent("person.test-pin") }

  func load(asking reason: String?) -> PersonSigner? {
    guard let data = try? Data(contentsOf: file), let key = try? P256.Signing.PrivateKey(rawRepresentation: data) else { return nil }
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }

  func make() throws -> PersonSigner {
    let key = P256.Signing.PrivateKey()
    try PersonKey.write(key.rawRepresentation, to: file)
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }

  func pinned() -> String? { try? String(contentsOf: pinFile, encoding: .utf8) }
  func pin(_ line: String) throws { try PersonKey.write(Data(line.utf8), to: pinFile) }
  func forget() {
    try? FileManager.default.removeItem(at: file)
    try? FileManager.default.removeItem(at: pinFile)
  }
}

enum PersonKey {
  static let dir = URL(fileURLWithPath: Agent.socketPath).deletingLastPathComponent().appendingPathComponent("key")
  static let application = "ssh:taskbox-person"
  static let namespace = "taskbox-person"
  static let arg = "--person-key"

  // Whether this app was signed with a keychain access group, which only its provisioning profile allows.
  static let entitled: Bool = {
    guard let task = SecTaskCreateFromSelf(nil) else { return false }
    return SecTaskCopyValueForEntitlement(task, "keychain-access-groups" as CFString, nil) != nil
  }()

  static let store: any PersonKeyStore = {
    if Agent.override == nil && entitled { return DataProtectionStore() }
    if Agent.override != nil && ProcessInfo.processInfo.environment["TASKBOX_PERSON_KEY"] == "enclave" { return EnclaveFileStore(handle: dir.appendingPathComponent("person.key")) }
    return StandInStore(dir: dir)
  }()

  struct Failure: Error { let why: String }

  // The key's public line, made now if there is none (making it asks nothing; signing does), and whether it is
  // other than the pinned one. The first key is pinned as it is made. Before rc.6 the key's handle and public key
  // were files this account could write: they are never read again, and are removed.
  @discardableResult static func ensure() throws -> (line: String, changed: Bool) {
    if store is DataProtectionStore { for f in ["person.key", "person.pub"] { try? FileManager.default.removeItem(at: dir.appendingPathComponent(f)) } }
    let key = try store.load(asking: nil) ?? store.make()
    let line = SSHSig.publicLine(x963: key.x963, application: application)
    guard let pin = store.pinned() else {
      try store.pin(line)
      return (line, false)
    }
    return (line, pin != line)
  }

  // Taskbox --person-key: what the agent reads, "LINE" or "changed LINE".
  static func answer() -> Int32 {
    do {
      let s = try ensure()
      print(s.changed ? "changed \(s.line)" : s.line)
      return 0
    } catch {
      FileHandle.standardError.write(Data("\((error as? Failure)?.why ?? "\(error)")\n".utf8))
      return 1
    }
  }

  // The person accepts a key that isn't the pinned one: Touch ID or the password with that key, then it is pinned.
  static func accept(reason: String) throws {
    let s = try ensure()
    guard s.changed else { return }
    _ = try sign("taskbox-person accept\n\(s.line)\n", reason: reason)
    try store.pin(s.line)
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
