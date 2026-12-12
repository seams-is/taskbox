// Taskbox's own memory and uptime, told to the background process every 60 s while the app is open (the app-said
// op), so taskbox about shows them and warns past 1 GB (check taskbox-memory). Memory is phys_footprint, what
// Activity Monitor's Memory column shows, read from task_info(TASK_VM_INFO) on this process only.
import Foundation

@MainActor
enum AppFigures {
  static let every: TimeInterval = 60
  private static var timer: Timer?
  private static let opened = Date()

  static func start() {
    guard timer == nil else { return }
    _ = opened // its uptime counts from here
    tell()
    timer = Timer.scheduledTimer(withTimeInterval: every, repeats: true) { _ in MainActor.assumeIsolated { tell() } }
  }

  // This process's phys_footprint in bytes, or nil if the kernel doesn't answer.
  nonisolated static func footprint() -> UInt64? {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let r = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
    }
    return r == KERN_SUCCESS ? info.phys_footprint : nil
  }

  static func said() -> [String: Any]? {
    let since = opened
    guard let f = footprint() else { return nil }
    return ["op": "app-said", "footprint": f, "uptime": Date().timeIntervalSince(since), "pid": Int(getpid())]
  }

  private static func tell() {
    guard let s = said() else { return }
    Task { @MainActor in _ = await Agent.ask(s) }
  }
}
