// taskbox-host: the one way host jobs reach the Mac's host-work account, `<mac>-host`, which taskbox makes and
// which holds nothing. Two roles in one small binary, chosen by who runs it:
//
// - As root, it is the daemon Taskbox.app registers with SMAppService (Contents/Library/LaunchDaemons). launchd
//   starts it on the first connection to its socket; it hands each connection to a fresh copy of itself, run from
//   root's own copy of this binary (ownCopy), with the connection as stdin, and exits after a minute with none. It reads no environment, and no arguments but the
//   one its own root copies pass (--as, see spawn and drop). It answers only the account recorded in the root-owned
//   binding.json the pkg writes, makes the host-work account if it is missing, and runs one command as that
//   account, with the caller's own stdin, stdout and stderr handed over the socket: root never reads job data.
// - As anyone else, it is the client the engine runs: `taskbox-host status` or `taskbox-host run ARGV...`. It
//   connects, passes its own stdio, forwards TERM, INT and HUP to the job's process group, and exits as the job
//   did. If the client goes, the job's group is killed.
//
// Keep this file small: it is the only code of taskbox's that runs as root.
import Darwin
import Foundation
import Security
import SystemConfiguration

#if TASKBOX_DEV
let label = "is.seams.taskbox.dev.host"
#else
let label = "is.seams.taskbox.host"
#endif
let socketPath = "/var/run/\(label).sock"
let rootFolder = "/Library/Application Support/Taskbox"
let bindingFile = "\(rootFolder)/binding.json"
let ownFolder = "\(rootFolder)/\(label)" // root's alone: the account record and the lock
// Set by app/build.sh from the app's CFBundleVersion (X.Y.Z.N), so an older signed copy can't be swapped in.
let version = helperVersion
let maxFrame = 256 * 1024
let maxArgs = 1024

// Frames: a 4-byte big-endian length, then that many bytes. Text fields are NUL-separated.
func writeFrame(_ fd: Int32, _ parts: [String]) {
  let body = Array(parts.joined(separator: "\0").utf8)
  var n = UInt32(body.count).bigEndian
  var out = [UInt8](repeating: 0, count: 4)
  withUnsafeBytes(of: &n) { out.replaceSubrange(0..<4, with: $0) }
  out += body
  var sent = 0
  while sent < out.count {
    let w = out.withUnsafeBytes { write(fd, $0.baseAddress! + sent, out.count - sent) }
    if w <= 0 { if errno == EINTR { continue }; return }
    sent += w
  }
}

func readFull(_ fd: Int32, _ count: Int) -> [UInt8]? {
  var buf = [UInt8](repeating: 0, count: count)
  var got = 0
  while got < count {
    let r = buf.withUnsafeMutableBytes { read(fd, $0.baseAddress! + got, count - got) }
    if r < 0 && errno == EINTR { continue }
    if r <= 0 { return nil }
    got += r
  }
  return buf
}

func readFrame(_ fd: Int32) -> [String]? {
  guard let head = readFull(fd, 4) else { return nil }
  let n = Int(head.withUnsafeBytes { UInt32(bigEndian: $0.loadUnaligned(as: UInt32.self)) })
  guard n <= maxFrame, let body = n == 0 ? [] : readFull(fd, n) else { return nil }
  return body.split(separator: 0, omittingEmptySubsequences: false).map { String(decoding: $0, as: UTF8.self) }
}

let signals: [String: Int32] = ["TERM": SIGTERM, "INT": SIGINT, "HUP": SIGHUP]

// Swift hides fork; the daemon calls it once, and the child only makes system calls before exec.
@_silgen_name("fork") func forkProcess() -> pid_t

// MARK: - The daemon, as root

// A path of root's that no one else may change, with no symlink: anything else could be another account's word.
func rootsOnly(_ path: String) -> Bool {
  var s = stat()
  return lstat(path, &s) == 0 && s.st_mode & S_IFMT != S_IFLNK && s.st_uid == 0 && s.st_mode & 0o022 == 0
}

// The UID in binding.json, believed only from a root-owned file in a root-owned folder (src/shell/setup/binding.ts).
func boundUID() -> uid_t? {
  guard rootsOnly(rootFolder), rootsOnly(bindingFile), let data = FileManager.default.contents(atPath: bindingFile),
    let v = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let uid = v["uid"] as? Int, uid > 0
  else { return nil }
  return uid_t(uid)
}

