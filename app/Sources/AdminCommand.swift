// The one shell command an admin-waiting notice holds (src/engine/view.ts adminOld: "sudo installer -pkg … -target /"),
// found in its text so a Copy button can put it on the clipboard. nil when the text has none.
import Foundation

enum AdminCommand {
  static func find(in text: String) -> String? {
    guard let r = text.range(of: #"sudo installer -pkg .*? -target /"#, options: .regularExpression) else { return nil }
    return String(text[r])
  }
}
