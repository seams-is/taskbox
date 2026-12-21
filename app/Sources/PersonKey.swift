// This Mac's person key (src/shell/keys.ts, person.ts): a P-256 key in the Secure Enclave with the access
// control .userPresence, so each signature needs Touch ID or this Mac's login password. Only the app signs with
// it, after asking the person. The release keeps the key, and the pin of its public key, in the data protection
// keychain under the app's own access group (keychain-access-groups, authorised by its Developer ID provisioning
// profile: app/build.sh), so only Taskbox, signed by its team, can read, replace or plant either. No file holds
// them. The agent asks the app for the key (Taskbox --person-key) and never reads one anywhere else.
// A key that isn't the pinned one is "changed": nothing is approved with it until the person accepts it here,
// with Touch ID (accept).
// Before rc.6 the key was a Secure Enclave key whose handle was a file (key/person.key), and paired Macs pinned
// it at pairing. Its handover (src/shell/handover.ts): the old key signs "old hands over to new", once, with
// Touch ID or the password (handOver), so paired Macs take the new key with no pairing again. The agent sends
// the statement, then deletes it and the old key's files once every paired Mac has taken it.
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

// One request to the person: what their Touch ID or password sheet says, and a way to take the sheet away
// unanswered (cancel), which makes the signature waiting on it fail. A store that shows a sheet says how to take it
// away (onCancel); one said after cancel runs at once.
final class PersonSheet: @unchecked Sendable {
  let reason: String
  private let lock = NSLock()
  private var cancelled = false
  private var stops: [() -> Void] = []
  init(_ reason: String) { self.reason = reason }

  func onCancel(_ stop: @escaping () -> Void) {
    lock.lock()
    if cancelled {
      lock.unlock()
      stop()
      return
    }
    stops.append(stop)
    lock.unlock()
  }

  func cancel() {
    lock.lock()
    cancelled = true
    let now = stops
    stops = []
    lock.unlock()
    for stop in now { stop() }
  }
}

protocol PersonKeyStore: Sendable {
  // The key kept here, or nil when there is none. ask: what the person's Touch ID or password sheet says, for a
  // real store, and how it is taken away. It throws when the keychain couldn't say (locked, or any other error): a
  // key is made only when there is none, never because a read failed.
  func load(asking ask: PersonSheet?) throws -> PersonSigner?
  func make() throws -> PersonSigner
  // The public line accepted for this Mac: set at the first key, and by the person accepting a new one. Throws as
  // load does: a pin that couldn't be read is never written over.
  func pinned() throws -> String?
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

