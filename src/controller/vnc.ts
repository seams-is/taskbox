// A screen sharing client, enough to drive an agent workspace's desktop on the box: the RFB
// protocol (RFC 6143) with macOS Screen Sharing's own login (security type 30: Diffie-Hellman, then
// the account's name and password under AES-128), raw frames in 32-bit colour, and pointer and key
// events. One connection per act. Everything the server sends is checked and capped: the box is
// trusted no further than its frame.
import { createCipheriv, createDiffieHellman, createHash, randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { deflateSync } from "node:zlib";
import { type Clock, realClock } from "../clock.ts";
import { charSym, keysOf, type ScreenAct } from "../workspace/screenact.ts";

export const PORT = 5900;
export const VNC_MS = 30_000;
export const APPLE_LOGIN = 30;
// The largest frame read: 8K in either direction, and 40 million pixels in all.
export const SIDE_MAX = 8192;
export const PIXELS_MAX = 40_000_000;
export type Dial = (host: string, port: number) => Socket;
export const dial: Dial = (host, port) => createConnection({ host, port });

export class VncError extends Error {
  constructor(
    message: string,
    readonly auth = false,
  ) {
    super(message);
  }
}

// The socket's bytes, read in exact lengths.
class Reader {
  private buf = Buffer.alloc(0);
  private wait: (() => void) | undefined;
  private done: Error | undefined;
  constructor(private s: Socket) {
    s.on("data", (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wait?.();
    });
    const end = (e?: Error) => {
      this.done ??= e ?? new VncError("the box closed the screen connection");
      this.wait?.();
    };
    s.on("error", end);
    s.on("close", () => end());
  }
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.done) throw this.done instanceof VncError ? this.done : new VncError(`the screen connection failed (${this.done.message.slice(0, 80)})`);
      await new Promise<void>((r) => (this.wait = r));
      this.wait = undefined;
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return Buffer.from(out);
  }
}

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};

// macOS Screen Sharing's login: the account's name and password, each in 64 bytes, after a NUL padded
// with random bytes, encrypted with AES-128-ECB under the MD5 of the Diffie-Hellman secret.
export function appleLogin(o: { generator: number; prime: Buffer; serverKey: Buffer; user: string; password: string }): { cipher: Buffer; clientKey: Buffer } {
  const len = o.prime.length;
  const dh = createDiffieHellman(o.prime, u16(o.generator));
  const clientKey = Buffer.alloc(len);
  const pub = dh.generateKeys();
  pub.copy(clientKey, len - pub.length);
  const s = dh.computeSecret(o.serverKey);
  const secret = Buffer.alloc(len);
  s.copy(secret, len - s.length);
  const field = (v: string) => {
    const b = randomBytes(64);
    const t = Buffer.from(v, "utf8");
    if (t.length > 63) throw new VncError("the account's name or password is too long for Screen Sharing");
    t.copy(b);
    b[t.length] = 0;
    return b;
  };
  const c = createCipheriv("aes-128-ecb", createHash("md5").update(secret).digest(), null);
  c.setAutoPadding(false);
  return { cipher: Buffer.concat([c.update(Buffer.concat([field(o.user), field(o.password)])), c.final()]), clientKey };
}

export interface Session {
  width: number;
  height: number;
  frame(): Promise<Buffer>; // RGB, width * height * 3
  pointer(mask: number, x: number, y: number): void;
  key(down: boolean, sym: number): void;
  close(): void;
}

