// Text from a job or another Mac, made safe to show, by the CLI's rules (src/shell/plain.ts): colour codes
// dropped, and every other control character, bidi override and zero-width character written out as \uXXXX, so
// none can reorder or hide what a view shows. Every answer from the agent comes through it (Agent.exchange).
import Foundation

enum Plain {
  static func text(_ s: String) -> String {
    let bare = s.replacingOccurrences(of: "\u{1b}\\[[0-9;:]*m", with: "", options: .regularExpression)
    var out = String.UnicodeScalarView()
    for u in bare.unicodeScalars {
      if unsafe(u.value) { out.append(contentsOf: String(format: "\\u%04x", u.value).unicodeScalars) } else { out.append(u) }
    }
    return String(out)
  }

  private static func unsafe(_ v: UInt32) -> Bool {
    switch v {
    case 0x09, 0x0a: false
    case 0x00...0x1f, 0x7f...0x9f, 0x061c, 0x200b...0x200f, 0x2028...0x202e, 0x2060...0x2069, 0xfeff: true
    default: false
    }
  }

  // An answer line, every string in it (keys too) made plain. A line that isn't JSON stays as it is: it can't be
  // read anyway.
  static func line(_ d: Data) -> Data {
    guard let o = try? JSONSerialization.jsonObject(with: d, options: [.fragmentsAllowed]),
      let out = try? JSONSerialization.data(withJSONObject: walk(o), options: [.fragmentsAllowed])
    else { return d }
    return out
  }

  private static func walk(_ o: Any) -> Any {
    switch o {
    case let s as String: text(s)
    case let a as [Any]: a.map(walk)
    case let m as [String: Any]: Dictionary(m.map { (text($0.key), walk($0.value)) }, uniquingKeysWith: { a, _ in a })
    default: o
    }
  }
}