struct Account { var uid: uid_t; var gid: gid_t; var name: String; var home: String; var guid: String }
struct Refusal: Error { let code: String; let detail: String }

@_silgen_name("mbr_uid_to_uuid") func uuidOfUID(_ uid: uid_t, _ uu: UnsafeMutablePointer<UInt8>) -> Int32
func guidOf(_ uid: uid_t) -> String? {
  var u = [UInt8](repeating: 0, count: 16)
  guard uuidOfUID(uid, &u) == 0 else { return nil }
  return UUID(uuid: (u[0], u[1], u[2], u[3], u[4], u[5], u[6], u[7], u[8], u[9], u[10], u[11], u[12], u[13], u[14], u[15])).uuidString
}

func run(_ argv: [String]) -> Bool {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: argv[0])
  p.arguments = Array(argv.dropFirst())
  p.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
  p.standardInput = FileHandle.nullDevice
  p.standardOutput = FileHandle.nullDevice
  p.standardError = FileHandle.nullDevice
  guard (try? p.run()) != nil else { return false }
  p.waitUntilExit()
  return p.terminationStatus == 0
}

// The record: {"uid":N,"guid":"...","version":"X.Y.Z.N"}. Missing or unreadable reads as none.
struct Record: Codable { var uid: UInt32?; var guid: String?; var version: String? }
let recordFile = "\(ownFolder)/account.json"

func readRecord() -> Record {
  guard rootsOnly(recordFile), let d = FileManager.default.contents(atPath: recordFile) else { return Record() }
  return (try? JSONDecoder().decode(Record.self, from: d)) ?? Record()
}

func writeRecord(_ r: Record) {
  guard let d = try? JSONEncoder().encode(r) else { return }
  let tmp = "\(recordFile).new"
  unlink(tmp)
  let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644)
  guard fd >= 0 else { return }
  _ = d.withUnsafeBytes { write(fd, $0.baseAddress!, d.count) }
  close(fd)
  rename(tmp, recordFile)
}

func versionParts(_ v: String) -> [Int] { v.split(separator: ".").map { Int($0) ?? 0 } }
func older(_ a: String, than b: String) -> Bool {
  let x = versionParts(a), y = versionParts(b)
  for i in 0..<max(x.count, y.count) where (i < x.count ? x[i] : 0) != (i < y.count ? y[i] : 0) {
    return (i < x.count ? x[i] : 0) < (i < y.count ? y[i] : 0)
  }
  return false
}

// <LocalHostName>-host, lower case, letters, digits and hyphens only.
func accountName() -> String {
  let host = (SCDynamicStoreCopyLocalHostName(nil) as String?) ?? ""
  var base = String(host.lowercased().unicodeScalars.filter { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }.map(Character.init))
  while base.hasPrefix("-") { base.removeFirst() }
  if base.isEmpty { base = "taskbox" }
  return String(base.prefix(26)) + "-host"
}

