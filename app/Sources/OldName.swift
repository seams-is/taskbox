// TEMPORARY, the rename release only (src/shell/old-name.ts): what the app carries from its old name, taskbox, at
// its first start as Workshop. Delete this file, its call in App.swift and OLDGROUP in Workshop.entitlements in the
// release after: every Mac passes through the rename release first.
//   - Install updates automatically: the person's choice, read once from taskbox's defaults.
//   - The old person key and its pin, in taskbox's keychain access group: deleted. Workshop makes a new key in its
//     own group (one Touch ID or password). Without the old group in the entitlements (the profile didn't allow
//     it) the delete fails harmlessly and the items stay, unused.
// Old preferences, caches and privacy permissions are deleted by workshop tidy, after this has read them.
import Foundation
import Security

enum OldName {
  static let bundle = "is.seams.taskbox"
  static let carriedKey = "CarriedFromTaskbox"

  static func carry() {
    // Only the installed release: never a dev build, a test binary or a bundle-less build.
    guard !Identity.dev, Bundle.main.bundleIdentifier == "is.seams.workshop" else { return }
    let mine = UserDefaults.standard
    guard !mine.bool(forKey: carriedKey) else { return }
    if let old = UserDefaults(suiteName: bundle), let auto = old.object(forKey: "SUAutomaticallyUpdate") as? Bool {
      mine.set(auto, forKey: "SUAutomaticallyUpdate")
    }
    if let team = Placement.ownTeam(), !team.isEmpty { deleteOldPersonKey(group: "\(team).\(bundle)") }
    mine.set(true, forKey: carriedKey)
  }

  static func deleteOldPersonKey(group: String) {
    let key: [String: Any] = [
      kSecClass as String: kSecClassKey, kSecAttrApplicationTag as String: Data("\(bundle).person".utf8), kSecAttrAccessGroup as String: group,
      kSecUseDataProtectionKeychain as String: true,
    ]
    let pin: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "taskbox-person-pin", kSecAttrAccount as String: "pin", kSecAttrAccessGroup as String: group,
      kSecUseDataProtectionKeychain as String: true,
    ]
    _ = SecItemDelete(key as CFDictionary)
    _ = SecItemDelete(pin as CFDictionary)
  }
}
