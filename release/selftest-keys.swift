// Keystrokes for a VM's screen, through Tart's VNC server (tart run --vnc-experimental, the one that works in
// macOS Recovery): selftest-keys VNC-URL SCRIPT OUTDIR. selftest-sip.sh uses it to turn SIP on in Recovery.
// SCRIPT has a step a line: wait SECONDS | key NAME | combo MOD MOD CHAR | type TEXT | shot NAME (a PNG in OUTDIR).
// A minimal RFB 3.8 client (RFC 6143): VNC authentication, raw pixels, and the desktop-size pseudo-encodings
// Virtualization's server needs.
import CommonCrypto
import CoreGraphics
import Foundation
import ImageIO

setvbuf(stdout, nil, _IOLBF, 0)
func die(_ s: String) -> Never { print("failed: \(s)"); exit(1) }
let args = CommandLine.arguments
guard args.count == 4, let url = URL(string: args[1]), let port = url.port else { die("usage: selftest-keys VNC-URL SCRIPT OUTDIR") }
guard let script = try? String(contentsOfFile: args[2], encoding: .utf8) else { die("can't read \(args[2])") }
let outDir = args[3]

let fd = socket(AF_INET, SOCK_STREAM, 0)
var sa = sockaddr_in()
sa.sin_family = sa_family_t(AF_INET)
sa.sin_port = UInt16(port).bigEndian
sa.sin_addr.s_addr = inet_addr("127.0.0.1")
let connected = withUnsafePointer(to: &sa) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
if connected != 0 { die("the VM's VNC server at port \(port) didn't answer") }

func readN(_ n: Int) -> [UInt8] {
  var b = [UInt8](repeating: 0, count: n)
  var got = 0
  while got < n {
    let r = b.withUnsafeMutableBytes { read(fd, $0.baseAddress! + got, n - got) }
    if r <= 0 { die("the VNC server closed the connection") }
    got += r
  }
  return b
}
func send(_ b: [UInt8]) {
  var off = 0
  while off < b.count {
    let r = b.withUnsafeBytes { write(fd, $0.baseAddress! + off, b.count - off) }
    if r <= 0 { die("the VNC server closed the connection") }
    off += r
  }
}
func u16(_ b: [UInt8], _ i: Int) -> Int { Int(b[i]) << 8 | Int(b[i + 1]) }
func u32(_ b: [UInt8], _ i: Int) -> Int { Int(b[i]) << 24 | Int(b[i + 1]) << 16 | Int(b[i + 2]) << 8 | Int(b[i + 3]) }
func be16(_ v: Int) -> [UInt8] { [UInt8(v >> 8 & 255), UInt8(v & 255)] }
func be32(_ v: Int) -> [UInt8] { [UInt8(v >> 24 & 255), UInt8(v >> 16 & 255), UInt8(v >> 8 & 255), UInt8(v & 255)] }

// Handshake and VNC authentication: the challenge, DES-encrypted with the password (8 bytes, each bit-reversed).
_ = readN(12)
send(Array("RFB 003.008\n".utf8))
let types = readN(Int(readN(1)[0]))
guard types.contains(2) else { die("the VNC server offers no VNC authentication") }
send([2])
let challenge = readN(16)
var key = [UInt8](repeating: 0, count: 8)
for (i, c) in Array((url.password ?? "").utf8).prefix(8).enumerated() {
  var r: UInt8 = 0
  for bit in 0..<8 where c & (1 << bit) != 0 { r |= 1 << (7 - bit) }
  key[i] = r
}
var response = [UInt8](repeating: 0, count: 16)
var moved = 0
guard CCCrypt(CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmDES), CCOptions(kCCOptionECBMode), key, 8, nil, challenge, 16, &response, 16, &moved) == 0 else { die("DES failed") }
send(response)
guard u32(readN(4), 0) == 0 else { die("the VNC server refused the password") }
send([1])
let si = readN(24)
var W = u16(si, 0), H = u16(si, 2)
_ = readN(u32(si, 20))
// 32-bit little-endian pixels; raw, DesktopSize (-223) and ExtendedDesktopSize (-308).
send([0, 0, 0, 0, 32, 24, 0, 1] + be16(255) + be16(255) + be16(255) + [16, 8, 0, 0, 0, 0])
send([2, 0] + be16(3) + be32(0) + be32(-223 & 0xffff_ffff) + be32(-308 & 0xffff_ffff))
var fb = [UInt8](repeating: 0, count: W * H * 4)