// The account's own home: a real folder (no symlink), its own, that no one else may open. Made if missing.
func ensureHome(_ a: Account) throws {
  var s = stat()
  if lstat(a.home, &s) != 0 {
    guard errno == ENOENT, mkdir(a.home, 0o700) == 0 else { throw Refusal(code: "home", detail: a.home) }
    guard lstat(a.home, &s) == 0 else { throw Refusal(code: "home", detail: a.home) }
    // Made just now by root: given to the account by descriptor, so a swap of the path reaches nothing.
    let fd = open(a.home, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    guard fd >= 0, fchown(fd, a.uid, a.gid) == 0, fchmod(fd, 0o700) == 0 else { if fd >= 0 { close(fd) }; throw Refusal(code: "home", detail: a.home) }
    close(fd)
    guard lstat(a.home, &s) == 0 else { throw Refusal(code: "home", detail: a.home) }
  }
  guard s.st_mode & S_IFMT == S_IFDIR, s.st_uid == a.uid, s.st_mode & 0o077 == 0 else { throw Refusal(code: "home", detail: a.home) }
}

func lookup(_ uid: uid_t) -> Account? {
  guard let pw = getpwuid(uid), let guid = guidOf(uid) else { return nil }
  return Account(uid: uid, gid: pw.pointee.pw_gid, name: String(cString: pw.pointee.pw_name), home: String(cString: pw.pointee.pw_dir), guid: guid)
}

func freeID(_ taken: (UInt32) -> Bool) -> UInt32? { (400...499).first { !taken(UInt32($0)) }.map(UInt32.init) }

// The recorded account, matched by UID and GeneratedUID, so a rename keeps it; made again if it is gone.
func ensureAccount() throws -> Account {
  var rec = readRecord()
  if let uid = rec.uid, let a = lookup(uid), a.guid == rec.guid {
    try ensureHome(a)
    return a
  }
  let name = accountName()
  guard getpwnam(name) == nil, getgrnam(name) == nil else { throw Refusal(code: "name-taken", detail: name) }
  guard let uid = freeID({ getpwuid($0) != nil }), let gid = freeID({ getgrgid($0) != nil }) else { throw Refusal(code: "no-id", detail: "400-499") }
  let d = "/usr/bin/dscl"
  let steps: [[String]] = [
    [d, ".", "-create", "/Groups/\(name)"], [d, ".", "-create", "/Groups/\(name)", "PrimaryGroupID", "\(gid)"],
    [d, ".", "-create", "/Groups/\(name)", "RealName", "Taskbox host work"], [d, ".", "-create", "/Groups/\(name)", "Password", "*"],
    [d, ".", "-create", "/Users/\(name)"], [d, ".", "-create", "/Users/\(name)", "UniqueID", "\(uid)"],
    [d, ".", "-create", "/Users/\(name)", "PrimaryGroupID", "\(gid)"], [d, ".", "-create", "/Users/\(name)", "UserShell", "/bin/zsh"],
    [d, ".", "-create", "/Users/\(name)", "NFSHomeDirectory", "/Users/\(name)"], [d, ".", "-create", "/Users/\(name)", "RealName", "Taskbox host work"],
    [d, ".", "-create", "/Users/\(name)", "IsHidden", "1"], [d, ".", "-create", "/Users/\(name)", "Password", "*"],
  ]
  for s in steps where !run(s) { throw Refusal(code: "dscl", detail: s.dropFirst(2).joined(separator: " ")) }
  // The directory service's cache can lag a new record by a moment.
  var made: Account?
  for _ in 0..<50 {
    if let a = lookup(uid), a.name == name { made = a; break }
    usleep(100_000)
  }
  guard let a = made else { throw Refusal(code: "dscl", detail: name) }
  rec.uid = a.uid
  rec.guid = a.guid
  writeRecord(rec)
  try ensureHome(a)
  return a
}

// One command as the account, in its home, with the caller's stdio, in two steps:
// - spawn, here: a child in its own session, holding only the caller's three descriptors, execs launchctl asuser
//   into the account's own launchd domain. Started from this daemon, host work would share the system's, where it
//   can reach the apps of the person at the screen, and macOS asks that person about it (an AppleEvents prompt).
//   In the account's own domain the person's apps aren't there to reach.
// - drop, in the copy of this binary launchctl runs there (root's own copy, as serve runs from it), still root: setgroups, setgid, setuid, each checked so
//   root can't come back, then the command. The exec disclaims responsibility, so macOS never counts host work as
//   Taskbox.app's own.
func spawn(_ a: Account, _ argv: [String], _ fds: [Int32]) -> pid_t {
  var me = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
  guard proc_pidpath(getpid(), &me, UInt32(me.count)) > 0 else { return -1 }
  let path = String(decoding: me.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
  let words: [String] = ["/bin/launchctl", "asuser", String(a.uid), path, "--as"] + argv
  var cArgv: [UnsafeMutablePointer<CChar>?] = words.map { strdup($0) }
  cArgv.append(nil)
  let cEnv: [UnsafeMutablePointer<CChar>?] = [strdup("PATH=/usr/bin:/bin:/usr/sbin:/sbin"), nil]
  let fail = strdup("taskbox-host: the command couldn't start\n")
  let maxFD = getdtablesize()
  let pid = forkProcess()
  if pid != 0 { return pid }
  // The child: only system calls from here to exec.
  setsid()
  for (i, fd) in fds.enumerated() { dup2(fd, Int32(i)) }
  var fd: Int32 = 3
  while fd < maxFD { close(fd); fd += 1 }
  execve(cArgv[0], cArgv, cEnv)
  write(2, fail, strlen(fail!))
  _exit(127)
}

@_silgen_name("responsibility_spawnattrs_setdisclaim")
func disclaimResponsibility(_ attr: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32
// Root, run by launchctl asuser from spawn: become the recorded account, read from root's own record, never from
// the arguments, and exec the command.
func drop(_ argv: [String]) -> Never {
  let fail = { (code: Int32) -> Never in
    FileHandle.standardError.write("taskbox-host: the command couldn't start\n".data(using: .utf8)!)
    exit(code)
  }
  let rec = readRecord()
  guard !argv.isEmpty, argv[0].hasPrefix("/"), let uid = rec.uid, let a = lookup(uid), a.guid == rec.guid, (400...499).contains(a.uid) else { fail(126) }
  let env = ["HOME=\(a.home)", "USER=\(a.name)", "LOGNAME=\(a.name)", "SHELL=/bin/zsh", "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8", "TMPDIR=\(a.home)/"]
  let cArgv = argv.map { strdup($0) } + [nil]
  let cEnv = env.map { strdup($0) } + [nil]
  var groups = [a.gid]
  var attr: posix_spawnattr_t?
  guard posix_spawnattr_init(&attr) == 0, posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETEXEC)) == 0, disclaimResponsibility(&attr, 1) == 0,
    setgroups(1, &groups) == 0, setgid(a.gid) == 0, setuid(a.uid) == 0, setuid(0) != 0, getuid() == a.uid, geteuid() == a.uid, getegid() == a.gid,
    chdir(a.home) == 0
  else { fail(126) }
  umask(0o077)
  // With POSIX_SPAWN_SETEXEC this is exec: it returns only if the command couldn't start.
  var same: pid_t = 0
  posix_spawn(&same, cArgv[0], nil, &attr, cArgv, cEnv)
  fail(127)
}

// Three descriptors, the caller's stdin, stdout and stderr, sent with one byte (SCM_RIGHTS).
func receiveFDs(_ sock: Int32) -> [Int32]? {
  var byte: UInt8 = 0
  let space = MemoryLayout<cmsghdr>.size + 3 * MemoryLayout<Int32>.size + 16
  let control = UnsafeMutableRawPointer.allocate(byteCount: space, alignment: 8)
  defer { control.deallocate() }
  return withUnsafeMutablePointer(to: &byte) { b -> [Int32]? in
    var iov = iovec(iov_base: b, iov_len: 1)
    return withUnsafeMutablePointer(to: &iov) { iovp -> [Int32]? in
      var msg = msghdr(msg_name: nil, msg_namelen: 0, msg_iov: iovp, msg_iovlen: 1, msg_control: control, msg_controllen: socklen_t(space), msg_flags: 0)
      guard recvmsg(sock, &msg, 0) == 1, msg.msg_flags & MSG_CTRUNC == 0 else { return nil }
      let c = control.assumingMemoryBound(to: cmsghdr.self).pointee
      let count = (Int(c.cmsg_len) - MemoryLayout<cmsghdr>.size) / MemoryLayout<Int32>.size
      guard c.cmsg_level == SOL_SOCKET, c.cmsg_type == SCM_RIGHTS, count == 3 else { return nil }
      let p = (control + MemoryLayout<cmsghdr>.size).assumingMemoryBound(to: Int32.self)
      return (0..<3).map { p[$0] }
    }
  }
}

// Root's own copy of this binary, which every copy below runs from: the app is its person's, so anything running as
// them could put another file where this one was, and launchd's spawn constraint (app/build.sh) checks only the
// listener launchd starts. The copy is believed only if its code directory hash is the one the kernel holds for
// this process, and its signature holds.
let ownCopy = "\(ownFolder)/taskbox-host"
@_silgen_name("csops") func csops(_ pid: pid_t, _ ops: UInt32, _ addr: UnsafeMutableRawPointer?, _ size: Int) -> Int32
let csOpsCDHash: UInt32 = 5 // CS_OPS_CDHASH, xnu bsd/sys/codesign.h
func cdhash(of path: String) -> Data? {
  var code: SecStaticCode?
  var info: CFDictionary?
  guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code) == errSecSuccess, let code,
    SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), nil) == errSecSuccess,
    SecCodeCopySigningInformation(code, [], &info) == errSecSuccess
  else { return nil }
  return (info as? [String: Any])?[kSecCodeInfoUnique as String] as? Data
}
func makeOwnCopy(from me: String) -> Bool {
  var running = [UInt8](repeating: 0, count: 20)
  var s = stat()
  if lstat(ownFolder, &s) != 0 { mkdir(ownFolder, 0o755) }
  guard csops(getpid(), csOpsCDHash, &running, running.count) == 0, rootsOnly(ownFolder), let data = FileManager.default.contents(atPath: me) else { return false }
  let tmp = "\(ownCopy).new"
  unlink(tmp)
  let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o755)
  guard fd >= 0 else { return false }
  let wrote = data.withUnsafeBytes { write(fd, $0.baseAddress!, data.count) }
  close(fd)
  guard wrote == data.count, cdhash(of: tmp) == Data(running), rename(tmp, ownCopy) == 0 else {
    unlink(tmp)
    return false
  }
  return true
}