  func load(asking ask: PersonSheet?) throws -> PersonSigner? {
    var q = key.merging([kSecReturnRef as String: true]) { $1 }
    if let ask {
      let c = LAContext()
      c.localizedReason = ask.reason
      q[kSecUseAuthenticationContext as String] = c
      // LAContext.invalidate cancels the sheet: the signature waiting on it fails.
      ask.onCancel { c.invalidate() }
    }
    var out: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &out)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let ref = out, CFGetTypeID(ref) == SecKeyGetTypeID(), let s = signer(ref as! SecKey) else {
      throw PersonKey.Failure(why: Copy.appKeyKeychain(code: "\(status)"))
    }
    return s
  }

  func make() throws -> PersonSigner {
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
      throw PersonKey.Failure(why: Copy.appKeyNoAccess(why: error?.takeRetainedValue().localizedDescription ?? Copy.appKeyNoReason))
    }
    let attrs: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits as String: 256, kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
      kSecUseDataProtectionKeychain as String: true,
      kSecPrivateKeyAttrs as String: [kSecAttrIsPermanent as String: true, kSecAttrApplicationTag as String: Self.tag, kSecAttrAccessControl as String: access, kSecAttrLabel as String: "taskbox-person"] as [String: Any],
    ]
    guard let made = SecKeyCreateRandomKey(attrs as CFDictionary, &error), let s = signer(made) else {
      throw PersonKey.Failure(why: Copy.appKeyNotMade(why: error?.takeRetainedValue().localizedDescription ?? Copy.appKeyNoReason))
    }
    return s
  }

  private func signer(_ k: SecKey) -> PersonSigner? {
    guard let pub = SecKeyCopyPublicKey(k), let x963 = SecKeyCopyExternalRepresentation(pub, nil) as Data? else { return nil }
    return PersonSigner(x963: x963) { message in
      var error: Unmanaged<CFError>?
      guard let der = SecKeyCreateSignature(k, .ecdsaSignatureMessageX962SHA256, message as CFData, &error) as Data? else {
        throw PersonKey.Failure(why: error?.takeRetainedValue().localizedDescription ?? Copy.appKeyNoReason)
      }
      return try P256.Signing.ECDSASignature(derRepresentation: der).rawRepresentation
    }
  }

  func pinned() throws -> String? {
    var out: CFTypeRef?
    let status = SecItemCopyMatching(pinItem.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &out)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let d = out as? Data, let line = String(data: d, encoding: .utf8) else { throw PersonKey.Failure(why: Copy.appKeyKeychain(code: "\(status)")) }
    return line
  }

  func pin(_ line: String) throws {
    SecItemDelete(pinItem as CFDictionary)
    let r = SecItemAdd(pinItem.merging([kSecValueData as String: Data(line.utf8)]) { $1 } as CFDictionary, nil)
    guard r == errSecSuccess else { throw PersonKey.Failure(why: Copy.appKeyPinNotKept(code: "\(r)")) }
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

  func load(asking ask: PersonSheet?) -> PersonSigner? {
    let context = ask.map { a in
      let c = LAContext()
      c.localizedReason = a.reason
      a.onCancel { c.invalidate() }
      return c
    }
    guard let data = try? Data(contentsOf: handle),
      let key = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: context)
    else { return nil }
    return PersonSigner(x963: key.publicKey.x963Representation) { try key.signature(for: $0).rawRepresentation }
  }

  func make() throws -> PersonSigner {
    guard SecureEnclave.isAvailable else { throw PersonKey.Failure(why: Copy.appKeyNoEnclave) }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
      throw PersonKey.Failure(why: Copy.appKeyNoAccess(why: error?.takeRetainedValue().localizedDescription ?? Copy.appKeyNoReason))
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

  func load(asking ask: PersonSheet?) -> PersonSigner? {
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
  // other than the pinned one. The first key is pinned as it is made. A keychain that can't be read now (a locked
  // Mac) throws: nothing is made or pinned, and the agent asks again later.
  @discardableResult static func ensure(_ store: any PersonKeyStore = store) throws -> (line: String, changed: Bool) {
    let key = try store.load(asking: nil) ?? store.make()
    let line = SSHSig.publicLine(x963: key.x963, application: application)
    guard let pin = try store.pinned() else {
      try store.pin(line)
      return (line, false)
    }
    return (line, pin != line)
  }

  // Taskbox --person-key: what the agent reads, "LINE" or "changed LINE", then, while the key from before rc.6
  // is here, a line for its handover.
  static func answer() -> Int32 {
    do {
      let s = try ensure()
      print(s.changed ? ["changed", s.line].joined(separator: " ") : s.line) // the agent's words, not the person's
      if let h = handover() { print(h) }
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

  static var statement: URL { dir.appendingPathComponent("person.handover") }
  static var oldHandle: URL { dir.appendingPathComponent("person.key") }

  // The old key's handover, as the agent reads it: "handover OLD-LINE SIG-BASE64" once signed; "handover-due"
  // while the old key is here to sign with; "handover-lost" when it is gone or can't be read (each paired Mac
  // must then be paired again). Only the release's store has one: the old key was never a stand-in's.
  static func handover() -> String? {
    guard store is DataProtectionStore else { return nil }
    if let s = try? String(contentsOf: statement, encoding: .utf8) { return "handover \(s)" }
    let fm = FileManager.default
    if fm.fileExists(atPath: oldHandle.path) { return EnclaveFileStore(handle: oldHandle).load(asking: nil) == nil ? "handover-lost" : "handover-due" }
    return fm.fileExists(atPath: dir.appendingPathComponent("person.pub").path) ? "handover-lost" : nil
  }

  // The old key signs its handover to the new one: Touch ID or the password, once. Kept beside it until the agent
  // has given it to every paired Mac.
  static func handOver(reason: String) throws {
    guard store is DataProtectionStore, !FileManager.default.fileExists(atPath: statement.path) else { return }
    guard let old = EnclaveFileStore(handle: oldHandle).load(asking: PersonSheet(reason)) else {
      throw Failure(why: Copy.appKeyOldUnreadable)
    }
    let new = try ensure().line
    let oldLine = SSHSig.publicLine(x963: old.x963, application: application)
    let sig: String
    do {
      sig = try SSHSig.armoured(message: Data("taskbox-person handover v1\n\(oldLine)\n\(new)\n".utf8), namespace: namespace, x963: old.x963, application: application, flags: 0x01,
                                counter: UInt32(truncatingIfNeeded: Int(Date().timeIntervalSince1970)), sign: old.sign)
    } catch {
      throw Failure(why: Copy.appKeyNotGiven)
    }
    try write(Data("\(oldLine) \(Data(sig.utf8).base64EncodedString())".utf8), to: statement)
  }

  // Remove's --remove deletes the key only with the person's yes: none is asked when there is no key, or when the
  // menu's Remove, which had the person's yes, deleted it already. Else Touch ID or the password, with this key.
  // The sheet waits for an answer for at most `within` seconds; then it is taken away and the key stays, so Remove
  // never waits on a sheet no one answers. A signature that hasn't ended `grace` seconds after that is left behind.
  enum Forgot: Equatable { case yes, no, unanswered }
  static let askWithin: TimeInterval = 120

  static func forgetAsked(_ store: any PersonKeyStore = store, reason: String, within: TimeInterval = askWithin, grace: TimeInterval = 5) -> Forgot {
    let ask = PersonSheet(reason)
    let answer = Answer()
    // Signing waits on the sheet, so it runs off this thread, which keeps the time.
    DispatchQueue.global().async {
      let yes: Bool
      do {
        if let key = try store.load(asking: ask) { yes = (try? key.sign(Data("taskbox-person remove\n".utf8))) != nil } else { yes = true }
      } catch { yes = false }
      answer.give(yes)
    }
    var yes = answer.wait(within)
    if yes == nil {
      ask.cancel()
      // The sheet is gone: the signature waiting on it ends with an error, or, answered just then, signs.
      yes = answer.wait(grace)
      if yes != true { return .unanswered }
    }
    guard yes == true else { return .no }
    store.forget()
    return .yes
  }

  // The answer from the thread that asks: nil until it comes.
  private final class Answer: @unchecked Sendable {
    private let done = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var value: Bool?
    func give(_ yes: Bool) {
      lock.lock()
      value = yes
      lock.unlock()
      done.signal()
    }
    func wait(_ seconds: TimeInterval) -> Bool? {
      guard done.wait(timeout: .now() + seconds) == .success else { return nil }
      done.signal() // a later wait sees it too
      lock.lock()
      defer { lock.unlock() }
      return value
    }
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
    guard let key = try store.load(asking: PersonSheet(reason)) else { throw Failure(why: Copy.appKeyUnreadable) }
    do {
      return try SSHSig.armoured(message: Data(text.utf8), namespace: namespace, x963: key.x963, application: application, flags: 0x01,
                                 counter: UInt32(truncatingIfNeeded: Int(Date().timeIntervalSince1970)), sign: key.sign)
    } catch {
      throw Failure(why: Copy.appKeyNotGiven)
    }
  }
}