// The whole screen. The server sends nothing while it's unchanged, so a quiet 4 s keeps the last picture.
func grab() {
  send([3, 0] + be16(0) + be16(0) + be16(W) + be16(H))
  while true {
    var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    if poll(&p, 1, 4000) == 0 { return }
    switch readN(1)[0] {
    case 0:
      var resized = false
      for _ in 0..<u16(readN(3), 1) {
        let r = readN(12)
        let x = u16(r, 0), y = u16(r, 2), w = u16(r, 4), h = u16(r, 6), enc = u32(r, 8)
        if enc == 0xffff_ff21 || enc == 0xffff_fecc {
          if enc == 0xffff_fecc { _ = readN(Int(readN(4)[0]) * 16) }
          W = w; H = h; fb = [UInt8](repeating: 0, count: W * H * 4); resized = true
          continue
        }
        guard enc == 0 else { die("the VNC server sent encoding \(enc)") }
        let px = readN(w * h * 4)
        for row in 0..<h where y + row < H && x < W {
          let len = min(w, W - x) * 4, dst = ((y + row) * W + x) * 4, src = row * w * 4
          fb.replaceSubrange(dst..<dst + len, with: px[src..<src + len])
        }
      }
      if resized { send([3, 0] + be16(0) + be16(0) + be16(W) + be16(H)); continue }
      return
    case 1: _ = readN(u16(readN(5), 3) * 6)
    case 2: continue
    case 3: _ = readN(u32(readN(7), 3))
    case let t: die("the VNC server sent message \(t)")
    }
  }
}
func shot(_ name: String) {
  grab()
  let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
  guard let provider = CGDataProvider(data: Data(fb) as CFData),
    let image = CGImage(width: W, height: H, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: W * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: info, provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent),
    let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: "\(outDir)/\(name).png") as CFURL, "public.png" as CFString, 1, nil)
  else { die("can't write \(name).png") }
  CGImageDestinationAddImage(dest, image, nil)
  CGImageDestinationFinalize(dest)
}
// X11 keysyms; a character's keysym is its code point.
let keys: [String: UInt32] = ["right": 0xff53, "left": 0xff51, "up": 0xff52, "down": 0xff54, "return": 0xff0d, "escape": 0xff1b, "alt": 0xffe9, "shift": 0xffe1]
func key(_ k: UInt32, _ down: Bool) { send([4, down ? 1 : 0, 0, 0] + be32(Int(k))); usleep(30_000) }
func tap(_ k: UInt32) { key(k, true); key(k, false) }

for line in script.split(separator: "\n").map(String.init) where !line.isEmpty && !line.hasPrefix("#") {
  let parts = line.split(separator: " ", maxSplits: 1).map(String.init)
  let rest = parts.count > 1 ? parts[1] : ""
  switch parts[0] {
  case "wait": usleep(UInt32((Double(rest) ?? 1) * 1_000_000))
  case "key": guard let k = keys[rest] else { die("no key named \(rest)") }; tap(k)
  case "combo":
    let p = rest.split(separator: " ").map(String.init)
    guard p.count == 3, let m1 = keys[p[0]], let m2 = keys[p[1]], let c = p[2].unicodeScalars.first else { die("bad combo: \(rest)") }
    key(m1, true); key(m2, true); tap(c.value); key(m2, false); key(m1, false)
  case "type": for c in rest.unicodeScalars { tap(c.value) }
  case "shot": shot(rest)
  default: die("bad step: \(line)")
  }
}