// A connection, logged in as the account, with the server's frame size.
export async function open(o: { host: string; user: string; password: string; dial?: Dial; timeoutMs?: number; clock?: Pick<Clock, "after"> }): Promise<Session> {
  const s = (o.dial ?? dial)(o.host, PORT);
  const cancel = (o.clock ?? realClock).after(o.timeoutMs ?? VNC_MS, () => s.destroy(new VncError("the screen didn't answer in time")), { unref: true });
  s.on("close", () => cancel());
  const r = new Reader(s);
  try {
    const hello = (await r.read(12)).toString("latin1");
    if (!/^RFB 003\.\d{3}\n$/.test(hello)) throw new VncError("the box's screen didn't answer as Screen Sharing does");
    s.write("RFB 003.008\n");
    const n = (await r.read(1))[0]!;
    if (n === 0) throw new VncError("the box's Screen Sharing refused the connection");
    const types = [...(await r.read(n))];
    if (!types.includes(APPLE_LOGIN)) throw new VncError("the box's Screen Sharing doesn't offer the account login taskbox uses");
    s.write(Buffer.from([APPLE_LOGIN]));
    const head = await r.read(4);
    const generator = head.readUInt16BE(0);
    const len = head.readUInt16BE(2);
    if (len < 64 || len > 1024) throw new VncError("the box's Screen Sharing sent a key taskbox doesn't take");
    const prime = await r.read(len);
    const serverKey = await r.read(len);
    const login = appleLogin({ generator, prime, serverKey, user: o.user, password: o.password });
    s.write(Buffer.concat([login.cipher, login.clientKey]));
    if ((await r.read(4)).readUInt32BE(0) !== 0) throw new VncError("the box's Screen Sharing refused the account's login", true);
    s.write(Buffer.from([1])); // shared: other connections to this session stay
    const init = await r.read(24);
    const width = init.readUInt16BE(0);
    const height = init.readUInt16BE(2);
    const nameLen = init.readUInt32BE(20);
    if (nameLen > 1024) throw new VncError("the box's screen sent a name too long");
    await r.read(nameLen);
    if (width < 1 || height < 1 || width > SIDE_MAX || height > SIDE_MAX || width * height > PIXELS_MAX) throw new VncError("the box's screen is a size taskbox doesn't read");
    // 32 bits a pixel, little-endian, true colour, red at bit 16; raw frames only.
    s.write(Buffer.from([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]));
    s.write(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]));
    return {
      width,
      height,
      async frame() {
        const req = Buffer.alloc(10);
        req[0] = 3;
        req.writeUInt16BE(width, 6);
        req.writeUInt16BE(height, 8);
        s.write(req);
        const rgb = Buffer.alloc(width * height * 3);
        for (;;) {
          const t = (await r.read(1))[0]!;
          if (t === 0) {
            const rects = (await r.read(3)).readUInt16BE(1);
            for (let i = 0; i < rects; i++) {
              const h = await r.read(12);
              const [x, y, w, hh, enc] = [h.readUInt16BE(0), h.readUInt16BE(2), h.readUInt16BE(4), h.readUInt16BE(6), h.readInt32BE(8)];
              if (enc !== 0) throw new VncError("the box's screen sent a frame in an encoding taskbox didn't ask for");
              if (x + w > width || y + hh > height) throw new VncError("the box's screen sent a frame outside its size");
              const px = await r.read(w * hh * 4);
              for (let row = 0; row < hh; row++) {
                for (let col = 0; col < w; col++) {
                  const src = (row * w + col) * 4;
                  const dst = ((y + row) * width + x + col) * 3;
                  rgb[dst] = px[src + 2]!;
                  rgb[dst + 1] = px[src + 1]!;
                  rgb[dst + 2] = px[src]!;
                }
              }
            }
            return rgb;
          }
          if (t === 1) {
            const n2 = (await r.read(5)).readUInt16BE(3);
            await r.read(n2 * 6);
          } else if (t === 2) continue;
          else if (t === 3) {
            const l = (await r.read(7)).readUInt32BE(3);
            if (l > 1_000_000) throw new VncError("the box's screen sent too much text");
            await r.read(l);
          } else throw new VncError(`the box's screen sent a message taskbox doesn't read (${t})`);
        }
      },
      pointer(mask, x, y) {
        const b = Buffer.alloc(6);
        b[0] = 5;
        b[1] = mask;
        b.writeUInt16BE(Math.min(x, width - 1), 2);
        b.writeUInt16BE(Math.min(y, height - 1), 4);
        s.write(b);
      },
      key(down, sym) {
        const b = Buffer.alloc(8);
        b[0] = 4;
        b[1] = down ? 1 : 0;
        b.writeUInt32BE(sym, 4);
        s.write(b);
      },
      close() {
        s.end();
        cancel();
      },
    };
  } catch (e) {
    s.destroy();
    cancel();
    throw e instanceof VncError ? e : new VncError(`the screen connection failed (${String((e as Error)?.message ?? e).slice(0, 80)})`);
  }
}

// One act on an open session. A shot gives the frame as PNG.
export async function act(v: Session, a: ScreenAct): Promise<{ png?: Buffer }> {
  const press = (sym: number) => (v.key(true, sym), v.key(false, sym));
  switch (a.do) {
    case "shot":
      return { png: png(v.width, v.height, await v.frame()) };
    case "move":
      v.pointer(0, a.x, a.y);
      break;
    case "click": {
      const bit = a.button === "right" ? 4 : 1;
      v.pointer(0, a.x, a.y);
      for (let i = 0; i < a.count; i++) (v.pointer(bit, a.x, a.y), v.pointer(0, a.x, a.y));
      break;
    }
    case "type":
      for (const ch of a.text) {
        const sym = charSym(ch);
        if (sym !== undefined) press(sym);
      }
      break;
    case "key": {
      const k = keysOf(a.combo)!;
      for (const m of k.mods) v.key(true, m);
      press(k.key);
      for (const m of [...k.mods].reverse()) v.key(false, m);
      break;
    }
    case "scroll": {
      // Buttons 4 and 5 scroll up and down, 6 and 7 left and right, one line a press.
      const bit = { up: 8, down: 16, left: 32, right: 64 }[a.dir];
      for (let i = 0; i < a.n; i++) (v.pointer(bit, 0, 0), v.pointer(0, 0, 0));
      break;
    }
  }
  // A frame request after the events: its answer means the server has read them all.
  await v.frame();
  return {};
}

// ---- PNG, RGB 8-bit ----

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
export function png(width: number, height: number, rgb: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
