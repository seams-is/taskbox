// The background process's local socket, as the CLI uses it (src/shell/socket.ts): one JSON line in, JSON
// lines out, same user only. The app keeps no state of its own: it shows the last answer and sends events.
import Foundation

enum Agent {
  // TASKBOX_SOCKET points the app at a background process on temp folders (app/dev.ts) and stops it
  // registering the real one. Only a dev build, or a test harness with no bundle, reads it: the app as it ships
  // always talks to this account's own background process, so nothing can stand in for it and collect a yes.
  static let override = Identity.dev || Bundle.main.bundleIdentifier == nil ? ProcessInfo.processInfo.environment["TASKBOX_SOCKET"].flatMap { $0.isEmpty ? nil : $0 } : nil
  static let socketPath = override ?? FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/\(Identity.name)/agent.sock").path
  static let logPath = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/\(Identity.name)/agent.log").path

  struct Failure: Error { let why: String }

  static func connect(timeout: Int = 0) throws -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw Failure(why: String(cString: strerror(errno))) }
    var on: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    if timeout > 0 {
      var tv = timeval(tv_sec: timeout, tv_usec: 0)
      setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let path = Array(socketPath.utf8)
    guard path.count < MemoryLayout.size(ofValue: addr.sun_path) else {
      close(fd)
      throw Failure(why: Copy.appAgentPathTooLong(path: socketPath))
    }
    withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: path) }
    let size = socklen_t(MemoryLayout<sockaddr_un>.size)
    let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, size) } }
    guard r == 0 else {
      // Nothing at the socket, or nothing listening on it: the background process isn't running (it may be
      // restarting), which the person can act on; macOS's own words for it ("No such file or directory") aren't.
      let why = errno == ENOENT || errno == ECONNREFUSED ? Copy.appFeedNotRunning : String(cString: strerror(errno))
      close(fd)
      throw Failure(why: why)
    }
    return fd
  }

  // Sends one request; hands each answer line, made plain (Plain.swift), to `line` until it returns false or the
  // agent closes. Each line is read in an autorelease pool of its own: Foundation's JSON and regex leave objects in
  // the thread's pool, and the app's watch (Feed.follow) runs on a thread that never ends, whose pool never drains.
  // cut: given the socket once it is connected, and told before it is closed, so another thread can cut it, only while it is open.
  static func exchange(_ request: Data, timeout: Int = 0, cut: Cut? = nil, line: (Data) -> Bool) throws {
    let fd = try connect(timeout: timeout)
    defer { cut?.closed(); close(fd) }
    cut?.opened(fd)
    var out = request
    out.append(0x0A)
    try out.withUnsafeBytes { raw in
      var sent = 0
      while sent < raw.count {
        let n = write(fd, raw.baseAddress! + sent, raw.count - sent)
        if n <= 0 { throw Failure(why: String(cString: strerror(errno))) }
        sent += n
      }
    }
    var buf = Data()
    var chunk = [UInt8](repeating: 0, count: 65536)
    while true {
      let n = read(fd, &chunk, chunk.count)
      if n == 0 { return }
      if n < 0 { throw Failure(why: errno == EAGAIN ? Copy.appAgentTimeout : String(cString: strerror(errno))) }
      buf.append(chunk, count: n)
      while let nl = buf.firstIndex(of: 0x0A) {
        let one = buf[buf.startIndex..<nl]
        buf.removeSubrange(buf.startIndex...nl)
        if !autoreleasepool(invoking: { line(Plain.line(Data(one))) }) { return }
      }
    }
  }

  // The socket of one ask, which its task's cancelling cuts: the background process sees the close and stops what
  // it was doing for it (the Local Network wait of Add a Mac, src/shell/lan.ts dialTo). shutdown, not close:
  // exchange closes the descriptor, once, when it ends.
  final class Cut: @unchecked Sendable {
    private let lock = NSLock()
    private var fd: Int32?
    private var cut = false
    func opened(_ fd: Int32) {
      lock.lock(); defer { lock.unlock() }
      self.fd = fd
      if cut { shutdown(fd, SHUT_RDWR) }
    }
    func now() {
      lock.lock(); defer { lock.unlock() }
      cut = true
      if let fd { shutdown(fd, SHUT_RDWR) }
    }
    // exchange is about to close the descriptor: nothing may cut it after (cut() while it's closed does nothing).
    func closed() {
      lock.lock(); defer { lock.unlock() }
      fd = nil
    }
  }

  // One request and its first answer. Never throws: a failure comes back as { ok: false, why }. Cancelling the
  // calling task closes the socket, so the background process stops working for it.
  @MainActor static func ask(_ request: [String: Any]) async -> Reply {
    guard let data = try? JSONSerialization.data(withJSONObject: request) else { return Reply(why: Copy.appAgentCantWrite) }
    let cut = Cut()
    return await withTaskCancellationHandler { await Task.detached {
      var got: Reply?
      do {
        // Setup's checks can take a while; nothing else comes near this.
        try exchange(data, timeout: 120, cut: cut) { l in
          got = (try? JSONDecoder().decode(Reply.self, from: l)) ?? Reply(why: Copy.appAgentCantRead)
          return false
        }
      } catch let e as Failure {
        var r = Reply(why: Copy.appAgentNotAnswering(why: e.why, path: logPath))
        r.unreachable = true
        return r
      } catch {
        return Reply(why: error.localizedDescription)
      }
      return got ?? Reply(why: Copy.socketCutOff)
    }.value } onCancel: { cut.now() }
  }

  // An event for the engine, here or on the Mac named.
  @MainActor static func send(_ event: [String: Any], on mac: String? = nil) async -> Reply {
    var req: [String: Any] = ["op": "command", "event": event]
    if let mac { req["on"] = mac }
    return await ask(req)
  }
}