// The listener, as launchd starts it: each connection is served by a fresh copy of this binary (root's own copy)
// with the connection as its stdin and nothing else open, so nothing carries from one caller to the next.
@_silgen_name("launch_activate_socket")
func activateSocket(_ name: UnsafePointer<CChar>, _ fds: UnsafeMutablePointer<UnsafeMutablePointer<Int32>?>, _ count: UnsafeMutablePointer<Int>) -> Int32
func listen() -> Never {
  var fds: UnsafeMutablePointer<Int32>?
  var count = 0
  guard activateSocket("Listener", &fds, &count) == 0, count >= 1, let fds else { exit(1) }
  let listener = fds[0]
  var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
  guard proc_pidpath(getpid(), &path, UInt32(path.count)) > 0,
    makeOwnCopy(from: String(decoding: path.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
  else { exit(1) }
  let me = ownCopy
  let argv: [UnsafeMutablePointer<CChar>?] = [strdup(me), nil]
  let envp: [UnsafeMutablePointer<CChar>?] = [nil]
  let kq = kqueue()
  var add = kevent(ident: UInt(listener), filter: Int16(EVFILT_READ), flags: UInt16(EV_ADD), fflags: 0, data: 0, udata: nil)
  kevent(kq, &add, 1, nil, 0, nil)
  var serving = 0
  while true {
    var ev = kevent()
    var idle = timespec(tv_sec: 60, tv_nsec: 0)
    let got = serving == 0 ? kevent(kq, nil, 0, &ev, 1, &idle) : kevent(kq, nil, 0, &ev, 1, nil)
    if got == 0 { exit(0) }
    guard got == 1 else { continue }
    if ev.filter == Int16(EVFILT_PROC) {
      var status: Int32 = 0
      waitpid(pid_t(ev.ident), &status, 0)
      serving -= 1
      continue
    }
    let c = accept(listener, nil, nil)
    guard c >= 0 else { continue }
    var actions: posix_spawn_file_actions_t?
    var attr: posix_spawnattr_t?
    posix_spawn_file_actions_init(&actions)
    posix_spawn_file_actions_adddup2(&actions, c, 0)
    posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
    posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
    posix_spawnattr_init(&attr)
    posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT))
    var pid: pid_t = 0
    let r = posix_spawn(&pid, me, &actions, &attr, argv, envp)
    posix_spawn_file_actions_destroy(&actions)
    posix_spawnattr_destroy(&attr)
    close(c)
    guard r == 0 else { continue }
    var watch = kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD | EV_ONESHOT), fflags: UInt32(NOTE_EXIT), data: 0, udata: nil)
    if kevent(kq, &watch, 1, nil, 0, nil) == 0 {
      serving += 1
    } else {
      var status: Int32 = 0
      waitpid(pid, &status, 0)
    }
  }
}

