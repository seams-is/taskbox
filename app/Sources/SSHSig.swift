// The person key's public line and signatures in OpenSSH's security-key format (PROTOCOL.sshsig and
// PROTOCOL.u2f), so the agent checks them as it checks any sk-ecdsa key (src/shell/sshsig.ts). Pure: the
// signing itself is handed in, so a test can use a software key.
import CryptoKit
import Foundation

enum SSHSig {
  static let type = "sk-ecdsa-sha2-nistp256@openssh.com"

  static func string(_ d: Data) -> Data {
    var n = UInt32(d.count).bigEndian
    return Data(bytes: &n, count: 4) + d
  }

  static func string(_ s: String) -> Data { string(Data(s.utf8)) }

  static func mpint(_ d: Data) -> Data {
    var b = Array(d.drop(while: { $0 == 0 }))
    if let f = b.first, f & 0x80 != 0 { b.insert(0, at: 0) }
    return string(Data(b))
  }

  // x963: the 65-byte uncompressed point. application: the "ssh:..." string the key is bound to.
  static func keyBlob(x963: Data, application: String) -> Data {
    string(type) + string("nistp256") + string(x963) + string(application)
  }

  static func publicLine(x963: Data, application: String) -> String {
    "\(type) \(keyBlob(x963: x963, application: application).base64EncodedString())"
  }

  // An armoured SSH signature of message under namespace. sign gets the bytes a security key signs and returns
  // the raw 64-byte r||s of an ECDSA P-256 signature over their SHA-256. flags 0x01: the user was present.
  static func armoured(message: Data, namespace: String, x963: Data, application: String, flags: UInt8, counter: UInt32, sign: (Data) throws -> Data) rethrows -> String {
    let signed = Data("SSHSIG".utf8) + string(namespace) + string(Data()) + string("sha512") + string(Data(SHA512.hash(data: message)))
    var c = counter.bigEndian
    let ctr = Data(bytes: &c, count: 4)
    let raw = try sign(Data(SHA256.hash(data: Data(application.utf8))) + Data([flags]) + ctr + Data(SHA256.hash(data: signed)))
    let ecdsa = mpint(raw.prefix(32)) + mpint(raw.suffix(32))
    let sig = string(type) + string(ecdsa) + Data([flags]) + ctr
    var v = UInt32(1).bigEndian
    let outer = Data("SSHSIG".utf8) + Data(bytes: &v, count: 4) + string(keyBlob(x963: x963, application: application)) + string(namespace) + string(Data()) + string("sha512") + string(sig)
    let b64 = Array(outer.base64EncodedString())
    var lines = ""
    for i in stride(from: 0, to: b64.count, by: 70) { lines += String(b64[i..<min(i + 70, b64.count)]) + "\n" }
    return "-----BEGIN SSH SIGNATURE-----\n\(lines)-----END SSH SIGNATURE-----\n"
  }
}