// One connection, on stdin.
func serve() -> Never {
  let sock: Int32 = 0
  signal(SIGPIPE, SIG_IGN)
  // Nothing of ours goes to stdout or stderr but frames on the socket: stderr goes nowhere, whatever a plist says.
  let null = open("/dev/null", O_RDWR)
  if null >= 0 { dup2(null, 2); close(null) }
  func refuse(_ code: String, _ detail: String = "") -> Never {
    writeFrame(sock, ["error", code, detail])
    exit(1)
  }
  var peer: uid_t = 0, peerGroup: gid_t = 0
  guard getpeereid(sock, &peer, &peerGroup) == 0 else { refuse("peer") }
  guard let bound = boundUID() else { refuse("no-binding") }
  guard peer == bound else { refuse("not-bound") }
  guard let request = readFrame(sock), let op = request.first else { refuse("request") }

  // The account and the record are changed one connection at a time.
  guard rootsOnly(rootFolder) else { refuse("folder", rootFolder) }
  var s = stat()
  if lstat(ownFolder, &s) != 0 { mkdir(ownFolder, 0o755) }
  guard rootsOnly(ownFolder) else { refuse("folder", ownFolder) }
  let lock = open("\(ownFolder)/lock", O_RDWR | O_CREAT | O_NOFOLLOW, 0o600)
  guard lock >= 0, flock(lock, LOCK_EX) == 0 else { refuse("folder", ownFolder) }
  var rec = readRecord()
  if let seen = rec.version, older(version, than: seen) { refuse("old", seen) }
  if rec.version != version { rec.version = version; writeRecord(rec) }
  let account: Account
  do { account = try ensureAccount() } catch let r as Refusal { refuse(r.code, r.detail) } catch { refuse("account") }
  close(lock)

  switch op {
  case "status":
    writeFrame(sock, ["ok", account.name, "\(account.uid)", account.home, version])
    exit(0)
  case "run":
    let argv = Array(request.dropFirst())
    guard !argv.isEmpty, argv.count <= maxArgs, argv[0].hasPrefix("/"), !argv.contains(where: { $0.utf8.contains(0) }) else { refuse("request") }
    guard let fds = receiveFDs(sock) else { refuse("request") }
    let pid = spawn(account, argv, fds)
    for fd in fds { close(fd) }
    guard pid > 0 else { refuse("fork") }
    writeFrame(sock, ["pid", "\(pid)"])
    // Wait for the job to end, or a signal from the caller, or the caller to go (then the group is killed).
    let kq = kqueue()
    var changes = [
      kevent(ident: UInt(sock), filter: Int16(EVFILT_READ), flags: UInt16(EV_ADD), fflags: 0, data: 0, udata: nil),
      kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD), fflags: UInt32(NOTE_EXIT), data: 0, udata: nil),
    ]
    kevent(kq, &changes, 2, nil, 0, nil)
    var callerGone = false
    while true {
      var ev = kevent()
      guard kevent(kq, nil, 0, &ev, 1, nil) == 1 else { continue }
      if ev.filter == Int16(EVFILT_PROC) { break }
      if callerGone { continue }
      if let f = readFrame(sock), f.count == 2, f[0] == "signal", let n = signals[f[1]] {
        kill(-pid, n)
      } else {
        callerGone = true
        kill(-pid, SIGKILL)
        var off = kevent(ident: UInt(sock), filter: Int16(EVFILT_READ), flags: UInt16(EV_DELETE), fflags: 0, data: 0, udata: nil)
        kevent(kq, &off, 1, nil, 0, nil)
      }
    }
    // The leader is a zombie until reaped, so its group can't be reused: what it left behind goes first.
    kill(-pid, SIGKILL)
    var status: Int32 = 0
    while waitpid(pid, &status, 0) < 0 && errno == EINTR {}
    let sig = status & 0x7f
    writeFrame(sock, sig == 0 ? ["exit", "\((status >> 8) & 0xff)"] : ["signal", "\(sig)"])
    exit(0)
  default:
    refuse("request")
  }
}

// MARK: - The client, as the taskbox account

func connectHelper() -> Int32? {
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { return nil }
  var on: Int32 = 1
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
  var addr = sockaddr_un()
  addr.sun_family = sa_family_t(AF_UNIX)
  withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: Array(socketPath.utf8)) }
  let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
  guard r == 0 else { close(fd); return nil }
  return fd
}

func sendFDs(_ sock: Int32, _ fds: [Int32]) -> Bool {
  var byte: UInt8 = 0
  let space = MemoryLayout<cmsghdr>.size + fds.count * MemoryLayout<Int32>.size
  let control = UnsafeMutableRawPointer.allocate(byteCount: space, alignment: 8)
  defer { control.deallocate() }
  control.initializeMemory(as: UInt8.self, repeating: 0, count: space)
  let c = control.assumingMemoryBound(to: cmsghdr.self)
  c.pointee = cmsghdr(cmsg_len: socklen_t(space), cmsg_level: SOL_SOCKET, cmsg_type: SCM_RIGHTS)
  let p = (control + MemoryLayout<cmsghdr>.size).assumingMemoryBound(to: Int32.self)
  for (i, fd) in fds.enumerated() { p[i] = fd }
  return withUnsafeMutablePointer(to: &byte) { b in
    var iov = iovec(iov_base: b, iov_len: 1)
    return withUnsafeMutablePointer(to: &iov) { iovp in
      var msg = msghdr(msg_name: nil, msg_namelen: 0, msg_iov: iovp, msg_iovlen: 1, msg_control: control, msg_controllen: socklen_t(space), msg_flags: 0)
      return sendmsg(sock, &msg, 0) == 1
    }
  }
}

// Client exit codes the engine reads (src/shell/work/hostwork.ts): 0 and up as the job's own, else these.
let unreachable: Int32 = 210 // nothing at the socket: the helper isn't allowed in Login Items, or isn't registered
let refused: Int32 = 211 // the helper said no: one line on stderr, "taskbox-host: error CODE DETAIL"
let broken: Int32 = 212 // the helper went without an answer
// launchd holds the socket but started nothing within 15 seconds: macOS refused to start the helper (its file was
// changed, so it fails the spawn constraint app/build.sh sets), or the app moved since it registered the helper.
let notStarted: Int32 = 213
let startSeconds: Int32 = 15

// The signal frames, made before any signal can come: a handler only writes one.
nonisolated(unsafe) var signalSock: Int32 = -1
func frameBytes(_ parts: [String]) -> UnsafeMutableRawBufferPointer {
  let body = Array(parts.joined(separator: "\0").utf8)
  let n = UInt32(body.count).bigEndian
  let out = withUnsafeBytes(of: n) { Array($0) } + body
  let buf = UnsafeMutableRawBufferPointer.allocate(byteCount: out.count, alignment: 1)
  buf.copyBytes(from: out)
  return buf
}
nonisolated(unsafe) var termFrame = frameBytes(["signal", "TERM"])
nonisolated(unsafe) var intFrame = frameBytes(["signal", "INT"])
nonisolated(unsafe) var hupFrame = frameBytes(["signal", "HUP"])
func client(_ args: [String]) -> Never {
  guard let op = args.first, op == "status" || (op == "run" && args.count > 1) else {
    FileHandle.standardError.write("usage: taskbox-host status | run ARGV...\n".data(using: .utf8)!)
    exit(2)
  }
  guard let sock = connectHelper() else {
    if op == "status" { print("unreachable") }
    exit(unreachable)
  }
  writeFrame(sock, op == "status" ? ["status"] : ["run"] + args.dropFirst())
  // A started helper answers status at once; with none started, launchd keeps the connection open with no reply.
  var ready = pollfd(fd: sock, events: Int16(POLLIN), revents: 0)
  if op == "status" && poll(&ready, 1, startSeconds * 1000) == 0 {
    print("not-started")
    exit(notStarted)
  }
  if op == "run" {
    guard sendFDs(sock, [0, 1, 2]) else { exit(broken) }
    signalSock = sock
    for n in [SIGTERM, SIGINT, SIGHUP] {
      signal(n) { got in
        let f = got == SIGTERM ? termFrame : got == SIGINT ? intFrame : hupFrame
        _ = write(signalSock, f.baseAddress, f.count)
      }
    }
  }
  while true {
    guard let f = readFrame(sock), let kind = f.first else { exit(broken) }
    switch kind {
    case "ok":
      print(f.dropFirst().joined(separator: " "))
      exit(0)
    case "error":
      FileHandle.standardError.write("taskbox-host: error \(f.dropFirst().joined(separator: " "))\n".data(using: .utf8)!)
      if op == "status" { print("error \(f.dropFirst().joined(separator: " "))") }
      exit(refused)
    case "pid":
      FileHandle.standardError.write("\u{1}taskbox-host pid \(f.count > 1 ? f[1] : "")\n".data(using: .utf8)!)
    case "exit":
      exit(Int32(f.count > 1 ? f[1] : "") ?? broken)
    case "signal":
      let n = Int32(f.count > 1 ? f[1] : "") ?? SIGKILL
      signal(n, SIG_DFL)
      kill(getpid(), n)
      exit(broken)
    default:
      exit(broken)
    }
  }
}

// As root: launchd starts the listener, with no arguments; the listener starts a copy per connection, with the
// connection as stdin; and spawn has launchctl run a copy with --as and the command, to drop to the account.
let args = Array(CommandLine.arguments.dropFirst())
var peerUID: uid_t = 0, peerGID: gid_t = 0
if geteuid() != 0 { client(args) } else if args.first == "--as" { drop(Array(args.dropFirst())) } else if getpeereid(0, &peerUID, &peerGID) == 0 { serve() } else { listen() }
